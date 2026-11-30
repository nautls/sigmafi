/**
 * SECURITY AUDIT BOUNDARY: Lithos Collateral Market exhaustive pre-flight scanner.
 *
 * Implements EMISSIONS-IMPLEMENTATION.MD §4.3 (all 5 exclusion rows), §4.4 (scan rules),
 * §4.5 (completeness checks), §5 (mempool emission chain walk), §2.6 (live block rate L),
 * and §8 Steps 1–5.
 *
 * Supports two verified live-state transports:
 *  - `"hergmes"` (primary): reads atomic live confirmed + mempool state from Hergmes's
 *    4 protocol keys (`GUARD_ADDRESS`, `GATE_ADDRESS`, `COLLATERAL_ADDRESS`, `CONFIG_NFT`)
 *    and pairs it with Explorer API v1 for the 50-block retiring-key hold (strictly
 *    requiring `explorerHeight >= hergmesHeight` before approving any Join!).
 *  - `"explorer"` (fallback): reads every confirmed box, mempool tx, and retiring PoS box
 *    from a single Explorer API v1 endpoint bracketed by `heightBefore === heightAfter`.
 *
 * Zero Vue/Pinia/DOM imports. Always fails closed.
 */
import type { PendingTx } from "@hergmes/sdk";
import type { ChainBox } from "../zc/boxes";
import {
  assertSameLithosTip,
  LithosChainHeight,
  LithosConflictError,
  LithosHergmesLiveState,
  LithosHistoricalClient,
  LithosMempoolTx,
  LithosRefusalError,
  LithosScanError,
  LithosTipChangedError,
  mapHergmesLithosBox
} from "./client";
import {
  computePermit,
  decodeCollateralBox,
  decodeConfigBox,
  decodeEmissionBox,
  decodeProofOfSpendBox,
  decodeQueueBox,
  isCollateralBox,
  isConfigBox,
  isEmissionBox,
  isProofOfSpendBox,
  isQueueBox,
  LithosCollateralBox,
  LithosConfigState,
  LithosEmissionState,
  LithosProofOfSpendBox,
  LithosQueueBox
} from "./codec";
import {
  LITHOS_BLOCKS_PER_DAY,
  LITHOS_COLLATERAL_TOKEN_ID,
  LITHOS_CONFIG_NFT,
  LITHOS_EMISSION_NFT,
  LITHOS_ENFORCER_SCRIPT_HASH,
  LITHOS_QUEUE_TOKEN_ID,
  LITHOS_RETIRING_HOLD_BLOCKS,
  verifyPinnedConstants
} from "./contracts";

export const DEFAULT_RATE_WINDOW_BLOCKS = 5_040; // ~7 days (7 * 720 blocks)

export type ExclusionReason =
  | "active_set"
  | "mempool_active_set"
  | "queue"
  | "mempool_queue"
  | "collateral"
  | "mempool_collateral"
  | "pos_unspent"
  | "pos_mempool"
  | "pos_retiring_50blk";

export interface ExclusionEntry {
  readonly keyHash: string;
  readonly reason: ExclusionReason;
  readonly detail: string;
}

export interface LithosMempoolStep {
  readonly txId: string;
  readonly spentEmissionBoxId: string;
  readonly nextEmission: LithosEmissionState;
  readonly createdQueueBoxes: readonly LithosQueueBox[];
  readonly createdCollateralBoxes: readonly LithosCollateralBox[];
  readonly createdPosBoxes: readonly LithosProofOfSpendBox[];
  readonly spentGateBoxIds: readonly string[];
}

export interface LithosMarketSnapshot {
  readonly scannedAt: number;
  readonly sourceMode: "hergmes+explorer" | "explorer";
  readonly height: number;
  readonly blockId: string;
  readonly explorerHeight: number | null;
  readonly explorerLagBlocks: number | null;
  /** True iff all pinned hashes + live config R5 match Appendix A & B. */
  readonly pinsValid: boolean;
  readonly pinError: string | null;
  /** True iff §4.5 completeness checks pass, no mempool fork, and retiring hold is synced. */
  readonly joinSafe: boolean;
  readonly joinBlockReason: string | null;
  readonly completenessOk: boolean;
  readonly completenessError: string | null;
  readonly mempoolFork: boolean;
  /** Confirmed protocol singletons. */
  readonly confirmedEmission: LithosEmissionState;
  readonly config: LithosConfigState;
  /** Tip emission box to spend on the next Join (last unconfirmed successor or confirmed). */
  readonly tipEmission: LithosEmissionState;
  /** Exact permit LIT required for the next Join on `tipEmission`. */
  readonly nextPermitLit: bigint;
  /** Live boxes. */
  readonly confirmedQueue: readonly LithosQueueBox[];
  readonly pendingQueue: readonly LithosQueueBox[];
  readonly mempoolSpentQueueBoxIds: ReadonlySet<string>;
  readonly confirmedCollateral: readonly LithosCollateralBox[];
  readonly pendingCollateral: readonly LithosCollateralBox[];
  readonly confirmedUnspentPos: readonly LithosProofOfSpendBox[];
  readonly pendingPos: readonly LithosProofOfSpendBox[];
  readonly retiringPos50Blocks: readonly LithosProofOfSpendBox[];
  readonly mempoolSteps: readonly LithosMempoolStep[];
  /** Complete on-chain + mempool exclusion map (active set, queue, collateral, 50-block PoS hold). */
  readonly excludedKeys: ReadonlyMap<string, ExclusionEntry>;
  /** Measured Lithos block rate from recent PoS boxes (§2.6). `null` if zero blocks mined. */
  readonly measuredBlocksPerDay: number | null;
  readonly recentBlocksCount: number;
  readonly recentBlocksWindow: number;
}

/** An already built Join can only use the same emission input, config and free lender key. */
export function assertLithosJoinContext(
  reviewed: LithosMarketSnapshot,
  live: LithosMarketSnapshot,
  lenderKeyHash: string
): void {
  if (!live.pinsValid || !live.completenessOk || live.mempoolFork) {
    throw new LithosConflictError(live.joinBlockReason || "The live Join state could not be verified.");
  }
  const exclusion = live.excludedKeys.get(lenderKeyHash);
  if (exclusion) {
    throw new LithosRefusalError(`The lender key is no longer free (${exclusion.detail}). Choose a free address.`);
  }
  if (live.sourceMode !== reviewed.sourceMode ||
      live.tipEmission.box.boxId !== reviewed.tipEmission.box.boxId ||
      live.config.box.boxId !== reviewed.config.box.boxId) {
    throw new LithosConflictError("The emission or configuration changed during Join. Review the updated quote.");
  }
}

function addExclusion(
  map: Map<string, ExclusionEntry>,
  keyHash: string,
  reason: ExclusionReason,
  detail: string
): void {
  const clean = keyHash.toLowerCase();
  if (!map.has(clean)) {
    map.set(clean, { keyHash: clean, reason, detail });
  }
}

// ─── Pure Snapshot Assembly & Completeness Verification (§4.3 – §4.5) ───────

export interface RawLithosProtocolState {
  readonly sourceMode: "hergmes+explorer" | "explorer";
  readonly height: number;
  readonly blockId: string;
  readonly explorerHeight: number | null;
  readonly explorerError: string | null;
  readonly confirmedGuardBoxes: readonly ChainBox[];
  readonly confirmedConfigBoxes: readonly ChainBox[];
  readonly confirmedGateBoxes: readonly ChainBox[];
  readonly confirmedCollateralBoxes: readonly ChainBox[];
  readonly mempoolTxs: readonly LithosMempoolTx[];
  readonly historicalGateBoxes: readonly ChainBox[];
  readonly rateWindowBlocks: number;
}

/**
 * Pure deterministic snapshot assembler & safety validator.
 * Every completeness check, pin check, mempool-chain walk, and exclusion-set rule
 * is executed here without any network I/O so it is 100% unit-testable.
 */
export function assembleLithosSnapshot(raw: RawLithosProtocolState): LithosMarketSnapshot {
  const now = Date.now();

  // 1. Static cryptographic pin check (§8 Step 1)
  const staticPins = verifyPinnedConstants();
  let pinsValid = staticPins.ok;
  let pinError: string | null = staticPins.ok ? null : staticPins.errors.join("; ");

  // 2. Singletons (§4.5 #1)
  const emissionCandidates = raw.confirmedGuardBoxes.filter(isEmissionBox);
  if (emissionCandidates.length !== 1) {
    throw new LithosScanError(
      `Expected exactly 1 confirmed emission box, found ${emissionCandidates.length}.`
    );
  }
  const configCandidates = raw.confirmedConfigBoxes.filter(isConfigBox);
  if (configCandidates.length !== 1) {
    throw new LithosScanError(
      `Expected exactly 1 confirmed config box, found ${configCandidates.length}.`
    );
  }

  const confirmedEmission = decodeEmissionBox(emissionCandidates[0]);
  const config = decodeConfigBox(configCandidates[0]);

  // 3. Live governance pin check: config R5 MUST match pinned var 65 hash (Rule 5)
  if (config.enforcerHashHex !== LITHOS_ENFORCER_SCRIPT_HASH) {
    pinsValid = false;
    pinError = `Governance replaced the Lithos enforcer contract (config R5=${config.enforcerHashHex.slice(
      0,
      12
    )}…, pinned=${LITHOS_ENFORCER_SCRIPT_HASH.slice(0, 12)}…). Joins are disabled until audited.`;
  }

  // 4. Decode confirmed unspent Queue, Collateral, and Proof-of-Spend boxes strictly
  const confirmedQueue: LithosQueueBox[] = [];
  const confirmedUnspentPos: LithosProofOfSpendBox[] = [];
  for (const b of raw.confirmedGateBoxes) {
    if (isQueueBox(b)) {
      confirmedQueue.push(decodeQueueBox(b));
    } else if (isProofOfSpendBox(b)) {
      confirmedUnspentPos.push(decodeProofOfSpendBox(b));
    }
  }
  confirmedQueue.sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0));

  const confirmedCollateral: LithosCollateralBox[] = [];
  for (const b of raw.confirmedCollateralBoxes) {
    if (isCollateralBox(b)) {
      confirmedCollateral.push(decodeCollateralBox(b));
    }
  }

  // 5. Walk unconfirmed mempool emission chain (§5)
  const mempoolSteps: LithosMempoolStep[] = [];
  let tipEmission = confirmedEmission;
  let mempoolFork = false;
  const visitedTxIds = new Set<string>();
  const pendingQueue: LithosQueueBox[] = [];
  const pendingCollateral: LithosCollateralBox[] = [];
  const pendingPos: LithosProofOfSpendBox[] = [];
  const mempoolSpentQueueBoxIds = new Set<string>();

  for (;;) {
    const spenders = raw.mempoolTxs.filter(
      (tx) => !visitedTxIds.has(tx.txId) && tx.inputBoxIds.includes(tipEmission.box.boxId)
    );
    if (spenders.length === 0) break;
    if (spenders.length > 1) {
      mempoolFork = true;
      break;
    }

    const tx = spenders[0];
    visitedTxIds.add(tx.txId);

    const nextEmissionBox = tx.outputs.find(isEmissionBox);
    if (!nextEmissionBox) {
      throw new LithosScanError(
        `Mempool tx ${tx.txId.slice(0, 10)} spent the emission box without a valid emission successor.`
      );
    }
    const nextEmission = decodeEmissionBox(nextEmissionBox);

    const stepQueue: LithosQueueBox[] = [];
    const stepCollat: LithosCollateralBox[] = [];
    const stepPos: LithosProofOfSpendBox[] = [];
    for (const out of tx.outputs) {
      if (isQueueBox(out)) {
        const q = decodeQueueBox(out);
        stepQueue.push(q);
        pendingQueue.push(q);
      } else if (isCollateralBox(out)) {
        const c = decodeCollateralBox(out);
        stepCollat.push(c);
        pendingCollateral.push(c);
      } else if (isProofOfSpendBox(out)) {
        const p = decodeProofOfSpendBox(out);
        stepPos.push(p);
        pendingPos.push(p);
      }
    }

    const spentGateIds: string[] = [];
    for (const inpId of tx.inputBoxIds) {
      if (inpId !== tipEmission.box.boxId) {
        spentGateIds.push(inpId);
        mempoolSpentQueueBoxIds.add(inpId);
      }
    }

    mempoolSteps.push({
      txId: tx.txId,
      spentEmissionBoxId: tipEmission.box.boxId,
      nextEmission,
      createdQueueBoxes: stepQueue,
      createdCollateralBoxes: stepCollat,
      createdPosBoxes: stepPos,
      spentGateBoxIds: spentGateIds
    });

    tipEmission = nextEmission;
  }

  // Also capture any detached pending outputs conservatively into exclusion (fail-safe)
  const detachedPendingQueue: LithosQueueBox[] = [];
  const detachedPendingCollat: LithosCollateralBox[] = [];
  const detachedPendingPos: LithosProofOfSpendBox[] = [];
  for (const tx of raw.mempoolTxs) {
    if (visitedTxIds.has(tx.txId)) continue;
    for (const out of tx.outputs) {
      try {
        if (isQueueBox(out)) detachedPendingQueue.push(decodeQueueBox(out));
        else if (isCollateralBox(out)) detachedPendingCollat.push(decodeCollateralBox(out));
        else if (isProofOfSpendBox(out)) detachedPendingPos.push(decodeProofOfSpendBox(out));
      } catch {
        // Ignore unparseable non-chain spam boxes; chain-attached ones already failed closed
      }
    }
  }

  // 6. Completeness checks on confirmed state + mempool chain (§4.5)
  const completenessErrors: string[] = [];

  // 6a. Queue completeness: every position in [confirmedHead, confirmedTail) exactly once
  const expectedQueueCount = Number(confirmedEmission.tail - confirmedEmission.head);
  const confirmedPosSet = new Set<bigint>();
  for (const q of confirmedQueue) {
    if (q.position < confirmedEmission.head || q.position >= confirmedEmission.tail) {
      completenessErrors.push(
        `Queue box at position ${q.position.toString()} lies outside confirmed [${confirmedEmission.head.toString()}, ${confirmedEmission.tail.toString()}).`
      );
    } else if (confirmedPosSet.has(q.position)) {
      completenessErrors.push(`Duplicate confirmed queue box at position ${q.position.toString()}.`);
    } else {
      confirmedPosSet.add(q.position);
    }
  }
  if (confirmedPosSet.size !== expectedQueueCount) {
    completenessErrors.push(
      `Incomplete queue scan: found ${confirmedPosSet.size} of ${expectedQueueCount} confirmed positions in [${confirmedEmission.head.toString()}, ${confirmedEmission.tail.toString()}).`
    );
  }

  // 6b. Unconfirmed Joins completeness: [confirmedTail, tipTail)
  const expectedPendingJoins = Number(tipEmission.tail - confirmedEmission.tail);
  const pendingPosSet = new Set<bigint>();
  for (const q of pendingQueue) {
    if (q.position < confirmedEmission.tail || q.position >= tipEmission.tail) {
      completenessErrors.push(
        `Unconfirmed queue box at position ${q.position.toString()} lies outside mempool [${confirmedEmission.tail.toString()}, ${tipEmission.tail.toString()}).`
      );
    } else {
      pendingPosSet.add(q.position);
    }
  }
  if (!mempoolFork && pendingPosSet.size !== expectedPendingJoins) {
    completenessErrors.push(
      `Incomplete mempool Join chain: found ${pendingPosSet.size} of ${expectedPendingJoins} unconfirmed Joins.`
    );
  }

  // 6c. Active set completeness: confirmed collateral + confirmed unspent PoS == |confirmed R5| and equal as sets
  const r5Set = new Set(confirmedEmission.activeKeyHashes);
  const activeBoxKeyHashes = new Set<string>();
  let activeBoxDuplicate = false;
  for (const c of confirmedCollateral) {
    if (activeBoxKeyHashes.has(c.lenderKeyHash)) activeBoxDuplicate = true;
    activeBoxKeyHashes.add(c.lenderKeyHash);
  }
  for (const p of confirmedUnspentPos) {
    if (activeBoxKeyHashes.has(p.retiredKeyHash)) activeBoxDuplicate = true;
    activeBoxKeyHashes.add(p.retiredKeyHash);
  }

  const totalActiveBoxes = confirmedCollateral.length + confirmedUnspentPos.length;
  if (totalActiveBoxes !== confirmedEmission.activeKeyHashes.length) {
    completenessErrors.push(
      `Active set count mismatch: found ${confirmedCollateral.length} collateral + ${confirmedUnspentPos.length} PoS = ${totalActiveBoxes}, expected |R5| = ${confirmedEmission.activeKeyHashes.length}.`
    );
  } else if (activeBoxDuplicate || activeBoxKeyHashes.size !== r5Set.size) {
    completenessErrors.push("Active set key hashes contain duplicates or differ in cardinality from R5.");
  } else {
    for (const k of r5Set) {
      if (!activeBoxKeyHashes.has(k)) {
        completenessErrors.push(`Active set key ${k.slice(0, 12)}… in R5 has no matching collateral or PoS box.`);
        break;
      }
    }
  }

  const completenessOk = completenessErrors.length === 0;
  const completenessError = completenessOk ? null : completenessErrors.join(" ");

  // 7. Historical Proof-of-Spend boxes: 50-block retiring hold + measured block rate L (§4.3 Row 4, §2.6)
  const retiringCutoff = Math.max(0, raw.height - LITHOS_RETIRING_HOLD_BLOCKS);
  const rateCutoff = Math.max(0, raw.height - raw.rateWindowBlocks);
  const retiringPos50Blocks: LithosProofOfSpendBox[] = [];
  const ratePosBoxes: LithosProofOfSpendBox[] = [];
  const seenHistoricalPos = new Set<string>();

  for (const b of raw.historicalGateBoxes) {
    if (!isProofOfSpendBox(b)) continue;
    if (seenHistoricalPos.has(b.boxId)) continue;
    seenHistoricalPos.add(b.boxId);
    const decoded = decodeProofOfSpendBox(b);
    if (decoded.minedHeight >= retiringCutoff) {
      retiringPos50Blocks.push(decoded);
    }
    if (decoded.minedHeight >= rateCutoff) {
      ratePosBoxes.push(decoded);
    }
  }
  // Ensure any confirmed unspent PoS box is also counted in retiring/rate if historical missed it
  for (const p of confirmedUnspentPos) {
    if (seenHistoricalPos.has(p.box.boxId)) continue;
    seenHistoricalPos.add(p.box.boxId);
    if (p.minedHeight >= retiringCutoff) retiringPos50Blocks.push(p);
    if (p.minedHeight >= rateCutoff) ratePosBoxes.push(p);
  }

  let measuredBlocksPerDay: number | null = null;
  let effectiveRateWindow = raw.rateWindowBlocks;
  if (ratePosBoxes.length > 0 && raw.rateWindowBlocks > 0) {
    // If protocol only recently started finding blocks inside the window, measure across
    // the full window (conservative) once at least 1 block exists.
    measuredBlocksPerDay = (ratePosBoxes.length / raw.rateWindowBlocks) * LITHOS_BLOCKS_PER_DAY;
    effectiveRateWindow = raw.rateWindowBlocks;
  }

  // 8. Build complete exclusion set (Rows 1–4 of §4.3)
  const excludedKeys = new Map<string, ExclusionEntry>();

  // Row 1: Emission box R5 (confirmed + every unconfirmed successor)
  for (const h of confirmedEmission.activeKeyHashes) {
    addExclusion(excludedKeys, h, "active_set", "In confirmed active set (emission R5)");
  }
  for (const step of mempoolSteps) {
    for (const h of step.nextEmission.activeKeyHashes) {
      addExclusion(
        excludedKeys,
        h,
        "mempool_active_set",
        `In mempool active set (tx ${step.txId.slice(0, 8)}…)`
      );
    }
  }

  // Row 2: Queue boxes (confirmed unspent including mempool-spent + unconfirmed outputs)
  for (const q of confirmedQueue) {
    addExclusion(
      excludedKeys,
      q.lenderKeyHash,
      "queue",
      `In queue at position #${q.position.toString()}`
    );
  }
  for (const q of [...pendingQueue, ...detachedPendingQueue]) {
    addExclusion(
      excludedKeys,
      q.lenderKeyHash,
      "mempool_queue",
      `In mempool queue at position #${q.position.toString()}`
    );
  }

  // Row 3: Collateral boxes (confirmed unspent + unconfirmed outputs)
  for (const c of confirmedCollateral) {
    addExclusion(
      excludedKeys,
      c.lenderKeyHash,
      "collateral",
      `Live collateral box (height ${c.box.creationHeight})`
    );
  }
  for (const c of [...pendingCollateral, ...detachedPendingCollat]) {
    addExclusion(
      excludedKeys,
      c.lenderKeyHash,
      "mempool_collateral",
      "Pending collateral box in mempool"
    );
  }

  // Row 4: Proof-of-spend boxes (confirmed unspent + mempool + last 50 blocks even if spent)
  for (const p of confirmedUnspentPos) {
    addExclusion(
      excludedKeys,
      p.retiredKeyHash,
      "pos_unspent",
      `Unspent proof-of-spend box (mined #${p.minedHeight})`
    );
  }
  for (const p of [...pendingPos, ...detachedPendingPos]) {
    addExclusion(
      excludedKeys,
      p.retiredKeyHash,
      "pos_mempool",
      "Pending proof-of-spend box in mempool"
    );
  }
  for (const p of retiringPos50Blocks) {
    addExclusion(
      excludedKeys,
      p.retiredKeyHash,
      "pos_retiring_50blk",
      `Retired within last ${LITHOS_RETIRING_HOLD_BLOCKS} blocks (mined #${p.minedHeight})`
    );
  }

  // Also inspect Explorer mempool input boxes if any spent gate box wasn't in confirmedGateBoxes
  for (const tx of raw.mempoolTxs) {
    for (const inpBox of tx.inputBoxes) {
      try {
        if (isQueueBox(inpBox)) {
          const q = decodeQueueBox(inpBox);
          addExclusion(
            excludedKeys,
            q.lenderKeyHash,
            "mempool_queue",
            `Mempool-spent queue box #${q.position.toString()}`
          );
        } else if (isProofOfSpendBox(inpBox)) {
          const p = decodeProofOfSpendBox(inpBox);
          addExclusion(
            excludedKeys,
            p.retiredKeyHash,
            "pos_mempool",
            `Mempool-spent PoS box (mined #${p.minedHeight})`
          );
        }
      } catch {
        // Non-protocol input box (e.g. user P2PK funding input)
      }
    }
  }

  // 9. Determine Join safety gate
  const explorerLagBlocks =
    raw.explorerHeight !== null ? Math.max(0, raw.height - raw.explorerHeight) : null;

  let joinBlockReason: string | null = null;
  if (!pinsValid) {
    joinBlockReason = pinError || "Pinned contract hash mismatch.";
  } else if (mempoolFork) {
    joinBlockReason =
      "Two competing mempool transactions spend the same emission box. Wait for the next block before joining.";
  } else if (!completenessOk) {
    joinBlockReason = completenessError || "Protocol scan failed completeness verification.";
  } else if (raw.explorerError) {
    joinBlockReason = `Cannot verify 50-block retiring-key hold: ${raw.explorerError}`;
  } else if (raw.explorerHeight === null) {
    joinBlockReason = "50-block retiring-key hold scan has not completed.";
  } else if (explorerLagBlocks !== null && explorerLagBlocks > 0) {
    joinBlockReason = `Explorer is ${explorerLagBlocks} block${
      explorerLagBlocks === 1 ? "" : "s"
    } behind live chain tip (#${raw.explorerHeight} vs #${raw.height}); waiting for retiring-hold sync before allowing Join.`;
  }

  const nextPermitLit = computePermit(config.permit, tipEmission.backlog);

  return {
    scannedAt: now,
    sourceMode: raw.sourceMode,
    height: raw.height,
    blockId: raw.blockId,
    explorerHeight: raw.explorerHeight,
    explorerLagBlocks,
    pinsValid,
    pinError,
    joinSafe: joinBlockReason === null,
    joinBlockReason,
    completenessOk,
    completenessError,
    mempoolFork,
    confirmedEmission,
    config,
    tipEmission,
    nextPermitLit,
    confirmedQueue,
    pendingQueue,
    mempoolSpentQueueBoxIds,
    confirmedCollateral,
    pendingCollateral,
    confirmedUnspentPos,
    pendingPos,
    retiringPos50Blocks,
    mempoolSteps,
    excludedKeys,
    measuredBlocksPerDay,
    recentBlocksCount: ratePosBoxes.length,
    recentBlocksWindow: effectiveRateWindow
  };
}

// ─── Convert Hergmes 3-Key Pending Overlay into Unified MempoolTx List ───────

export function mergeHergmesPendingTxs(
  guardPending: readonly PendingTx[],
  gatePending: readonly PendingTx[],
  collateralPending: readonly PendingTx[]
): LithosMempoolTx[] {
  const byTx = new Map<
    string,
    { inputBoxIds: Set<string>; outputs: Map<string, ChainBox> }
  >();

  const ingest = (list: readonly PendingTx[]) => {
    for (const p of list) {
      const id = p.txId.toLowerCase();
      let entry = byTx.get(id);
      if (!entry) {
        entry = { inputBoxIds: new Set(), outputs: new Map() };
        byTx.set(id, entry);
      }
      for (const s of p.spent) entry.inputBoxIds.add(s.toLowerCase());
      for (const c of p.created) {
        const mapped = mapHergmesLithosBox(c);
        entry.outputs.set(mapped.boxId, mapped);
      }
    }
  };

  ingest(guardPending);
  ingest(gatePending);
  ingest(collateralPending);

  const out: LithosMempoolTx[] = [];
  for (const [txId, entry] of byTx) {
    out.push({
      txId,
      inputBoxIds: Array.from(entry.inputBoxIds),
      inputBoxes: [],
      outputs: Array.from(entry.outputs.values()).sort((a, b) => a.index - b.index)
    });
  }
  return out;
}

// ─── Live Scan Drivers ───────────────────────────────────────────────────────

export interface LithosScanOptions {
  /** Number of blocks to scan for live block rate L (default 5,040; use 50 for fast pre-Join rescans). */
  readonly rateWindowBlocks?: number;
  /** If true, fail closed (throw) when Explorer retiring-hold scan fails or lags behind Hergmes. */
  readonly strictJoinSafety?: boolean;
  readonly signal?: AbortSignal;
}

function readHergmesTip(state: LithosHergmesLiveState): LithosChainHeight {
  if (state.phase !== "live" || !state.tip) {
    throw new LithosScanError(`Hergmes Lithos stream is not live (phase=${state.phase}).`);
  }
  return { height: state.tip.height, blockId: state.tip.headerId.toLowerCase() };
}

function assembleHergmesSnapshot(
  state: LithosHergmesLiveState,
  tip: LithosChainHeight,
  history: Pick<RawLithosProtocolState, "explorerHeight" | "explorerError" | "historicalGateBoxes" | "rateWindowBlocks">
): LithosMarketSnapshot {
  return assembleLithosSnapshot({
    sourceMode: "hergmes+explorer",
    ...tip,
    ...history,
    confirmedGuardBoxes: state.guardConfirmed,
    confirmedConfigBoxes: state.configConfirmed,
    confirmedGateBoxes: state.gateConfirmed,
    confirmedCollateralBoxes: state.collateralConfirmed,
    mempoolTxs: mergeHergmesPendingTxs(state.guardPending, state.gatePending, state.collateralPending)
  });
}

/** Assemble the browsing view from the relay alone. The missing history keeps joinSafe false. */
export function assembleLithosMarketFromHergmes(state: LithosHergmesLiveState): LithosMarketSnapshot {
  return assembleHergmesSnapshot(state, readHergmesTip(state), {
    explorerHeight: null,
    explorerError: null,
    historicalGateBoxes: [],
    rateWindowBlocks: 0
  });
}

/**
 * Primary hybrid scan: live confirmed + mempool state from Hergmes (4 protocol keys)
 * paired with Explorer API v1 for the 50-block retiring hold and block rate `L`.
 */
export async function scanLithosViaHergmesAndExplorer(
  hergmesState: LithosHergmesLiveState,
  explorer: LithosHistoricalClient,
  options: LithosScanOptions = {}
): Promise<LithosMarketSnapshot> {
  const tip = readHergmesTip(hergmesState);
  const rateWindow = Math.max(
    LITHOS_RETIRING_HOLD_BLOCKS,
    options.rateWindowBlocks ?? DEFAULT_RATE_WINDOW_BLOCKS
  );
  const minHeight = Math.max(0, tip.height - rateWindow);

  let explorerHeight: number | null = null;
  let historicalGateBoxes: readonly ChainBox[] = [];
  let explorerError: string | null = null;

  try {
    const hist = await explorer.fetchRecentGateBoxes(minHeight, options.signal);
    if (options.strictJoinSafety) assertSameLithosTip(tip, hist);
    explorerHeight = hist.height;
    historicalGateBoxes = hist.boxes;
  } catch (err) {
    if (options.signal?.aborted || (options.strictJoinSafety && err instanceof LithosTipChangedError)) throw err;
    explorerError = err instanceof Error ? err.message : "Explorer retiring-hold scan failed.";
    if (options.strictJoinSafety) {
      throw new LithosScanError(
        `50-block retiring-key hold scan failed: ${explorerError}`,
        err instanceof LithosScanError ? err.status : 0,
        err
      );
    }
  }

  const snapshot = assembleHergmesSnapshot(hergmesState, tip, {
    explorerHeight,
    explorerError,
    historicalGateBoxes,
    rateWindowBlocks: rateWindow
  });

  if (options.strictJoinSafety && !snapshot.joinSafe) {
    throw new LithosConflictError(snapshot.joinBlockReason || "Protocol state is not Join-safe.");
  }

  return snapshot;
}

/**
 * Pure single-source Explorer API v1 scan (used as fallback when Hergmes is offline
 * or when the user chooses Explorer-only mode). Strictly brackets every read with
 * matching height and block IDs before and after the scan (§4.4 Rule 3).
 */
export async function scanLithosViaExplorerOnly(
  explorer: LithosHistoricalClient,
  options: LithosScanOptions = {}
): Promise<LithosMarketSnapshot> {
  return scanExplorerSnapshot(explorer, options, true);
}

/** Browse the confirmed and pending book without scanning historical gate boxes. */
export async function scanLithosMarketViaExplorer(
  explorer: LithosHistoricalClient,
  signal?: AbortSignal
): Promise<LithosMarketSnapshot> {
  return scanExplorerSnapshot(explorer, { signal }, false);
}

async function scanExplorerSnapshot(
  explorer: LithosHistoricalClient,
  options: LithosScanOptions,
  includeHistory: boolean
): Promise<LithosMarketSnapshot> {
  const signal = options.signal;
  const rateWindow = Math.max(
    LITHOS_RETIRING_HOLD_BLOCKS,
    options.rateWindowBlocks ?? DEFAULT_RATE_WINDOW_BLOCKS
  );

  const hBefore = await explorer.fetchHeight(signal);
  const minHeight = Math.max(0, hBefore.height - rateWindow);

  const [emissionBoxes, configBoxes, queueTokenBoxes, collatTokenBoxes, mempoolTxs, history] =
    await Promise.all([
      explorer.fetchUnspentByTokenIdExhaustive(LITHOS_EMISSION_NFT, signal),
      explorer.fetchUnspentByTokenIdExhaustive(LITHOS_CONFIG_NFT, signal),
      explorer.fetchUnspentByTokenIdExhaustive(LITHOS_QUEUE_TOKEN_ID, signal),
      explorer.fetchUnspentByTokenIdExhaustive(LITHOS_COLLATERAL_TOKEN_ID, signal),
      explorer.fetchGuardMempoolTxs(signal),
      includeHistory ? explorer.fetchGateHistory(minHeight, signal) : []
    ]);

  const hAfter = await explorer.fetchHeight(signal);
  assertSameLithosTip(hBefore, hAfter);

  // Merge confirmed gate boxes (queue boxes from queueToken query + PoS boxes from collatToken query)
  const gateMap = new Map<string, ChainBox>();
  for (const b of [...queueTokenBoxes, ...collatTokenBoxes]) {
    if (isQueueBox(b) || isProofOfSpendBox(b)) {
      gateMap.set(b.boxId, b);
    }
  }

  const collateralBoxes = collatTokenBoxes.filter(isCollateralBox);

  const snapshot = assembleLithosSnapshot({
    sourceMode: "explorer",
    height: hAfter.height,
    blockId: hAfter.blockId,
    explorerHeight: includeHistory ? hAfter.height : null,
    explorerError: null,
    confirmedGuardBoxes: emissionBoxes,
    confirmedConfigBoxes: configBoxes,
    confirmedGateBoxes: Array.from(gateMap.values()),
    confirmedCollateralBoxes: collateralBoxes,
    mempoolTxs,
    historicalGateBoxes: history,
    rateWindowBlocks: includeHistory ? rateWindow : 0
  });

  if (options.strictJoinSafety && !snapshot.joinSafe) {
    throw new LithosConflictError(snapshot.joinBlockReason || "Protocol state is not Join-safe.");
  }

  return snapshot;
}
