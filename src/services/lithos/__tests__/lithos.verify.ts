/* eslint-disable no-console */
/**
 * Automated verification suite for the isolated Lithos Collateral Market subsystem
 * (`src/services/lithos/`).
 *
 * Verifies:
 *  1. Cryptographic integrity of all pinned mainnet constants (Appendices A & B).
 *  2. Exact Sigma encodings matching EMISSIONS-IMPLEMENTATION.MD §6.1 & Appendix C.
 *  3. BigInt-safe JSON parsing on `Long.MAX` (9223372036854775807) without rounding.
 *  4. Permit curve, priority-fee formula, and APR/wait calculations (including L = null).
 *  5. Scanner completeness & fail-closed guarantees:
 *     - Live config R5 governance change -> pinsValid=false, joinSafe=false
 *     - Missing queue position -> completenessOk=false, joinSafe=false
 *     - Active-set count/hash mismatch -> completenessOk=false, joinSafe=false
 *     - Competing mempool spends (fork) -> mempoolFork=true, joinSafe=false
 *     - Explorer lag behind Hergmes -> joinSafe=false
 *     - 50-block retiring PoS box -> excluded even after spent
 *  6. Join builder positive + negative invariant tests (duplicate key blocked,
 *     extension key order `0, 2, 64, 65`, `permit = 0n` LIT omission, `avoidTokens`,
 *     exact `Long.MAX - 1n` decrement, post-sign extension verification).
 *  7. EIP-27 Coinbase Claim builder positive + negative tests (720-block lock enforcement,
 *     exact re-emission burn + pay-to-reemission payment, reward + fee box batching,
 *     small fee box wallet funding).
 *  8. Durable key registry (permanent post-broadcast lock, pre-broadcast cancel release,
 *     JSON backup export/import).
 *  9. Optional live mainnet read-only Hergmes + Explorer scan (`LIVE_SCAN=1`).
 */
import { Network, SignedTransaction } from "@fleet-sdk/common";
import { ErgoAddress } from "@fleet-sdk/core";
import { blake2b256, hex } from "@fleet-sdk/crypto";
import { SByte, SColl, SInt, SLong } from "@fleet-sdk/serializer";
import type { ChainBox } from "../../zc/boxes";
import { indexWalletAddresses } from "../../zc/tx/funding";
import { estimateLithosBid, type LithosBidBook, recommendLithosBid, simulateLithosBids } from "../bidSimulation";
import {
  affordableBidNano,
  assembleLithosMarketFromHergmes,
  assembleLithosSnapshot,
  assertLithosJoinContext,
  assertSignedJoinExtensionOrder,
  buildFeeHistoryReport,
  buildLithosClaimTx,
  buildLithosJoinTx,
  computeBidHeat,
  computeClearanceEconomics,
  computeClearanceSummary,
  computeFeeBookSummary,
  computeHighestBidEconomics,
  computePermit,
  computePositionEconomics,
  computePriorityFeeBreakdown,
  computeSteppedPermits,
  DEFAULT_LITHOS_EXPLORER_URL,
  EIP27_PAY_TO_REEMISSION_TREE,
  EIP27_REEMISSION_TOKEN_ID,
  encodeJoinR4,
  encodeJoinR5,
  encodeJoinR6,
  encodeJoinR7,
  encodeVar0Join,
  encodeVar2PubKey,
  evaluateWalletLenderKeys,
  executeLithosJoin,
  lenderKeyHashFromAddress,
  lenderKeyHashFromPubKey,
  LITHOS_COLLATERAL_TOKEN_ID,
  LITHOS_COLLATERAL_TREE,
  LITHOS_CONFIG_NFT,
  LITHOS_EMISSION_BOX_VALUE,
  LITHOS_EMISSION_NFT,
  LITHOS_ENFORCER_SCRIPT_HASH,
  LITHOS_GATE_ADDRESS,
  LITHOS_GATE_TREE,
  LITHOS_GUARD_TREE,
  LITHOS_LIT_TOKEN_ID,
  LITHOS_MINER_FEE_ERGO_TREE,
  LITHOS_PRINCIPAL_FLOOR,
  LITHOS_QUEUE_TOKEN_ID,
  LITHOS_VAR64_EMISSION_SCRIPT_HEX,
  LithosCoinbaseBox,
  LithosConflictError,
  LithosExecDeps,
  LithosExplorerBoxWithBlock,
  LithosExplorerClient,
  LithosHergmesLiveState,
  LithosHergmesStream,
  LithosInvariantError,
  LithosMempoolTx,
  LithosRefusalError,
  LithosScanError,
  LithosTipChangedError,
  loadLithosFeeHistory,
  medianBigInt,
  minerRewardAddressFromPubKey,
  minerRewardTreeFromPubKey,
  p2pkAddressFromPubKey,
  parseBigIntSafeJson,
  pickFreeWalletKeys,
  scanLithosMarketViaExplorer,
  scanLithosViaExplorerOnly,
  scanLithosViaHergmesAndExplorer,
  selectStratifiedBlockSamples,
  verifyPinnedConstants
} from "../index";

const assert = {
  ok(cond: unknown, msg?: string): void {
    if (!cond) throw new Error(msg || "Assertion failed");
  },
  equal<T>(actual: T, expected: T, msg?: string): void {
    if (actual !== expected) {
      throw new Error(
        `${msg ? `${msg}: ` : ""}expected ${String(expected)}, got ${String(actual)}`
      );
    }
  },
  throws(fn: () => unknown, match: RegExp | (new (...args: never[]) => Error), msg?: string): void {
    let threw = false;
    try {
      fn();
    } catch (err) {
      threw = true;
      if (match instanceof RegExp) {
        if (!match.test(err instanceof Error ? err.message : String(err))) {
          throw new Error(
            `${msg || "throws"}: error "${err instanceof Error ? err.message : String(err)}" did not match ${match}`
          );
        }
      } else if (!(err instanceof match)) {
        throw new Error(
          `${msg || "throws"}: expected ${match.name}, got ${err instanceof Error ? err.constructor.name : typeof err}`
        );
      }
    }
    if (!threw) throw new Error(`${msg || "throws"}: expected function to throw`);
  }
};

// Valid synthetic compressed secp256k1 keys (prefix 02/03 + 32 bytes)
function makeTestKey(seedByte: number): { pkHex: string; address: string; keyHash: string } {
  const b = seedByte.toString(16).padStart(2, "0");
  const pkHex = `02${b.repeat(32)}`;
  const address = p2pkAddressFromPubKey(pkHex, Network.Mainnet);
  const keyHash = lenderKeyHashFromPubKey(pkHex);
  return { pkHex, address, keyHash };
}

function makeHexId(n: number): string {
  return n.toString(16).padStart(64, "0");
}

function makeEmissionBox(opts: {
  boxId: string;
  activations?: number;
  activeKeyHashes: string[];
  head: bigint;
  tail: bigint;
  queueAmount?: bigint;
  collatAmount?: bigint;
  litAmount?: bigint;
}): ChainBox {
  const assets = [
    { tokenId: LITHOS_EMISSION_NFT, amount: 1n },
    { tokenId: LITHOS_QUEUE_TOKEN_ID, amount: opts.queueAmount ?? 9_223_372_036_854_775_757n },
    { tokenId: LITHOS_COLLATERAL_TOKEN_ID, amount: opts.collatAmount ?? 9_223_372_036_854_775_757n }
  ];
  if ((opts.litAmount ?? 824_968_000_000_000_000n) > 0n) {
    assets.push({
      tokenId: LITHOS_LIT_TOKEN_ID,
      amount: opts.litAmount ?? 824_968_000_000_000_000n
    });
  }
  return {
    boxId: opts.boxId,
    transactionId: makeHexId(100),
    index: 0,
    value: LITHOS_EMISSION_BOX_VALUE,
    creationHeight: 1_900_000,
    settlementHeight: 1_900_000,
    ergoTree: LITHOS_GUARD_TREE,
    assets,
    additionalRegisters: {
      R4: SInt(opts.activations ?? 50).toHex().toLowerCase(),
      R5: SColl(
        SColl(SByte),
        opts.activeKeyHashes.map((h) => hex.decode(h))
      )
        .toHex()
        .toLowerCase(),
      R6: SLong(opts.head).toHex().toLowerCase(),
      R7: SLong(opts.tail).toHex().toLowerCase()
    }
  };
}

function makeConfigBox(opts?: {
  enforcerHashHex?: string;
  permit?: [bigint, bigint, bigint];
}): ChainBox {
  const [floor, ceiling, slope] = opts?.permit ?? [
    2_000_000_000_000n,
    40_000_000_000_000n,
    20_000_000_000n
  ];
  const enf = opts?.enforcerHashHex ?? LITHOS_ENFORCER_SCRIPT_HASH;
  return {
    boxId: makeHexId(200),
    transactionId: makeHexId(201),
    index: 0,
    value: 1_000_000n,
    creationHeight: 1_888_000,
    settlementHeight: 1_888_000,
    ergoTree: "10010101",
    assets: [{ tokenId: LITHOS_CONFIG_NFT, amount: 1n }],
    additionalRegisters: {
      R4: SColl(SLong, [floor, ceiling, slope]).toHex().toLowerCase(),
      R5: SColl(SByte, hex.decode(enf)).toHex().toLowerCase(),
      R6: SColl(SByte, new Uint8Array(32)).toHex().toLowerCase(),
      R7: SColl(SByte, new Uint8Array(32)).toHex().toLowerCase()
    }
  };
}

function makeQueueBox(opts: {
  boxId: string;
  pkHex: string;
  position: bigint;
  priorityFee?: bigint;
  permitLit?: bigint;
}): ChainBox {
  const pf = opts.priorityFee ?? 0n;
  const bd = computePriorityFeeBreakdown(pf);
  const assets = [{ tokenId: LITHOS_QUEUE_TOKEN_ID, amount: 1n }];
  if ((opts.permitLit ?? 2_000_000_000_000n) > 0n) {
    assets.push({ tokenId: LITHOS_LIT_TOKEN_ID, amount: opts.permitLit ?? 2_000_000_000_000n });
  }
  return {
    boxId: opts.boxId,
    transactionId: makeHexId(300),
    index: 1,
    value: bd.queueBoxValue,
    creationHeight: 1_900_000,
    settlementHeight: 1_900_000,
    ergoTree: LITHOS_GATE_TREE,
    assets,
    additionalRegisters: {
      R4: encodeJoinR4(bd.finderShare),
      R5: encodeJoinR5(opts.pkHex),
      R6: encodeJoinR6(),
      R7: encodeJoinR7(opts.position)
    }
  };
}

function makeCollateralBox(opts: { boxId: string; pkHex: string; height?: number }): ChainBox {
  return {
    boxId: opts.boxId,
    transactionId: makeHexId(400),
    index: 1,
    value: LITHOS_PRINCIPAL_FLOOR,
    creationHeight: opts.height ?? 1_900_000,
    settlementHeight: opts.height ?? 1_900_000,
    ergoTree: LITHOS_COLLATERAL_TREE,
    assets: [
      { tokenId: LITHOS_COLLATERAL_TOKEN_ID, amount: 1n },
      { tokenId: LITHOS_LIT_TOKEN_ID, amount: 2_640_000_000_000n }
    ],
    additionalRegisters: {
      R4: encodeJoinR4(0n),
      R5: encodeJoinR5(opts.pkHex),
      R6: "0500",
      R7: "0200",
      R8: SColl(SByte, new Uint8Array(32)).toHex().toLowerCase()
    }
  };
}

function makePosBox(opts: { boxId: string; keyHash: string; height: number }): ChainBox {
  return {
    boxId: opts.boxId,
    transactionId: makeHexId(500),
    index: 2,
    value: 1_000_000n,
    creationHeight: opts.height,
    settlementHeight: opts.height,
    ergoTree: LITHOS_GATE_TREE,
    assets: [{ tokenId: LITHOS_COLLATERAL_TOKEN_ID, amount: 1n }],
    additionalRegisters: {
      R4: SColl(SByte, hex.decode(opts.keyHash)).toHex().toLowerCase()
    }
  };
}

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

async function run() {
  console.log("Running Lithos Collateral Market verification suite...");

  await test("1. All Appendix A & B pinned constants and hashes verify cryptographically", () => {
    const res = verifyPinnedConstants();
    assert.ok(res.ok, `Pin verification failed: ${res.errors.join("; ")}`);
  });

  await test("2. Register and extension encodings match §6.1 & Appendix C byte-for-byte", () => {
    assert.equal(encodeJoinR4(0n), "0580ade204", "R4 for p=0 (5,000,000)");
    assert.equal(encodeJoinR4(200_000n), "0580e2fa04", "R4 for p=0.001 ERG (5,200,000)");
    assert.equal(encodeJoinR6(), "0200", "R6 Byte 0");
    assert.equal(encodeJoinR7(50n), "0564", "R7 position 50");
    assert.equal(encodeVar0Join(), "0200", "var 0 Join");

    const k1 = makeTestKey(0x11);
    assert.equal(encodeJoinR5(k1.pkHex), `08cd${k1.pkHex}`, "R5 SigmaProp");
    assert.equal(encodeVar2PubKey(k1.pkHex), `07${k1.pkHex}`, "var 2 GroupElement");

    // Verify lender key hash == blake2b256(00 || 08 || cd || pk) == hash(P2PK ergoTree)
    const p2pkTree = ErgoAddress.fromBase58(k1.address).ergoTree.toLowerCase();
    assert.equal(p2pkTree, `0008cd${k1.pkHex}`);
    const expectedHash = hex.encode(blake2b256(hex.decode(p2pkTree))).toLowerCase();
    assert.equal(lenderKeyHashFromAddress(k1.address).keyHash, expectedHash);
    assert.equal(
      minerRewardTreeFromPubKey(k1.pkHex),
      `100204a00b08cd${k1.pkHex}ea02d192a39a8cc7a70173007301`
    );

    // Reject identity point & P2S addresses
    assert.throws(
      () => lenderKeyHashFromPubKey(`02${"00".repeat(32)}`),
      /Invalid compressed public key/
    );
    const p2sAddr = ErgoAddress.fromErgoTree(LITHOS_GATE_TREE, Network.Mainnet).toString();
    assert.throws(() => lenderKeyHashFromAddress(p2sAddr), /plain P2PK/);
  });

  await test("3. BigInt-safe JSON parser preserves Long.MAX token amounts without rounding", () => {
    const raw = `{"value":10000000,"assets":[{"tokenId":"abc","amount":9223372036854775807},{"tokenId":"def","amount":9223372036854775757}]}`;
    const parsed = parseBigIntSafeJson<{ value: string; assets: { amount: string }[] }>(raw);
    assert.equal(BigInt(parsed.assets[0].amount), 9_223_372_036_854_775_807n);
    assert.equal(BigInt(parsed.assets[1].amount), 9_223_372_036_854_775_757n);
    assert.equal(BigInt(parsed.assets[0].amount) - 1n, 9_223_372_036_854_775_806n);
  });

  await test("4. Permit curve, priority fee, and APR math match §2.2–§2.6 tables", () => {
    const cfg = {
      floor: 2_000_000_000_000n,
      ceiling: 40_000_000_000_000n,
      slope: 20_000_000_000n
    };
    assert.equal(computePermit(cfg, 0n), 2_000_000_000_000n);
    assert.equal(computePermit(cfg, 13n), 2_260_000_000_000n);
    assert.equal(computePermit(cfg, 500n), 12_000_000_000_000n);
    assert.equal(computePermit(cfg, 1900n), 40_000_000_000_000n);
    assert.equal(computePermit(cfg, 5000n), 40_000_000_000_000n);

    const stepped = computeSteppedPermits(cfg, 0n, 3);
    assert.equal(stepped.perPosition.length, 3);
    assert.equal(stepped.totalPermit, 2_000_000_000_000n + 2_020_000_000_000n + 2_040_000_000_000n);

    const pf0 = computePriorityFeeBreakdown(0n);
    assert.equal(pf0.queueBoxValue, 2_915_000_000n);
    assert.equal(pf0.r4FeeChannel, 5_000_000n);
    assert.equal(pf0.belowSoftFloor, false);
    assert.equal(pf0.exceedsBreakeven, false);

    const pfSmall = computePriorityFeeBreakdown(500_000n);
    assert.equal(pfSmall.belowSoftFloor, true);

    const pfHigh = computePriorityFeeBreakdown(90_000_000n);
    assert.equal(pfHigh.exceedsBreakeven, true);

    // Table check §2.6: L=36, A=100, backlog=500 -> wait ~16.67d, cycle ~17.67d, APR ~59.5%
    const econ = computePositionEconomics({
      priorityFee: 0n,
      permitLit: 12_000_000_000_000n,
      backlogAtJoin: 500n,
      activeSetCount: 100,
      blocksPerDay: 36
    });
    assert.equal(econ.expectedNetErg, 84_000_000n);
    assert.ok(econ.estimatedWaitDays !== null && Math.abs(econ.estimatedWaitDays - 16.6667) < 0.01);
    assert.ok(econ.estimatedAprPct !== null && Math.abs(econ.estimatedAprPct - 59.5) < 0.3);

    // Zero measured blocks -> null wait/APR
    const noRate = computePositionEconomics({
      priorityFee: 0n,
      permitLit: 2_000_000_000_000n,
      backlogAtJoin: 0n,
      activeSetCount: 50,
      blocksPerDay: null
    });
    assert.equal(noRate.estimatedWaitDays, null);
    assert.equal(noRate.estimatedAprPct, null);
  });

  // Shared keys for scanner & builder tests
  const kActive = makeTestKey(0x21);
  const kPosUnspent = makeTestKey(0x22);
  const kQueued = makeTestKey(0x23);
  const kRetiredRecent = makeTestKey(0x24);
  const kRetiredOld = makeTestKey(0x25);
  const kFree1 = makeTestKey(0x31);
  const kFree2 = makeTestKey(0x32);
  const kWalletFunding = makeTestKey(0x41);

  const baseRawState = () => ({
    sourceMode: "hergmes+explorer" as const,
    height: 1_900_100,
    blockId: makeHexId(999),
    explorerHeight: 1_900_100,
    explorerError: null,
    confirmedGuardBoxes: [
      makeEmissionBox({
        boxId: makeHexId(1),
        activeKeyHashes: [kActive.keyHash, kPosUnspent.keyHash],
        head: 50n,
        tail: 51n
      })
    ],
    confirmedConfigBoxes: [makeConfigBox()],
    confirmedGateBoxes: [
      makeQueueBox({ boxId: makeHexId(2), pkHex: kQueued.pkHex, position: 50n }),
      makePosBox({ boxId: makeHexId(3), keyHash: kPosUnspent.keyHash, height: 1_900_095 })
    ],
    confirmedCollateralBoxes: [
      makeCollateralBox({ boxId: makeHexId(4), pkHex: kActive.pkHex })
    ],
    mempoolTxs: [] as LithosMempoolTx[],
    historicalGateBoxes: [
      makePosBox({ boxId: makeHexId(5), keyHash: kRetiredRecent.keyHash, height: 1_900_060 }), // 40 blocks ago -> MUST exclude!
      makePosBox({ boxId: makeHexId(6), keyHash: kRetiredOld.keyHash, height: 1_900_010 }) // 90 blocks ago -> outside 50-blk hold
    ],
    rateWindowBlocks: 5_040
  });

  await test("5. Scanner passes completeness checks and populates all exclusion rows", () => {
    const snap = assembleLithosSnapshot(baseRawState());
    assert.equal(snap.pinsValid, true);
    assert.equal(snap.completenessOk, true);
    assert.equal(snap.joinSafe, true);
    assert.ok(snap.excludedKeys.has(kActive.keyHash), "Active collateral excluded");
    assert.ok(snap.excludedKeys.has(kPosUnspent.keyHash), "Unspent PoS excluded");
    assert.ok(snap.excludedKeys.has(kQueued.keyHash), "Queued key excluded");
    assert.ok(snap.excludedKeys.has(kRetiredRecent.keyHash), "40-blk retired PoS excluded");
    assert.ok(!snap.excludedKeys.has(kRetiredOld.keyHash), "90-blk old PoS not in 50-blk hold");
    assert.ok(!snap.excludedKeys.has(kFree1.keyHash), "Fresh key is free");
    assert.equal(snap.recentBlocksCount, 3, "3 PoS boxes counted in rate window");
    assert.ok(snap.measuredBlocksPerDay !== null && snap.measuredBlocksPerDay > 0);
  });

  await test("Explorer browsing skips history while Join reads it under one tip bracket", async () => {
    const raw = baseRawState();
    const explorer = new LithosExplorerClient();
    let tipReads = 0;
    let historyReads = 0;
    let afterBlockId = raw.blockId;
    explorer.fetchHeight = async () => ({
      height: raw.height,
      blockId: tipReads++ % 2 === 0 ? raw.blockId : afterBlockId
    });
    const unspent = new Map([
      [LITHOS_EMISSION_NFT, raw.confirmedGuardBoxes],
      [LITHOS_CONFIG_NFT, raw.confirmedConfigBoxes],
      [LITHOS_QUEUE_TOKEN_ID, [raw.confirmedGateBoxes[0]]],
      [LITHOS_COLLATERAL_TOKEN_ID, [...raw.confirmedCollateralBoxes, raw.confirmedGateBoxes[1]]]
    ]);
    explorer.fetchUnspentByTokenIdExhaustive = async (tokenId) => unspent.get(tokenId) ?? [];
    explorer.fetchGuardMempoolTxs = async () => [];
    explorer.fetchGateHistory = async () => {
      historyReads++;
      return raw.historicalGateBoxes;
    };

    const market = await scanLithosMarketViaExplorer(explorer);
    assert.equal(tipReads, 2);
    assert.equal(historyReads, 0);
    assert.equal(market.completenessOk, true);
    assert.equal(market.joinSafe, false, "A browse snapshot cannot authorize a Join");

    const strictOptions = { strictJoinSafety: true, rateWindowBlocks: 60 };
    const signing = await scanLithosViaExplorerOnly(explorer, strictOptions);
    assert.equal(tipReads, 4, "The strict Explorer scan uses a single tip bracket");
    assert.equal(historyReads, 1);
    assert.equal(signing.joinSafe, true);
    assert.ok(signing.excludedKeys.has(kRetiredRecent.keyHash), "Include recently spent PoS boxes");

    afterBlockId = makeHexId(1_001);
    const failure = await scanLithosViaExplorerOnly(explorer, strictOptions).catch((error) => error);
    assert.ok(failure instanceof LithosTipChangedError, "Reject a same-height reorg before signing");
  });

  await test("Hergmes book remains browseable without history while strict Join requires the same chain tip", async () => {
    const raw = baseRawState();
    const state: LithosHergmesLiveState = {
      phase: "live",
      tip: { height: raw.height, headerId: raw.blockId },
      error: null,
      guardConfirmed: raw.confirmedGuardBoxes,
      gateConfirmed: raw.confirmedGateBoxes,
      collateralConfirmed: raw.confirmedCollateralBoxes,
      configConfirmed: raw.confirmedConfigBoxes,
      guardPending: [],
      gatePending: [],
      collateralPending: []
    };
    const market = assembleLithosMarketFromHergmes(state);
    assert.equal(market.completenessOk, true);
    assert.equal(market.joinSafe, false);
    assert.equal(market.measuredBlocksPerDay, null);

    const explorer = new LithosExplorerClient();
    const history = { height: raw.height, blockId: raw.blockId, boxes: raw.historicalGateBoxes };
    explorer.fetchRecentGateBoxes = async () => history;
    const strictOptions = { strictJoinSafety: true, rateWindowBlocks: 60 };
    const signing = await scanLithosViaHergmesAndExplorer(state, explorer, strictOptions);
    assert.equal(signing.joinSafe, true);
    assert.ok(signing.excludedKeys.has(kRetiredRecent.keyHash));

    explorer.fetchRecentGateBoxes = async () => ({ ...history, blockId: makeHexId(1_002) });
    const failure = await scanLithosViaHergmesAndExplorer(state, explorer, strictOptions).catch((error) => error);
    assert.ok(failure instanceof LithosTipChangedError, "Reject an explorer on a different fork at the same height");
  });

  await test("Explorer tip lookup does not call a fallback endpoint when rate-limited", async () => {
    const fetchOriginal = globalThis.fetch;
    let reads = 0;
    globalThis.fetch = async () => {
      reads++;
      return new Response("Too many requests", { status: 429 });
    };
    try {
      const failure = await new LithosExplorerClient().fetchHeight().catch((error) => error);
      assert.ok(failure instanceof LithosScanError && failure.status === 429);
      assert.equal(reads, 1);
    } finally {
      globalThis.fetch = fetchOriginal;
    }
  });

  await test("Retiring-key history rejects partial or overlapping Explorer pages", async () => {
    const fetchOriginal = globalThis.fetch;
    const rows = Array.from({ length: 250 }, (_, i) => ({
      boxId: makeHexId(10_000 + i),
      transactionId: makeHexId(20_000 + i),
      creationHeight: 1_900_100 - i,
      value: "1000000",
      ergoTree: LITHOS_GATE_TREE,
      assets: [{ tokenId: LITHOS_COLLATERAL_TOKEN_ID, amount: 1 }],
      additionalRegisters: {}
    }));
    let defect: "short" | "overlap" | null = null;
    globalThis.fetch = async (input) => {
      const url = new URL(String(input));
      const offset = Number(url.searchParams.get("offset"));
      const limit = Number(url.searchParams.get("limit"));
      const items = rows.slice(offset, offset + limit);
      if (offset === 100 && defect === "short") items.pop();
      if (offset === 100 && defect === "overlap") items[0] = rows[99];
      return new Response(JSON.stringify({ total: rows.length, items }));
    };
    try {
      const explorer = new LithosExplorerClient();
      assert.equal((await explorer.fetchGateHistory(1_899_950)).length, rows.length);
      for (const invalid of ["short", "overlap"] as const) {
        defect = invalid;
        const failure = await explorer.fetchGateHistory(1_899_950).catch((err) => err);
        assert.ok(failure instanceof LithosScanError, `Reject ${invalid} history before signing`);
      }
    } finally {
      globalThis.fetch = fetchOriginal;
    }
  });

  await test("6. Scanner fails closed on governance R5 change, incomplete queue, mempool fork, and Explorer lag", () => {
    // 6a. Governance changed config R5
    const badCfg = baseRawState();
    badCfg.confirmedConfigBoxes = [makeConfigBox({ enforcerHashHex: "aa".repeat(32) })];
    const snapCfg = assembleLithosSnapshot(badCfg);
    assert.equal(snapCfg.pinsValid, false);
    assert.equal(snapCfg.joinSafe, false);

    // 6b. Incomplete queue scan (missing position 50)
    const missingQ = baseRawState();
    missingQ.confirmedGateBoxes = [
      makePosBox({ boxId: makeHexId(3), keyHash: kPosUnspent.keyHash, height: 1_900_095 })
    ];
    const snapQ = assembleLithosSnapshot(missingQ);
    assert.equal(snapQ.completenessOk, false);
    assert.equal(snapQ.joinSafe, false);

    // 6c. Active-set mismatch (missing collateral box)
    const missingCol = baseRawState();
    missingCol.confirmedCollateralBoxes = [];
    const snapCol = assembleLithosSnapshot(missingCol);
    assert.equal(snapCol.completenessOk, false);
    assert.equal(snapCol.joinSafe, false);

    // 6d. Mempool fork (two txs spending emission box)
    const fork = baseRawState();
    const forkNextA = makeEmissionBox({
      boxId: makeHexId(701),
      activeKeyHashes: [kActive.keyHash, kPosUnspent.keyHash],
      head: 50n,
      tail: 52n
    });
    const forkNextB = makeEmissionBox({
      boxId: makeHexId(702),
      activeKeyHashes: [kActive.keyHash, kPosUnspent.keyHash],
      head: 50n,
      tail: 52n
    });
    fork.mempoolTxs = [
      { txId: makeHexId(801), inputBoxIds: [makeHexId(1)], inputBoxes: [], outputs: [forkNextA] },
      { txId: makeHexId(802), inputBoxIds: [makeHexId(1)], inputBoxes: [], outputs: [forkNextB] }
    ];
    const snapFork = assembleLithosSnapshot(fork);
    assert.equal(snapFork.mempoolFork, true);
    assert.equal(snapFork.joinSafe, false);

    // 6e. Explorer behind Hergmes tip
    const lagged = baseRawState();
    lagged.explorerHeight = 1_900_099;
    const snapLag = assembleLithosSnapshot(lagged);
    assert.equal(snapLag.explorerLagBlocks, 1);
    assert.equal(snapLag.joinSafe, false);
  });

  await test("7. Join builder passes invariants, preserves Long.MAX - 1n & extension order 0,2,64,65, and blocks duplicates", () => {
    const snap = assembleLithosSnapshot(baseRawState());
    const walletBook = indexWalletAddresses(
      {
        changeAddress: kWalletFunding.address,
        usedAddresses: [kWalletFunding.address],
        unusedAddresses: [kFree1.address, kFree2.address]
      },
      Network.Mainnet
    );

    const fundingUtxos: ChainBox[] = [
      // Poison UTXO carrying a queue token — MUST be skipped by avoidTokens!
      {
        boxId: makeHexId(900),
        transactionId: makeHexId(901),
        index: 0,
        value: 100_000_000_000n,
        creationHeight: 1_899_000,
        settlementHeight: 1_899_000,
        ergoTree: walletBook.changeTreeHex,
        assets: [{ tokenId: LITHOS_QUEUE_TOKEN_ID, amount: 1n }],
        additionalRegisters: {}
      },
      // Clean ERG + LIT funding UTXO
      {
        boxId: makeHexId(902),
        transactionId: makeHexId(903),
        index: 0,
        value: 10_000_000_000n,
        creationHeight: 1_899_000,
        settlementHeight: 1_899_000,
        ergoTree: walletBook.changeTreeHex,
        assets: [{ tokenId: LITHOS_LIT_TOKEN_ID, amount: 5_000_000_000_000n }],
        additionalRegisters: {}
      }
    ];

    const built = buildLithosJoinTx({
      snapshot: snap,
      exclusionMap: snap.excludedKeys,
      lenderAddress: kFree1.address,
      priorityFeeNanoErg: 1_000_000n, // 0.001 ERG priority fee
      walletBook,
      walletUtxos: fundingUtxos,
      creationHeight: snap.height
    });

    assert.equal(built.position, 51n);
    assert.equal(built.permitLit, 2_020_000_000_000n, "backlog 1 -> 2,020 LIT permit");
    assert.equal(built.unsignedTx.inputs.length, 2, "poison box skipped, only emission + clean UTXO");
    assert.equal(built.unsignedTx.inputs[1].boxId, makeHexId(902));
    assert.equal(built.signers[0], null);
    assert.equal(built.signers[1], kWalletFunding.address);
    assert.equal(
      JSON.stringify(Object.keys(built.unsignedTx.inputs[0].extension)),
      JSON.stringify(["0", "2", "64", "65"])
    );
    assert.equal(
      BigInt(built.unsignedTx.outputs[0].assets[1].amount),
      9_223_372_036_854_775_756n,
      "Exact Long.MAX-scale BigInt decrement"
    );
    assert.equal(built.unsignedTx.outputs[1].additionalRegisters.R4, "0580e2fa04");
    assert.equal(built.unsignedTx.outputs[1].additionalRegisters.R8, undefined);

    // Zero permit omits LIT token on queue box
    const zeroPermitRaw = baseRawState();
    zeroPermitRaw.confirmedConfigBoxes = [makeConfigBox({ permit: [0n, 0n, 0n] })];
    const snapZero = assembleLithosSnapshot(zeroPermitRaw);
    const builtZero = buildLithosJoinTx({
      snapshot: snapZero,
      exclusionMap: snapZero.excludedKeys,
      lenderAddress: kFree2.address,
      priorityFeeNanoErg: 0n,
      walletBook,
      walletUtxos: fundingUtxos,
      creationHeight: snapZero.height
    });
    assert.equal(builtZero.permitLit, 0n);
    assert.equal(builtZero.unsignedTx.outputs[1].assets.length, 1, "LIT omitted when permit=0");

    // Duplicate key MUST be refused
    assert.throws(
      () =>
        buildLithosJoinTx({
          snapshot: snap,
          exclusionMap: snap.excludedKeys,
          lenderAddress: kActive.address,
          priorityFeeNanoErg: 0n,
          walletBook,
          walletUtxos: fundingUtxos,
          creationHeight: snap.height
        }),
      LithosRefusalError
    );

    // Post-sign extension order verification catches tampering
    const tamperedSigned: SignedTransaction = {
      id: makeHexId(777),
      inputs: [
        {
          boxId: built.unsignedTx.inputs[0].boxId,
          spendingProof: {
            proofBytes: "",
            extension: {
              "0": "0200",
              "2": `07${kFree1.pkHex}`,
              "64": LITHOS_VAR64_EMISSION_SCRIPT_HEX
              // Missing 65!
            }
          }
        }
      ],
      dataInputs: [{ boxId: built.configBoxId }],
      outputs: []
    };
    assert.throws(
      () => assertSignedJoinExtensionOrder(tamperedSigned, kFree1.pkHex),
      LithosInvariantError
    );
  });

  await test("8. EIP-27 Coinbase Claim builder enforces 720-block lock, exact burn & pay-to-reemission", () => {
    const walletBook = indexWalletAddresses(
      {
        changeAddress: kWalletFunding.address,
        usedAddresses: [kWalletFunding.address],
        unusedAddresses: [kFree1.address]
      },
      Network.Mainnet
    );

    const rewardTree = minerRewardTreeFromPubKey(kFree1.pkHex);
    const rewardAddr = minerRewardAddressFromPubKey(kFree1.pkHex, Network.Mainnet);

    const maturedReward: LithosCoinbaseBox = {
      box: {
        boxId: makeHexId(1001),
        transactionId: makeHexId(1002),
        index: 0,
        value: 9_000_000_000n,
        creationHeight: 1_900_000,
        settlementHeight: 1_900_000,
        ergoTree: rewardTree,
        assets: [{ tokenId: EIP27_REEMISSION_TOKEN_ID, amount: 6_000_000_000n }],
        additionalRegisters: {}
      },
      lenderAddress: kFree1.address,
      lenderPubKeyHex: kFree1.pkHex,
      lenderKeyHash: kFree1.keyHash,
      rewardTree,
      rewardAddress: rewardAddr,
      grossNanoErg: 9_000_000_000n,
      reemissionOwedNanoErg: 6_000_000_000n,
      netNanoErg: 3_000_000_000n,
      kind: "reward",
      unlockHeight: 1_900_720,
      blocksUntilUnlock: 0,
      matured: true,
      ownedByWallet: true
    };

    const maturedFees: LithosCoinbaseBox = {
      box: {
        boxId: makeHexId(1003),
        transactionId: makeHexId(1004),
        index: 0,
        value: 25_000_000n,
        creationHeight: 1_900_000,
        settlementHeight: 1_900_000,
        ergoTree: rewardTree,
        assets: [],
        additionalRegisters: {}
      },
      lenderAddress: kFree1.address,
      lenderPubKeyHex: kFree1.pkHex,
      lenderKeyHash: kFree1.keyHash,
      rewardTree,
      rewardAddress: rewardAddr,
      grossNanoErg: 25_000_000n,
      reemissionOwedNanoErg: 0n,
      netNanoErg: 25_000_000n,
      kind: "fees",
      unlockHeight: 1_900_720,
      blocksUntilUnlock: 0,
      matured: true,
      ownedByWallet: true
    };

    // Locked at height 1_900_719 -> MUST refuse
    assert.throws(
      () =>
        buildLithosClaimTx({
          coinbases: [maturedReward],
          walletBook,
          walletUtxos: [],
          currentHeight: 1_900_719
        }),
      LithosRefusalError
    );

    // Matured at height 1_900_720 -> builds valid EIP-27 batched claim
    const claim = buildLithosClaimTx({
      coinbases: [maturedReward, maturedFees],
      walletBook,
      walletUtxos: [],
      currentHeight: 1_900_720
    });
    assert.equal(claim.totalReemissionPaidNanoErg, 6_000_000_000n);
    assert.equal(claim.netReceivedNanoErg, 3_024_000_000n);
    assert.equal(claim.unsignedTx.outputs[0].ergoTree, EIP27_PAY_TO_REEMISSION_TREE);
    assert.equal(claim.unsignedTx.outputs[0].value, "6000000000");
    assert.equal(claim.unsignedTx.outputs[0].assets.length, 0);
    assert.equal(claim.unsignedTx.outputs[1].ergoTree, walletBook.changeTreeHex);
    assert.equal(claim.unsignedTx.outputs[1].value, "3024000000");
    assert.equal(claim.unsignedTx.outputs[2].ergoTree, LITHOS_MINER_FEE_ERGO_TREE);
    assert.equal(claim.signers[0], kFree1.address);
    assert.equal(claim.signers[1], kFree1.address);
  });

  await test("9. Address reuse outside emission system & dual-checkbox executor gates", async () => {
    const snap = assembleLithosSnapshot(baseRawState());

    // Keys outside active set, queue, collateral, and 50-block PoS hold (including used & past-50-blk retired keys) are reusable!
    const evals = evaluateWalletLenderKeys(
      {
        changeAddress: kWalletFunding.address,
        usedAddresses: [kRetiredOld.address, kRetiredRecent.address, kActive.address, kQueued.address],
        unusedAddresses: [kFree1.address]
      },
      snap.excludedKeys
    );
    const byAddr = new Map(evals.map((e) => [e.address, e]));
    assert.equal(byAddr.get(kActive.address)?.available, false, "Active key excluded");
    assert.equal(byAddr.get(kQueued.address)?.available, false, "Queued key excluded");
    assert.equal(byAddr.get(kRetiredRecent.address)?.available, false, "Within 50-blk PoS excluded");
    assert.equal(byAddr.get(kRetiredOld.address)?.available, true, "Past 50-blk PoS key reusable");
    assert.equal(byAddr.get(kFree1.address)?.available, true, "Unused key available");

    // pickFreeWalletKeys defaults to including used addresses free of Lithos (unused still preferred first)
    const pickedDefault = pickFreeWalletKeys(evals, 3);
    assert.equal(pickedDefault[0].address, kFree1.address, "Unused key preferred first");
    assert.ok(
      pickedDefault.some((k) => k.address === kRetiredOld.address),
      "Past-50-blk retired used address included by default"
    );

    const mockWallet = {
      network: Network.Mainnet,
      getAddresses: async () => ({
        changeAddress: kWalletFunding.address,
        usedAddresses: [kWalletFunding.address],
        unusedAddresses: [kFree2.address]
      }),
      getUtxos: async () => [
        {
          boxId: makeHexId(902),
          transactionId: makeHexId(903),
          index: 0,
          value: "10000000000",
          creationHeight: 1_899_000,
          ergoTree: ErgoAddress.fromBase58(kWalletFunding.address).ergoTree,
          assets: [{ tokenId: LITHOS_LIT_TOKEN_ID, amount: "5000000000000" }],
          additionalRegisters: {}
        }
      ],
      getCurrentHeight: async () => snap.height,
      signTx: async () => {
        throw new Error("should not sign");
      },
      submitTx: async () => {
        throw new Error("should not submit");
      }
    };

    // Executor refuses without acknowledgeNoWithdrawal === true
    let threwAck1 = false;
    try {
      await executeLithosJoin(
        {
          acknowledgeNoWithdrawal: false,
          acknowledgeNotLithosClientWallet: true,
          lenderAddress: kFree2.address,
          priorityFeeNanoErg: 0n
        },
        {
          scanFresh: async () => snap,
          getJoinTip: async () => snap,
          getLiveHeight: async () => snap.height,
          wallet: mockWallet
        }
      );
    } catch (err) {
      threwAck1 = err instanceof LithosRefusalError;
    }
    assert.ok(threwAck1, "Executor must refuse without acknowledgeNoWithdrawal");

    // Executor refuses without acknowledgeNotLithosClientWallet === true
    let threwAck2 = false;
    try {
      await executeLithosJoin(
        {
          acknowledgeNoWithdrawal: true,
          acknowledgeNotLithosClientWallet: false,
          lenderAddress: kFree2.address,
          priorityFeeNanoErg: 0n
        },
        {
          scanFresh: async () => snap,
          getJoinTip: async () => snap,
          getLiveHeight: async () => snap.height,
          wallet: mockWallet
        }
      );
    } catch (err) {
      threwAck2 = err instanceof LithosRefusalError;
    }
    assert.ok(threwAck2, "Executor must refuse without acknowledgeNotLithosClientWallet");

    // Executor aborts if height moves before signing
    let threwMove = false;
    try {
      await executeLithosJoin(
        {
          acknowledgeNoWithdrawal: true,
          acknowledgeNotLithosClientWallet: true,
          lenderAddress: kFree2.address,
          priorityFeeNanoErg: 0n
        },
        {
          scanFresh: async () => snap,
          getJoinTip: async () => ({ ...snap, height: snap.height + 1 }),
          getLiveHeight: async () => snap.height,
          wallet: mockWallet
        }
      );
    } catch (err) {
      threwMove = err instanceof LithosConflictError;
    }
    assert.ok(threwMove, "Executor must abort on pre-sign height drift");

    const params = {
      acknowledgeNoWithdrawal: true,
      acknowledgeNotLithosClientWallet: true,
      lenderAddress: kFree2.address,
      priorityFeeNanoErg: 0n
    };
    const deps = { wallet: mockWallet, scanFresh: async () => snap,
      getJoinTip: async () => snap, getLiveHeight: async () => snap.height };
    const preview = await executeLithosJoin(params, {
      ...deps,
      scanFresh: async () => ({ ...snap, joinSafe: false })
    }).catch((err) => err);
    assert.ok(preview instanceof LithosConflictError || preview instanceof LithosRefusalError);
    const retired = await executeLithosJoin({ ...params, lenderAddress: kRetiredRecent.address }, deps)
      .catch((err) => err);
    assert.ok(retired instanceof LithosRefusalError, "Spent recent PoS excludes the lender before signing");
    const moved = await executeLithosJoin(params, {
      ...deps,
      getJoinTip: async () => ({ ...snap, blockId: makeHexId(9999) })
    }).catch((err) => err);
    assert.ok(moved instanceof LithosTipChangedError, "Refuse a reorg at the same height before signing");

    const successor = {
      ...snap,
      tipEmission: { ...snap.tipEmission, box: { ...snap.tipEmission.box, boxId: makeHexId(9900) } }
    };
    assert.throws(() => assertLithosJoinContext(snap, successor, kFree2.keyHash), LithosConflictError);

    let signCount = 0;
    let broadcastCount = 0;
    const signFixture: LithosExecDeps["wallet"]["signTx"] = async (unsigned) => {
      signCount++;
      return {
        id: makeHexId(9998),
        dataInputs: unsigned.dataInputs,
        inputs: unsigned.inputs.map((input) => ({
          boxId: input.boxId,
          spendingProof: { proofBytes: "", extension: input.extension }
        })),
        outputs: []
      };
    };
    const wallet = {
      ...mockWallet,
      signTx: signFixture,
      submitTx: async () => { broadcastCount++; return makeHexId(9998); }
    };
    const changedRaw = baseRawState();
    changedRaw.blockId = makeHexId(9997);
    changedRaw.historicalGateBoxes.push(makePosBox({
      boxId: makeHexId(9996), keyHash: kFree2.keyHash, height: changedRaw.height
    }));
    const changed = assembleLithosSnapshot(changedRaw);
    const reusedAfterSigning = await executeLithosJoin(params, {
      ...deps,
      wallet,
      scanFresh: async () => signCount === 0 ? snap : changed,
      getJoinTip: async () => signCount === 0 ? snap : changed
    }).catch((err) => err);
    assert.ok(reusedAfterSigning instanceof LithosRefusalError, "Recheck spent PoS on a fork seen after wallet signing");
    assert.equal(broadcastCount, 0);

    const advancedRaw = baseRawState();
    advancedRaw.height++;
    advancedRaw.explorerHeight++;
    advancedRaw.blockId = makeHexId(9995);
    const advanced = assembleLithosSnapshot(advancedRaw);
    signCount = 0;
    const stillSafe = await executeLithosJoin(params, {
      ...deps,
      wallet,
      scanFresh: async () => signCount === 0 ? snap : advanced,
      getJoinTip: async () => signCount === 0 ? snap : advanced
    });
    assert.equal(stillSafe.txId, makeHexId(9998));
    assert.equal(broadcastCount, 1, "Broadcast after a safe extension with unchanged Join inputs");

    const occupied = { ...snap, excludedKeys: new Map(snap.excludedKeys) };
    occupied.excludedKeys.set(kFree2.keyHash, {
      keyHash: kFree2.keyHash, reason: "mempool_queue", detail: "The first Join is pending"
    });
    let markPromptStarted!: () => void;
    let releasePrompt!: () => void;
    const promptStarted = new Promise<void>((resolve) => { markPromptStarted = resolve; });
    const promptRelease = new Promise<void>((resolve) => { releasePrompt = resolve; });
    let scans = 0;
    broadcastCount = 0;
    const overlapDeps = {
      ...deps,
      scanFresh: async () => {
        scans++;
        return broadcastCount === 0 ? snap : occupied;
      },
      wallet: {
        ...wallet,
        async signTx(unsigned: Parameters<typeof signFixture>[0]) {
          markPromptStarted();
          await promptRelease;
          return signFixture(unsigned);
        }
      }
    };
    const first = executeLithosJoin(params, overlapDeps);
    await Promise.race([
      promptStarted,
      first.then(() => { throw new Error("Expected a blocked wallet prompt"); })
    ]);
    const second = executeLithosJoin(params, overlapDeps).catch((err) => err);
    try {
      await Promise.resolve();
      assert.equal(scans, 1, "Overlapping Join requests wait for the current wallet prompt and submission");
    } finally {
      releasePrompt();
    }
    await first;
    assert.ok(await second instanceof LithosRefusalError, "The second Join checks fresh state and refuses reuse");
    assert.equal(broadcastCount, 1);
  });

  await test("10. Fee-book, clearance, bid heatmap, path APRs, and daily settlement/tx-fee analytics", () => {
    // Highest-bid vs Clearance path APR & cycle calculators
    const hiEcon = computeHighestBidEconomics({
      bidNano: 50_000_000n,
      permitLit: 6_000_000_000_000n,
      backlogAtJoin: 225n,
      blocksPerDay: 75,
      avgTxFeeNano: 12_000_000n
    });
    assert.ok(hiEcon.cycleDays !== null && Math.abs(hiEcon.cycleDays - (226 / 75 + 1)) < 0.01);
    assert.equal(hiEcon.expectedNetNano, 46_000_000n); // 85m + 12m - 50m - 1m claimFee
    assert.ok(hiEcon.aprPct !== null && hiEcon.aprPct > 100);

    const clEcon = computeClearanceEconomics({
      permitLit: 6_000_000_000_000n,
      backlogAtJoin: 225n,
      blocksPerDay: 75,
      avgTxFeeNano: 12_000_000n
    });
    assert.ok(clEcon.cycleDays !== null && Math.abs(clEcon.cycleDays - (225 / 75 + 11)) < 0.01);
    assert.equal(clEcon.expectedNetNano, 96_000_000n); // 85m + 12m - 1m claimFee
    assert.ok(clEcon.aprPct !== null && clEcon.aprPct > 70 && clEcon.aprPct < 100);
    // Heatmap scale: floor = 0 intensity, high/break-even = hot red
    const hFloor = computeBidHeat(0n, 85_000_000n);
    const hMid = computeBidHeat(40_000_000n, 85_000_000n);
    const hHot = computeBidHeat(90_000_000n, 85_000_000n);
    assert.equal(hFloor.intensity, 0);
    assert.equal(hFloor.tier, "floor");
    assert.ok(hMid.intensity > 0.3 && hMid.intensity < 0.85);
    assert.equal(hHot.tier, "hot");
    assert.equal(hHot.hex, "#dc2626");

    // Median & affordable bid math
    assert.equal(medianBigInt([]), null);
    assert.equal(medianBigInt([10n, 30n, 20n]), 20n);
    assert.equal(medianBigInt([10n, 20n, 30n, 40n]), 25n);
    assert.equal(affordableBidNano(12_000_000n), 97_000_000n);

    // Fee book + clearance summary on synthetic active + queue sets
    const snap = assembleLithosSnapshot(baseRawState());
    const book = computeFeeBookSummary({
      confirmedCollateral: snap.confirmedCollateral,
      confirmedQueue: snap.confirmedQueue,
      pendingQueue: snap.pendingQueue,
      mempoolSpentQueueBoxIds: snap.mempoolSpentQueueBoxIds,
      headPosition: snap.tipEmission.head,
      avgSettledPriorityNano: 10_000_000n
    });
    assert.equal(book.liveByBid.length, 1);
    assert.equal(book.queueFifo.length, 1);
    assert.equal(book.bidToBeFirst, 1_000_000n);
    assert.equal(book.basisNano, -10_000_000n);
    assert.equal(book.bands[0].count, 1);

    const clearance = computeClearanceSummary(snap.confirmedCollateral, 1_908_000);
    assert.equal(clearance.pastDefaultCount, 1);
    assert.equal(clearance.pastMaxCount, 0);
    assert.ok(clearance.nextSwept !== null);

    // Daily settlement + block tx-fee report (must NOT zero-fill unsampled days)
    const day1 = Date.UTC(2026, 4, 1, 12, 0, 0);
    const day3 = Date.UTC(2026, 4, 3, 12, 0, 0);
    const records = [
      {
        blockId: makeHexId(701),
        txId: makeHexId(711),
        height: 1_920_000,
        timestampMs: day1,
        priorityFeeNano: 40_000_000n,
        ageAtSpendBlocks: 500,
        lenderKeyHash: kActive.keyHash,
        selectedByClearance: false,
        txFeeNano: 10_000_000n
      },
      {
        blockId: makeHexId(702),
        txId: makeHexId(712),
        height: 1_920_010,
        timestampMs: day1 + 60_000,
        priorityFeeNano: 60_000_000n,
        ageAtSpendBlocks: 7_500,
        lenderKeyHash: kQueued.keyHash,
        selectedByClearance: true,
        txFeeNano: 20_000_000n
      },
      {
        blockId: makeHexId(703),
        txId: makeHexId(713),
        height: 1_921_440,
        timestampMs: day3,
        priorityFeeNano: 50_000_000n,
        ageAtSpendBlocks: 300,
        lenderKeyHash: kFree1.keyHash,
        selectedByClearance: false,
        txFeeNano: 30_000_000n
      }
    ];
    const report = buildFeeHistoryReport({
      windowDays: 7,
      tipHeight: 1_921_500,
      tipTimestampMs: day3 + 120_000,
      records,
      txFeesLoading: false,
      txFeesComplete: true
    });
    assert.equal(report.buckets.length, 2, "Empty day 2 must not be zero-filled");
    assert.equal(report.avgSettledPriorityNano, 50_000_000n);
    assert.equal(report.avgTxFeeNano, 20_000_000n);
    assert.equal(report.recentWeekAvgTxFeeNano, 20_000_000n);
    assert.equal(report.medianDailyTxFeeNano, 22_500_000n);
    assert.equal(report.busiestDayKey, "2026-05-03");
    assert.equal(report.avgNetPerBlockNano, 55_000_000n); // 85m + 20m - 50m
    assert.equal(report.bidSelectionCount, 2);
    assert.equal(report.clearanceSelectionCount, 1);
    assert.equal(report.recentSettledBids.medianBidNano, null);
    assert.equal(report.recentSettledBids.medianAprPct, null);

    const sampled = selectStratifiedBlockSamples(records, 1, 10);
    assert.equal(sampled.length, 2, "Stratified sampler picks 1 per active UTC day");
  });

  await test("11. Recent settled bid medians use the original queue entry and the full cycle", async () => {
    const explorer = new LithosExplorerClient();
    const tipHeight = 1_925_000;
    const tipTimestampMs = Date.UTC(2026, 4, 30, 12);
    const gate: LithosExplorerBoxWithBlock[] = [];
    const collateral: LithosExplorerBoxWithBlock[] = [];
    const blockFees = new Map<string, { height: number; feeNano: bigint }>();

    // The floor position gained dust at activation. It still paid zero to bid.
    const positions = [
      { fee: 3_000_000n, age: 500, wait: 720, ago: 10, permitLit: 1n, blockFee: 8_000_000n },
      { fee: 85_000_000n, age: 7_500, wait: 8_000, ago: 11, permitLit: 0n, blockFee: 0n },
      { fee: 0n, age: 100, wait: 110, ago: 12, permitLit: 1n, blockFee: 1_000_000n },
      { fee: 84_000_000n, age: 100, wait: 120, ago: 5_040, permitLit: 1n, blockFee: 1_000_000n },
      { fee: 2_000_000n, age: 100, wait: 120, ago: 13, permitLit: 1n, blockFee: null }
    ];
    positions.forEach(({ fee, age, wait, ago, permitLit, blockFee }, i) => {
      const height = tipHeight - ago;
      const blockId = makeHexId(810 + i);
      const activationTxId = makeHexId(820 + i);
      const blockTxId = makeHexId(830 + i);
      const queue = makeQueueBox({
        boxId: makeHexId(840 + i), pkHex: kActive.pkHex, position: BigInt(i), priorityFee: fee, permitLit
      });
      const active = makeCollateralBox({ boxId: makeHexId(850 + i), pkHex: kActive.pkHex, height: height - age });
      const pos = makePosBox({ boxId: makeHexId(860 + i), keyHash: kActive.keyHash, height });
      gate.push(
        { blockId: "", box: { ...queue, spentTransactionId: activationTxId, settlementHeight: height - wait } },
        { blockId, box: { ...pos, transactionId: blockTxId } }
      );
      collateral.push({
        blockId: "",
        box: { ...active, transactionId: activationTxId, spentTransactionId: blockTxId, value: queue.value + 1_000_000n }
      });
      if (blockFee !== null) blockFees.set(blockId, { height, feeNano: blockFee });
    });

    explorer.fetchTipBlockSummary = async () => ({ height: tipHeight, timestampMs: tipTimestampMs, blockId: makeHexId(800) });
    explorer.fetchRecentAddressBoxesWithBlock = async (address) => address === LITHOS_GATE_ADDRESS ? gate : collateral;
    explorer.fetchBlockFeeInfo = async (blockId) => {
      const info = blockFees.get(blockId);
      return info ? { ...info, blockId, timestampMs: tipTimestampMs - (tipHeight - info.height) * 120_000 } : null;
    };

    const bidAprs: (number | null)[] = [];
    const report = await loadLithosFeeHistory({
      explorer,
      windowDays: 14,
      blockFeeCache: new Map(),
      onUpdate({ recentSettledBids }) {
        assert.equal(recentSettledBids.medianBidNano, 3_000_000n);
        bidAprs.push(recentSettledBids.medianAprPct);
      }
    });
    assert.equal(bidAprs[0], null, "The bid preset is available before block fees");
    assert.equal(report.recentLithosBlocks, 4, "The block rate still uses the seven-day window on a 14-day report");
    assert.equal(report.recentRetirementProofs.length, 4);
    assert.equal(report.recentSettledBids.bidCount, 3, "Include only positive bids inside the last 5,040 blocks");
    assert.equal(report.recentSettledBids.aprSampleCount, 2, "An unavailable fee is different from zero fees");
    const bidApr = (0.089 / 2.919) * (365 / 2) * 100;
    const clearedBidApr = (-0.002 / 3.001) * ((365 * 720) / 8_720) * 100;
    const medianApr = report.recentSettledBids.medianAprPct;
    assert.ok(medianApr !== null && Math.abs(medianApr - (bidApr + clearedBidApr) / 2) < 1e-9);
  });

  await test("Bid simulator respects FIFO activation, eligible ties, clearance, and economic limits", () => {
    const height = 1_920_000;
    const book: LithosBidBook = {
      height,
      blocksPerDay: 720,
      joinsPerDay: 0,
      futureBidTicks: [],
      queue: [],
      active: [],
      retirements: []
    };
    const floor = recommendLithosBid(book, 0n, true, { seed: 5 });
    assert.equal(floor?.bidNano, 0n, "Paying cannot improve the cycle with a free slot and no competition");
    assert.equal(floor?.medianSettleBlocks, 2, "A new collateral position must activate before selection");
    assert.equal(estimateLithosBid(book, 0n, 0n, true, { seed: 5 })?.expectedAprPct, floor?.expectedAprPct);
    const bid = estimateLithosBid(book, 85_100_000n, 0n, true, { seed: 5 });
    assert.equal(bid?.bidNano, 85_100_000n, "Quote the exact fee even when ranking uses whole ticks");
    assert.equal(bid?.medianCycleDays, 722 / 720, "Cycle includes the coinbase lock");
    assert.ok(bid?.expectedAprPct != null && bid.expectedAprPct < 0, "Allow negative APR on a manual bid");

    const clearance = simulateLithosBids({
      ...book,
      active: [
        { key: "overdue-1", bidTick: 0, height: height - 7_201 },
        { key: "overdue-2", bidTick: 0, height: height - 7_200 }
      ]
    }, [0, 85], { seed: 5 });
    assert.equal(clearance[0].medianSettleBlocks, 3);
    assert.equal(clearance[1].medianSettleBlocks, 3, "A high bid cannot jump ahead of overdue boxes");

    const crowded = {
      ...book,
      active: Array.from({ length: 100 }, (_, i) => ({ key: `live-${i}`, bidTick: 50, height })),
      queue: [{ key: "queued-ahead", bidTick: 50 }]
    };
    const bids = simulateLithosBids(crowded, [50, 51], { seed: 13, activationDelay: 2 });
    assert.equal(bids[1].medianSettleBlocks, 5, "A higher bid still waits for the older queued position");
    assert.ok((bids[0].medianSettleBlocks ?? Infinity) > 5, "Matching a crowded bid step leaves a lottery");
    assert.equal(recommendLithosBid({ ...crowded, blocksPerDay: 8 }, 0n, true, { seed: 13 })?.bidNano, 51_000_000n);

    const unaffordable = { ...crowded, active: crowded.active.map((box) => ({ ...box, bidTick: 100 })),
      queue: [{ key: "queued-ahead", bidTick: 100 }] };
    assert.equal(recommendLithosBid(unaffordable, 0n, true, { seed: 13 })?.bidNano, 0n);
    assert.equal(recommendLithosBid({ ...book, blocksPerDay: 0 }, 0n, false), null);
    const beyondHorizon = estimateLithosBid({ ...book, blocksPerDay: 0.000_001 }, 0n, 0n, false, { seed: 5 });
    assert.equal(beyondHorizon?.medianCycleDays, null);
    assert.equal(beyondHorizon?.expectedAprPct, null);
  });

  const nodeProc = (
    globalThis as unknown as {
      process?: { env?: Record<string, string | undefined>; exit?: (code: number) => void };
    }
  ).process;

  if (nodeProc?.env?.LIVE_SCAN === "1") {
    await test("12. Live Mainnet Hergmes + Explorer scan & 7d settlement/tx-fee history", async () => {
      const stream = new LithosHergmesStream();
      const explorer = new LithosExplorerClient(DEFAULT_LITHOS_EXPLORER_URL);
      try {
        stream.attach(null, "https://ergo-relay.nautiluswallet.com");
        const liveState = await stream.waitUntilLive(15_000);
        const snap = await scanLithosViaHergmesAndExplorer(liveState, explorer, {
          rateWindowBlocks: 5_040,
          strictJoinSafety: false
        });
        console.log("    Live Mainnet Snapshot:", {
          height: snap.height,
          explorerHeight: snap.explorerHeight,
          pinsValid: snap.pinsValid,
          completenessOk: snap.completenessOk,
          joinSafe: snap.joinSafe,
          joinBlockReason: snap.joinBlockReason,
          activeSet: snap.confirmedEmission.activeKeyHashes.length,
          confirmedHead: snap.confirmedEmission.head.toString(),
          confirmedTail: snap.confirmedEmission.tail.toString(),
          tipHead: snap.tipEmission.head.toString(),
          tipTail: snap.tipEmission.tail.toString(),
          mempoolSteps: snap.mempoolSteps.length,
          nextPermitLit: (Number(snap.nextPermitLit) / 1e9).toFixed(2),
          excludedKeysCount: snap.excludedKeys.size,
          recentBlocksCount: snap.recentBlocksCount,
          measuredBlocksPerDay: snap.measuredBlocksPerDay?.toFixed(2) ?? null
        });
        assert.equal(snap.pinsValid, true, `Live pins invalid: ${snap.pinError}`);
        assert.equal(
          snap.completenessOk,
          true,
          `Live completeness failed: ${snap.completenessError}`
        );

        const history = await loadLithosFeeHistory({
          explorer,
          windowDays: 7,
          blockFeeCache: new Map()
        });
        console.log("    Live 7d Fee History:", {
          settledBlocks: history.totalLithosBlocks,
          days: history.buckets.length,
          avgSettledErg:
            history.avgSettledPriorityNano != null
              ? (Number(history.avgSettledPriorityNano) / 1e9).toFixed(4)
              : null,
          txFeeSampled: history.txFeeSampledBlocks,
          avgTxFeeErg:
            history.avgTxFeeNano != null
              ? (Number(history.avgTxFeeNano) / 1e9).toFixed(4)
              : null,
          medianDailyTxFeeErg:
            history.medianDailyTxFeeNano != null
              ? (Number(history.medianDailyTxFeeNano) / 1e9).toFixed(4)
              : null,
          avgNetErg:
            history.avgNetPerBlockNano != null
              ? (Number(history.avgNetPerBlockNano) / 1e9).toFixed(4)
              : null,
          byBid: history.bidSelectionCount,
          byClearance: history.clearanceSelectionCount
        });
        assert.ok(history.totalLithosBlocks > 0, "Expected live settled Lithos blocks in 7d");
        assert.ok(history.txFeeSampledBlocks > 0, "Expected sampled block tx fees in 7d");
      } finally {
        stream.stop();
      }
    });
  }

  console.log(`\nAll ${passed} Lithos verification checks passed!`);
}

run().catch((err) => {
  console.error("LITHOS VERIFY FAILED:", err);
  const nodeProc = (globalThis as unknown as { process?: { exit?: (code: number) => void } })
    .process;
  nodeProc?.exit?.(1);
});
