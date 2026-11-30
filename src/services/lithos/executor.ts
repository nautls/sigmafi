/**
 * SECURITY AUDIT BOUNDARY: Lithos 10-step Join & EIP-27 Claim execution orchestrator.
 *
 * Implements EMISSIONS-IMPLEMENTATION.MD §8 (Pre-flight checklist), §6.4 #5 (Multi-position
 * sequential chaining with stop-on-first-failure), and §7 (Coinbase claim execution).
 */
import { Amount, Box, EIP12UnsignedTransaction, Network, SignedTransaction } from "@fleet-sdk/common";
import { ChainBox } from "../zc/boxes";
import { ZcTxCheckResult } from "../zc/chainClient";
import { indexWalletAddresses, normalizeWalletUtxo } from "../zc/tx/funding";
import { NautilusSignOptions, ZcWalletAddresses } from "../zc/tx/types";
import {
  buildLithosClaimTx,
  BuiltLithosClaimTx,
  LithosCoinbaseBox
} from "./claimBuilder";
import {
  assertSameLithosTip,
  LithosChainHeight,
  LithosConflictError,
  LithosInvariantError,
  LithosPinMismatchError,
  LithosRefusalError,
  LithosScanError
} from "./client";
import { lenderKeyHashFromAddress } from "./codec";
import {
  assertSignedJoinExtensionOrder,
  buildLithosJoinTx,
  BuiltLithosJoinTx
} from "./joinBuilder";
import { assertLithosJoinContext, ExclusionEntry, LithosMarketSnapshot } from "./scanner";

export interface LithosWalletAdapter {
  readonly network: Network;
  getAddresses(): Promise<ZcWalletAddresses>;
  getUtxos(force?: boolean): Promise<readonly Box<Amount>[]>;
  getCurrentHeight(): Promise<number>;
  signTx(
    unsignedTx: EIP12UnsignedTransaction,
    options?: NautilusSignOptions
  ): Promise<SignedTransaction>;
  submitTx(signedTx: SignedTransaction): Promise<string>;
}

export interface LithosExecDeps {
  readonly wallet: LithosWalletAdapter;
  /** Runs a fresh strict pre-flight scan immediately before building & signing. */
  scanFresh(signal?: AbortSignal): Promise<LithosMarketSnapshot>;
  /** Reads the chain anchor and checks the live mempool when the source supports it. */
  getJoinTip(snapshot: LithosMarketSnapshot, lenderKeyHash: string, signal?: AbortSignal): Promise<LithosChainHeight>;
  /** Reads the current height for claims. */
  getLiveHeight(signal?: AbortSignal): Promise<number>;
  /** Optional dry-run check (e.g. Hergmes `broadcast: false`). */
  checkTransaction?(signedTx: SignedTransaction, signal?: AbortSignal): Promise<ZcTxCheckResult>;
  /** Optional fallback submitter if Nautilus `submit_tx` fails transiently. */
  submitFallback?(signedTx: SignedTransaction, signal?: AbortSignal): Promise<string>;
}

// ─── Lender Key Candidate Evaluation ─────────────────────────────────────────

export interface EvaluatedWalletKey {
  readonly address: string;
  readonly pubKeyHex: string;
  readonly keyHash: string;
  readonly source: "unused" | "used" | "change";
  readonly available: boolean;
  readonly exclusion: ExclusionEntry | null;
}

/**
 * Evaluates every P2PK address exposed by Nautilus in preferred EIP-3 order:
 * `unusedAddresses` first, then `usedAddresses`, then `changeAddress` (deduplicated).
 * An address is available whenever it is not in the active set, queue, live collateral,
 * mempool emission steps, or 50-block retiring Proof-of-Spend window.
 */
export function evaluateWalletLenderKeys(
  addresses: ZcWalletAddresses,
  exclusionMap: ReadonlyMap<string, ExclusionEntry>,
  network: Network = Network.Mainnet
): EvaluatedWalletKey[] {
  const ordered: { addr: string; source: EvaluatedWalletKey["source"] }[] = [
    ...addresses.unusedAddresses.map((addr) => ({ addr, source: "unused" as const })),
    ...addresses.usedAddresses.map((addr) => ({ addr, source: "used" as const })),
    ...(addresses.changeAddress ? [{ addr: addresses.changeAddress, source: "change" as const }] : [])
  ];

  const seen = new Set<string>();
  const out: EvaluatedWalletKey[] = [];

  for (const item of ordered) {
    const clean = item.addr.trim();
    if (!clean) continue;
    let info: { readonly pkHex: string; readonly keyHash: string };
    try {
      info = lenderKeyHashFromAddress(clean, network);
    } catch {
      continue;
    }
    if (seen.has(info.keyHash)) continue;
    seen.add(info.keyHash);
    const exclusion = exclusionMap.get(info.keyHash) ?? null;
    out.push({
      address: clean,
      pubKeyHex: info.pkHex,
      keyHash: info.keyHash,
      source: item.source,
      available: exclusion === null,
      exclusion
    });
  }

  return out;
}

/**
 * Picks up to `count` free P2PK lender addresses from the wallet, preferring
 * unused EIP-3 addresses first and including used addresses free of the Lithos
 * emission system when `allowUsedWalletAddresses` is true (default).
 */
export function pickFreeWalletKeys(
  evaluated: readonly EvaluatedWalletKey[],
  count: number,
  allowUsedWalletAddresses = true
): EvaluatedWalletKey[] {
  const freeUnused = evaluated.filter((k) => k.available && k.source === "unused");
  if (!allowUsedWalletAddresses) {
    return freeUnused.slice(0, count);
  }
  const freeOther = evaluated.filter((k) => k.available && k.source !== "unused");
  return [...freeUnused, ...freeOther].slice(0, count);
}

// ─── Single Join Execution (§8) ──────────────────────────────────────────────

export interface ExecuteLithosJoinParams {
  /** Mandatory explicit user opt-in acknowledging permanent non-withdrawal (§3). */
  readonly acknowledgeNoWithdrawal: boolean;
  /** Mandatory explicit confirmation that this wallet is not shared with a Lithos Client. */
  readonly acknowledgeNotLithosClientWallet: boolean;
  /** Chosen P2PK lender address (must not be in active set, queue, or 50-block PoS hold). */
  readonly lenderAddress: string;
  /** Priority fee `p` in nanoERG (`0n` default). */
  readonly priorityFeeNanoErg: bigint;
  /** Permit ceiling approved by user in modal; prevents surprise permit jump. */
  readonly maxPermitLit?: bigint;
  readonly signal?: AbortSignal;
}

export interface LithosJoinResult {
  readonly txId: string;
  readonly built: BuiltLithosJoinTx;
  readonly snapshot: LithosMarketSnapshot;
}

let joinExecutionQueue: Promise<void> = Promise.resolve();

async function withJoinMutex<T>(fn: () => Promise<T>): Promise<T> {
  const previous = joinExecutionQueue;
  let release!: () => void;
  joinExecutionQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
  }
}

function isUserCancelledError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const obj = err as { code?: unknown; info?: unknown; message?: unknown };
  const msg = String(obj.info ?? obj.message ?? "");
  return obj.code === 2 || /user declined|rejected|cancel/i.test(msg);
}

/**
 * Executes a single Lithos Join through the pre-flight safety pipeline.
 */
export async function executeLithosJoin(
  params: ExecuteLithosJoinParams,
  deps: LithosExecDeps
): Promise<LithosJoinResult> {
  if (params.acknowledgeNoWithdrawal !== true) {
    throw new LithosRefusalError(
      "You must explicitly confirm that a Lithos Join cannot be withdrawn, cancelled, or refunded."
    );
  }
  if (params.acknowledgeNotLithosClientWallet !== true) {
    throw new LithosRefusalError(
      "You must confirm that the wallet you are using is not associated with a Lithos Client."
    );
  }

  return await withJoinMutex(async () => {
    // Fresh strict scan (pins, height bracket, tip walk, active/queue/PoS exclusion, completeness)
    const snapshot = await deps.scanFresh(params.signal);
    const exclusionMap = snapshot.excludedKeys;

    // Validate lender key against active set, queue, collateral, mempool, and 50-block PoS hold
    const lenderInfo = lenderKeyHashFromAddress(params.lenderAddress, Network.Mainnet);
    const hit = exclusionMap.get(lenderInfo.keyHash);
    if (hit) {
      throw new LithosRefusalError(
        `Selected lender address is currently active or retiring in the Lithos emission system (${hit.detail}). Please choose a free address.`
      );
    }

    const addresses = await deps.wallet.getAddresses();
    const walletBook = indexWalletAddresses(addresses, deps.wallet.network);
    const rawUtxos = await deps.wallet.getUtxos(true);
    const walletUtxos: ChainBox[] = rawUtxos.map(normalizeWalletUtxo);

    // Build & verify all invariants before signing
    const built = buildLithosJoinTx({
      snapshot,
      exclusionMap,
      lenderAddress: params.lenderAddress,
      priorityFeeNanoErg: params.priorityFeeNanoErg,
      walletBook,
      walletUtxos,
      creationHeight: snapshot.height,
      maxPermitLit: params.maxPermitLit
    });

    const getTip = (anchor: LithosMarketSnapshot) => deps.getJoinTip(anchor, lenderInfo.keyHash, params.signal);
    assertSameLithosTip(snapshot, await getTip(snapshot));

    let signedTx: SignedTransaction;
    try {
      signedTx = await deps.wallet.signTx(built.unsignedTx, {
        signers: built.signers
      });
    } catch (err) {
      if (isUserCancelledError(err)) throw new LithosRefusalError("Signing cancelled in Nautilus.");
      throw err;
    }

    assertSignedJoinExtensionOrder(signedTx, built.lenderPubKeyHex);

    if (deps.checkTransaction) {
      const check = await deps.checkTransaction(signedTx, params.signal);
      if (!check.ok) {
        throw new LithosConflictError(
          `Dry-run validation rejected transaction (${check.reason}): ${check.message}`
        );
      }
    }

    let verified = snapshot;
    async function verifyBeforeBroadcast() {
      const tip = await getTip(verified);
      if (tip.height === verified.height && tip.blockId === verified.blockId) return;
      const fresh = await deps.scanFresh(params.signal);
      if (!fresh.joinSafe) {
        throw new LithosConflictError(fresh.joinBlockReason || "Could not revalidate the signed Join.");
      }
      assertLithosJoinContext(snapshot, fresh, lenderInfo.keyHash);
      assertSameLithosTip(fresh, await getTip(fresh));
      verified = fresh;
    }

    await verifyBeforeBroadcast();
    let txId: string;
    try {
      txId = await deps.wallet.submitTx(signedTx);
    } catch (submitErr) {
      if (!deps.submitFallback) throw submitErr;
      await verifyBeforeBroadcast();
      txId = await deps.submitFallback(signedTx, params.signal);
    }
    return { txId: txId.toLowerCase(), built, snapshot };
  });
}

// ─── EIP-27 Coinbase Claim Execution (§7) ────────────────────────────────────

export interface ExecuteLithosClaimParams {
  readonly coinbases: readonly LithosCoinbaseBox[];
  readonly destinationAddress?: string;
  readonly signal?: AbortSignal;
}

export interface LithosClaimResult {
  readonly txId: string;
  readonly built: BuiltLithosClaimTx;
}

export async function executeLithosClaim(
  params: ExecuteLithosClaimParams,
  deps: Pick<
    LithosExecDeps,
    "wallet" | "getLiveHeight" | "checkTransaction" | "submitFallback"
  >
): Promise<LithosClaimResult> {
  const [addresses, rawUtxos, currentHeight] = await Promise.all([
    deps.wallet.getAddresses(),
    deps.wallet.getUtxos(true),
    deps.getLiveHeight(params.signal).catch(() => deps.wallet.getCurrentHeight())
  ]);

  if (!Number.isInteger(currentHeight) || currentHeight <= 0) {
    throw new LithosScanError("Could not determine current Ergo height for coinbase claim.");
  }

  const walletBook = indexWalletAddresses(addresses, deps.wallet.network);
  const walletUtxos = rawUtxos.map(normalizeWalletUtxo);

  const built = buildLithosClaimTx({
    coinbases: params.coinbases,
    walletBook,
    walletUtxos,
    currentHeight,
    destinationAddress: params.destinationAddress
  });

  let signedTx: SignedTransaction;
  try {
    // Pass explicit per-input signers for the miner-reward v0 P2S inputs + any funding inputs
    signedTx = await deps.wallet.signTx(built.unsignedTx, { signers: built.signers });
  } catch (err) {
    if (isUserCancelledError(err)) {
      throw new LithosRefusalError("Coinbase claim signing cancelled in Nautilus.");
    }
    // Fallback for older EIP-12 connectors that infer v0 miner-reward signers without options
    try {
      signedTx = await deps.wallet.signTx(built.unsignedTx);
    } catch (fallbackErr) {
      if (isUserCancelledError(fallbackErr)) {
        throw new LithosRefusalError("Coinbase claim signing cancelled in Nautilus.");
      }
      throw err;
    }
  }

  if (deps.checkTransaction) {
    const check = await deps.checkTransaction(signedTx, params.signal);
    if (!check.ok) {
      throw new LithosConflictError(
        `Coinbase claim rejected by dry-run (${check.reason}): ${check.message}`
      );
    }
  }

  let txId: string;
  try {
    txId = await deps.wallet.submitTx(signedTx);
  } catch (submitErr) {
    if (deps.submitFallback) {
      txId = await deps.submitFallback(signedTx, params.signal);
    } else {
      throw submitErr;
    }
  }

  return { txId: txId.toLowerCase(), built };
}

export function formatLithosError(err: unknown): string {
  if (
    err instanceof LithosRefusalError ||
    err instanceof LithosConflictError ||
    err instanceof LithosPinMismatchError ||
    err instanceof LithosInvariantError ||
    err instanceof LithosScanError
  ) {
    return err.message;
  }
  if (err && typeof err === "object") {
    const obj = err as { code?: unknown; info?: unknown; message?: unknown };
    const info =
      typeof obj.info === "string"
        ? obj.info
        : typeof obj.message === "string"
          ? obj.message
          : "";
    if (obj.code === 2 || /user declined|rejected|cancel/i.test(info)) {
      return "Signing cancelled in Nautilus.";
    }
    if (obj.code === 1 || /proof|prover|ergotree|version 3/i.test(info)) {
      return `Nautilus failed to prove this transaction${
        info ? ` (${info})` : ""
      }. Ensure Nautilus v2.0.0-beta.3+ is installed and rescan if the emission box moved.`;
    }
    if (info) return info;
  }
  if (err instanceof Error && err.message) return err.message;
  return "Lithos transaction failed.";
}
