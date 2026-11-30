/**
 * Pure Lithos Collateral Market fee-book, clearance, bid-heatmap, and historical
 * settlement / transaction-fee analytics.
 *
 * Zero Vue, Pinia, or DOM imports — independently testable with `tsx` / Node.
 * All ERG math stays in `bigint` nanoERG until final chart projection.
 */
import { type LithosBidFlow, lithosFinderBidTick } from "./bidSimulation";
import type {
  LithosBlockFeeInfo,
  LithosExplorerBoxWithBlock,
  LithosExplorerClient
} from "./client";
import { LithosScanError } from "./client";
import {
  decodeCollateralBox,
  decodeProofOfSpendBox,
  decodeQueueBox,
  isCollateralBox,
  isProofOfSpendBox,
  isQueueBox,
  LithosCollateralBox,
  LithosProofOfSpendBox,
  LithosQueueBox
} from "./codec";
import {
  LITHOS_AGE_PRIORITY_THRESHOLD,
  LITHOS_ASSUMED_NET_BLOCK_REWARD,
  LITHOS_BLOCKS_PER_DAY,
  LITHOS_CLAIM_TX_FEE,
  LITHOS_COINBASE_LOCK_BLOCKS,
  LITHOS_COLLATERAL_ADDRESS,
  LITHOS_GATE_ADDRESS,
  LITHOS_JOIN_TX_FEE,
  LITHOS_PERMIT_RETURN_ERG,
  LITHOS_PRINCIPAL_FLOOR,
  LITHOS_PRIORITY_FEE_BREAKEVEN,
  LITHOS_PRIORITY_FEE_SOFT_MIN,
  LITHOS_RETIRING_HOLD_BLOCKS
} from "./contracts";

export const LITHOS_CLEARANCE_DEFAULT_BLOCKS = LITHOS_AGE_PRIORITY_THRESHOLD; // 7,200 (~10 days)
export const LITHOS_CLEARANCE_MAX_BLOCKS = LITHOS_AGE_PRIORITY_THRESHOLD * 2; // 14,400 (~20 days)
export const LITHOS_FIXED_REWARD_NANO = LITHOS_ASSUMED_NET_BLOCK_REWARD; // 3.000 ERG
export const LITHOS_FIXED_MARGIN_NANO = LITHOS_ASSUMED_NET_BLOCK_REWARD - LITHOS_PRINCIPAL_FLOOR; // 0.085 ERG
export const LITHOS_BREAKEVEN_NANO = LITHOS_PRIORITY_FEE_BREAKEVEN; // 0.085 ERG
export const LITHOS_BID_STEP_NANO = LITHOS_PRIORITY_FEE_SOFT_MIN; // 0.001 ERG
export const LITHOS_SETTLED_BID_WINDOW_DAYS = 7;

const DAY_MS = 86_400_000;
const BLOCK_MS = 120_000;

// ─── Bid Distribution Bands (mirrors Lithos FeeBookPanel) ────────────────────

export interface LithosBidBandDefinition {
  readonly id: string;
  readonly label: string;
  readonly min: bigint;
  readonly max: bigint;
  readonly overBreakEven?: boolean;
}

export const LITHOS_BID_BANDS: readonly LithosBidBandDefinition[] = [
  { id: "floor", label: "Floor — no bid", min: 0n, max: 0n },
  { id: "sub1m", label: "up to 0.001 ERG", min: 1n, max: 1_000_000n },
  { id: "1m_5m", label: "0.001 – 0.005 ERG", min: 1_000_001n, max: 5_000_000n },
  { id: "5m_10m", label: "0.005 – 0.01 ERG", min: 5_000_001n, max: 10_000_000n },
  { id: "10m_25m", label: "0.01 – 0.025 ERG", min: 10_000_001n, max: 25_000_000n },
  { id: "25m_50m", label: "0.025 – 0.05 ERG", min: 25_000_001n, max: 50_000_000n },
  { id: "50m_85m", label: "0.05 – 0.085 ERG", min: 50_000_001n, max: 85_000_000n },
  {
    id: "over85m",
    label: "above 0.085 ERG",
    min: 85_000_001n,
    max: 1_000_000_000_000_000n,
    overBreakEven: true
  }
];

export interface LithosBidBandCount {
  readonly id: string;
  readonly label: string;
  readonly count: number;
  readonly pct: number;
  readonly overBreakEven: boolean;
}

// ─── Bid Heatmap Color Scale (Cool Floor → Amber → Vivid Red High Bid) ───────

export type LithosBidHeatTier = "floor" | "low" | "mid" | "high" | "hot";

export interface LithosBidHeatStyle {
  /** Normalized intensity in `[0, 1]`; `0` strictly means `priorityFee === 0n`. */
  readonly intensity: number;
  readonly tier: LithosBidHeatTier;
  /** RGB triplet `"r, g, b"` suitable for `rgba(var, alpha)` composition. */
  readonly rgb: string;
  /** Solid hex color for legend swatches, chart dots, and accents. */
  readonly hex: string;
}

interface Rgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

const HEAT_STOPS: readonly { readonly t: number; readonly c: Rgb }[] = [
  { t: 0.0, c: { r: 56, g: 189, b: 248 } }, // Cool sky-blue (minimal non-zero bid)
  { t: 0.28, c: { r: 234, g: 179, b: 8 } }, // Warm gold
  { t: 0.58, c: { r: 249, g: 115, b: 22 } }, // Vivid orange
  { t: 0.84, c: { r: 239, g: 68, b: 68 } }, // Strong red
  { t: 1.0, c: { r: 220, g: 38, b: 38 } } // Intense crimson (highest / break-even+)
];

function lerpChannel(a: number, b: number, t: number): number {
  return Math.round(a + (b - a) * t);
}

function rgbToHex(c: Rgb): string {
  const h = (n: number) => n.toString(16).padStart(2, "0");
  return `#${h(c.r)}${h(c.g)}${h(c.b)}`;
}

/**
 * Maps a box's priority fee onto a perceptual heatmap where floor (`0`) stays cool
 * neutral slate and high bids ramp smoothly through amber and orange into vivid red.
 * Any bid at or above break-even (`0.085 ERG`) or `scaleMaxNano` reaches crimson red.
 */
export function computeBidHeat(
  priorityFeeNano: bigint,
  scaleMaxNano: bigint
): LithosBidHeatStyle {
  if (priorityFeeNano <= 0n) {
    return {
      intensity: 0,
      tier: "floor",
      rgb: "148, 163, 184",
      hex: "#94a3b8"
    };
  }

  const ceiling = scaleMaxNano > 0n ? scaleMaxNano : LITHOS_BREAKEVEN_NANO;
  const effectiveCeiling = ceiling < LITHOS_BID_STEP_NANO ? LITHOS_BID_STEP_NANO : ceiling;

  let rawRatio: number;
  if (priorityFeeNano >= LITHOS_BREAKEVEN_NANO && priorityFeeNano >= effectiveCeiling) {
    rawRatio = 1;
  } else {
    rawRatio = Math.min(1, Number(priorityFeeNano) / Number(effectiveCeiling));
  }

  // Slight power curve keeps small non-zero bids visually distinct from floor while
  // letting top bids push solidly into the red band.
  const t = Math.max(0.04, Math.min(1, Math.pow(rawRatio, 0.72)));

  let lo = HEAT_STOPS[0];
  let hi = HEAT_STOPS[HEAT_STOPS.length - 1];
  for (let i = 0; i < HEAT_STOPS.length - 1; i++) {
    if (t >= HEAT_STOPS[i].t && t <= HEAT_STOPS[i + 1].t) {
      lo = HEAT_STOPS[i];
      hi = HEAT_STOPS[i + 1];
      break;
    }
  }
  const span = Math.max(1e-6, hi.t - lo.t);
  const localT = (t - lo.t) / span;
  const c: Rgb = {
    r: lerpChannel(lo.c.r, hi.c.r, localT),
    g: lerpChannel(lo.c.g, hi.c.g, localT),
    b: lerpChannel(lo.c.b, hi.c.b, localT)
  };

  let tier: LithosBidHeatTier = "low";
  if (t >= 0.82 || priorityFeeNano >= LITHOS_BREAKEVEN_NANO) tier = "hot";
  else if (t >= 0.56) tier = "high";
  else if (t >= 0.28) tier = "mid";

  return {
    intensity: t,
    tier,
    rgb: `${c.r}, ${c.g}, ${c.b}`,
    hex: rgbToHex(c)
  };
}

// ─── Pure BigInt Math Helpers (mirrors Lithos feeMarket.js) ──────────────────

export function medianBigInt(values: readonly bigint[]): bigint | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2n;
}

export function percentileBigInt(sortedAsc: readonly bigint[], p: number): bigint | null {
  if (sortedAsc.length === 0) return null;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.floor(sortedAsc.length * p)));
  return sortedAsc[idx];
}

/**
 * Total priority fee a lender can pay and still break even on ERG:
 * `0.085 ERG` fixed coinbase margin + `txFeeNano` block transaction fees.
 */
export function affordableBidNano(txFeeNano: bigint): bigint {
  return LITHOS_FIXED_MARGIN_NANO + (txFeeNano > 0n ? txFeeNano : 0n);
}

/**
 * Box age in blocks relative to the next candidate block (`height + 1`), using
 * `settlementHeight` when known (falling back to `creationHeight`).
 */
export function collateralAgeBlocks(box: LithosCollateralBox, chainHeight: number): number {
  const refHeight =
    box.box.settlementHeight > 0 ? box.box.settlementHeight : box.box.creationHeight;
  if (chainHeight <= 0 || refHeight <= 0) return 0;
  return Math.max(0, chainHeight + 1 - refHeight);
}

// ─── Path-Specific APR & Cycle Calculators (Highest Bid vs Clearance) ────────

export interface LithosPathAprEstimate {
  readonly bidNano: bigint;
  readonly totalErgPaidNano: bigint;
  readonly expectedNetNano: bigint;
  readonly perCycleReturnPct: number;
  readonly waitDays: number | null;
  readonly cycleDays: number | null;
  readonly aprPct: number | null;
  readonly includesTxFees: boolean;
}

/**
 * Forward-looking APR & cycle for a position bidding at the top of the queue (`bidToBeFirst`).
 * Wait = FIFO queue drain (`backlog / L`) + ~1 Lithos block once activated at the highest bid;
 * cycle adds the 720-block (~1 day) coinbase lock.
 */
export function computeHighestBidEconomics(params: {
  readonly bidNano: bigint;
  readonly permitLit: bigint;
  readonly backlogAtJoin: bigint;
  readonly blocksPerDay: number | null;
  readonly avgTxFeeNano?: bigint | null;
}): LithosPathAprEstimate {
  const txFees = params.avgTxFeeNano ?? 0n;
  const permitDust = params.permitLit > 0n ? LITHOS_PERMIT_RETURN_ERG : 0n;
  const totalErgPaidNano = LITHOS_PRINCIPAL_FLOOR + params.bidNano + LITHOS_JOIN_TX_FEE;
  const expectedNetNano =
    LITHOS_ASSUMED_NET_BLOCK_REWARD + txFees + permitDust - totalErgPaidNano - LITHOS_CLAIM_TX_FEE;
  const paidNum = Number(totalErgPaidNano);
  const netNum = Number(expectedNetNano);
  const perCycleReturnPct = paidNum > 0 ? (netNum / paidNum) * 100 : 0;

  let waitDays: number | null = null;
  let cycleDays: number | null = null;
  let aprPct: number | null = null;

  if (params.blocksPerDay != null && params.blocksPerDay > 0) {
    waitDays = (Number(params.backlogAtJoin) + 1) / params.blocksPerDay;
    cycleDays = waitDays + 1; // +720-block (~1 day) coinbase lock
    if (cycleDays > 0 && paidNum > 0) {
      aprPct = (netNum / paidNum) * (365 / cycleDays) * 100;
    }
  }

  return {
    bidNano: params.bidNano,
    totalErgPaidNano,
    expectedNetNano,
    perCycleReturnPct,
    waitDays,
    cycleDays,
    aprPct,
    includesTxFees: params.avgTxFeeNano != null
  };
}

/**
 * Forward-looking APR & cycle for a floor (`0 ERG`) box cleared through the 7,200-block
 * (~10-day) default clearance rule. Wait = FIFO queue drain (`backlog / L`) + 10 days active
 * clearance age; cycle adds the 720-block (~1 day) coinbase lock.
 */
export function computeClearanceEconomics(params: {
  readonly permitLit: bigint;
  readonly backlogAtJoin: bigint;
  readonly blocksPerDay: number | null;
  readonly avgTxFeeNano?: bigint | null;
}): LithosPathAprEstimate {
  const txFees = params.avgTxFeeNano ?? 0n;
  const permitDust = params.permitLit > 0n ? LITHOS_PERMIT_RETURN_ERG : 0n;
  const totalErgPaidNano = LITHOS_PRINCIPAL_FLOOR + LITHOS_JOIN_TX_FEE;
  const expectedNetNano =
    LITHOS_ASSUMED_NET_BLOCK_REWARD + txFees + permitDust - totalErgPaidNano - LITHOS_CLAIM_TX_FEE;
  const paidNum = Number(totalErgPaidNano);
  const netNum = Number(expectedNetNano);
  const perCycleReturnPct = paidNum > 0 ? (netNum / paidNum) * 100 : 0;

  let waitDays: number | null = null;
  let cycleDays: number | null = null;
  let aprPct: number | null = null;

  if (params.blocksPerDay != null && params.blocksPerDay > 0) {
    const queueWaitDays = Number(params.backlogAtJoin) / params.blocksPerDay;
    const clearanceAgeDays = LITHOS_CLEARANCE_DEFAULT_BLOCKS / LITHOS_BLOCKS_PER_DAY; // 10 days
    waitDays = queueWaitDays + clearanceAgeDays;
    cycleDays = waitDays + 1; // +720-block (~1 day) coinbase lock
    if (cycleDays > 0 && paidNum > 0) {
      aprPct = (netNum / paidNum) * (365 / cycleDays) * 100;
    }
  }

  return {
    bidNano: 0n,
    totalErgPaidNano,
    expectedNetNano,
    perCycleReturnPct,
    waitDays,
    cycleDays,
    aprPct,
    includesTxFees: params.avgTxFeeNano != null
  };
}

// ─── Fee Book & Clearance Aggregators ────────────────────────────────────────

export interface LithosFeeBookQueueEntry {
  readonly box: LithosQueueBox;
  readonly pending: boolean;
  readonly mempoolSpent: boolean;
  readonly ahead: number;
}

export interface LithosFeeBookSummary {
  readonly liveByBid: readonly LithosCollateralBox[];
  readonly queueFifo: readonly LithosFeeBookQueueEntry[];
  readonly liveMaxBid: bigint;
  readonly queueMaxBid: bigint;
  readonly bookMaxBid: bigint;
  readonly bestLiveBid: bigint;
  readonly biddingLiveCount: number;
  readonly bestQueuedBid: bigint;
  readonly bestQueuedCount: number;
  readonly bidToBeFirst: bigint;
  readonly medianLiveBid: bigint;
  readonly p90LiveBid: bigint;
  readonly basisNano: bigint | null;
  readonly bands: readonly LithosBidBandCount[];
}

export function computeFeeBookSummary(params: {
  readonly confirmedCollateral: readonly LithosCollateralBox[];
  readonly confirmedQueue: readonly LithosQueueBox[];
  readonly pendingQueue: readonly LithosQueueBox[];
  readonly mempoolSpentQueueBoxIds: ReadonlySet<string>;
  readonly headPosition: bigint;
  readonly avgSettledPriorityNano?: bigint | null;
}): LithosFeeBookSummary {
  const {
    confirmedCollateral,
    confirmedQueue,
    pendingQueue,
    mempoolSpentQueueBoxIds,
    headPosition,
    avgSettledPriorityNano
  } = params;

  const liveByBid = [...confirmedCollateral].sort((a, b) => {
    if (a.priorityFee !== b.priorityFee) return a.priorityFee > b.priorityFee ? -1 : 1;
    const hA = a.box.settlementHeight || a.box.creationHeight;
    const hB = b.box.settlementHeight || b.box.creationHeight;
    if (hA !== hB) return hA - hB;
    return a.box.boxId.localeCompare(b.box.boxId);
  });

  const queueFifo: LithosFeeBookQueueEntry[] = [
    ...confirmedQueue.map((box) => ({
      box,
      pending: false,
      mempoolSpent: mempoolSpentQueueBoxIds.has(box.box.boxId),
      ahead: box.position >= headPosition ? Number(box.position - headPosition) : 0
    })),
    ...pendingQueue.map((box) => ({
      box,
      pending: true,
      mempoolSpent: false,
      ahead: box.position >= headPosition ? Number(box.position - headPosition) : 0
    }))
  ].sort((a, b) =>
    a.box.position < b.box.position ? -1 : a.box.position > b.box.position ? 1 : 0
  );

  const liveBidsAsc = liveByBid
    .map((b) => b.priorityFee)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const liveMaxBid = liveByBid.length > 0 ? liveByBid[0].priorityFee : 0n;
  const biddingLiveCount = liveByBid.filter((b) => b.priorityFee > 0n).length;

  let queueMaxBid = 0n;
  for (const entry of queueFifo) {
    if (entry.box.priorityFee > queueMaxBid) queueMaxBid = entry.box.priorityFee;
  }
  const bestQueuedCount =
    queueMaxBid > 0n ? queueFifo.filter((e) => e.box.priorityFee === queueMaxBid).length : 0;

  const bookMaxBid = liveMaxBid >= queueMaxBid ? liveMaxBid : queueMaxBid;
  const bidToBeFirst =
    queueMaxBid > 0n ? queueMaxBid + LITHOS_BID_STEP_NANO : LITHOS_BID_STEP_NANO;

  const medianLiveBid = medianBigInt(liveBidsAsc) ?? 0n;
  const p90LiveBid = percentileBigInt(liveBidsAsc, 0.9) ?? 0n;

  const basisNano =
    avgSettledPriorityNano != null ? liveMaxBid - avgSettledPriorityNano : null;

  const totalLive = liveByBid.length;
  const bands: LithosBidBandCount[] = LITHOS_BID_BANDS.map((band) => {
    const count = liveByBid.filter(
      (b) => b.priorityFee >= band.min && b.priorityFee <= band.max
    ).length;
    return {
      id: band.id,
      label: band.label,
      count,
      pct: totalLive > 0 ? (count / totalLive) * 100 : 0,
      overBreakEven: Boolean(band.overBreakEven)
    };
  });

  return {
    liveByBid,
    queueFifo,
    liveMaxBid,
    queueMaxBid,
    bookMaxBid,
    bestLiveBid: liveMaxBid,
    biddingLiveCount,
    bestQueuedBid: queueMaxBid,
    bestQueuedCount,
    bidToBeFirst,
    medianLiveBid,
    p90LiveBid,
    basisNano,
    bands
  };
}

export interface LithosClearancePoint {
  readonly box: LithosCollateralBox;
  readonly ageBlocks: number;
  readonly priorityFee: bigint;
  readonly standing: "priority" | "default" | "max";
}

export interface LithosClearanceSummary {
  readonly points: readonly LithosClearancePoint[];
  readonly oldest: LithosClearancePoint | null;
  readonly pastDefaultCount: number;
  readonly pastMaxCount: number;
  readonly nextSwept: LithosClearancePoint | null;
  readonly maxAgeBlocks: number;
  readonly maxBidNano: bigint;
}

export function computeClearanceSummary(
  confirmedCollateral: readonly LithosCollateralBox[],
  chainHeight: number
): LithosClearanceSummary {
  const points: LithosClearancePoint[] = confirmedCollateral
    .map((box) => {
      const ageBlocks = collateralAgeBlocks(box, chainHeight);
      const standing: LithosClearancePoint["standing"] =
        ageBlocks >= LITHOS_CLEARANCE_MAX_BLOCKS
          ? "max"
          : ageBlocks >= LITHOS_CLEARANCE_DEFAULT_BLOCKS
            ? "default"
            : "priority";
      return {
        box,
        ageBlocks,
        priorityFee: box.priorityFee,
        standing
      };
    })
    .sort((a, b) => {
      if (b.ageBlocks !== a.ageBlocks) return b.ageBlocks - a.ageBlocks;
      if (a.priorityFee !== b.priorityFee) return a.priorityFee > b.priorityFee ? -1 : 1;
      return a.box.box.boxId.localeCompare(b.box.box.boxId);
    });

  const oldest = points[0] ?? null;
  const pastDefaultCount = points.filter((p) => p.ageBlocks >= LITHOS_CLEARANCE_DEFAULT_BLOCKS).length;
  const pastMaxCount = points.filter((p) => p.ageBlocks >= LITHOS_CLEARANCE_MAX_BLOCKS).length;
  const nextSwept = oldest && oldest.ageBlocks >= LITHOS_CLEARANCE_DEFAULT_BLOCKS ? oldest : null;

  let maxBidNano = 0n;
  for (const p of points) {
    if (p.priorityFee > maxBidNano) maxBidNano = p.priorityFee;
  }

  return {
    points,
    oldest,
    pastDefaultCount,
    pastMaxCount,
    nextSwept,
    maxAgeBlocks: oldest?.ageBlocks ?? 0,
    maxBidNano
  };
}

// ─── Historical Settled Bids & Daily Block Transaction Fees ──────────────────

interface LithosSettledQueueEntry {
  readonly joinHeight: number;
  readonly priorityFeeNano: bigint;
  readonly permitLit: bigint;
}

export interface LithosSettledBlockRecord {
  readonly blockId: string;
  readonly txId: string;
  readonly height: number;
  readonly timestampMs: number;
  readonly priorityFeeNano: bigint;
  readonly ageAtSpendBlocks: number;
  readonly lenderKeyHash: string;
  readonly selectedByClearance: boolean;
  readonly txFeeNano: bigint | null;
  readonly queuedPosition?: LithosSettledQueueEntry;
}

export interface LithosSettledBidStats {
  readonly medianBidNano: bigint | null;
  readonly bidCount: number;
  readonly medianAprPct: number | null;
  readonly aprSampleCount: number;
}

export interface LithosDailyFeeBucket {
  readonly dayKey: string; // YYYY-MM-DD (UTC)
  readonly startMs: number;
  readonly lithosBlocks: number;
  readonly settledPrioritySumNano: bigint;
  readonly avgSettledPriorityNano: bigint;
  readonly txFeeSampleCount: number;
  readonly txFeeSumNano: bigint;
  readonly avgTxFeeNano: bigint | null;
  readonly clearanceCount: number;
  readonly bidCount: number;
}

export interface LithosFeeHistoryReport {
  readonly windowDays: 7 | 14 | 30;
  readonly fetchedAt: number;
  readonly tipHeight: number;
  readonly tipTimestampMs: number;
  readonly totalLithosBlocks: number;
  readonly recentLithosBlocks: number;
  readonly recentRetirementProofs: readonly LithosProofOfSpendBox[];
  readonly bidFlow: LithosBidFlow;
  readonly matchedPriorityBlocks: number;
  readonly totalSettledPriorityNano: bigint;
  readonly avgSettledPriorityNano: bigint | null;
  readonly txFeeSampledBlocks: number;
  readonly txFeeTotalSampledNano: bigint;
  readonly avgTxFeeNano: bigint | null;
  readonly recentWeekAvgTxFeeNano: bigint | null;
  readonly medianDailyTxFeeNano: bigint | null;
  readonly busiestDailyTxFeeNano: bigint | null;
  readonly busiestDayKey: string | null;
  readonly avgNetPerBlockNano: bigint | null;
  readonly affordableBidMedianNano: bigint | null;
  readonly bidSelectionCount: number;
  readonly clearanceSelectionCount: number;
  readonly avgBidSelectionPriorityNano: bigint | null;
  readonly avgClearanceSelectionPriorityNano: bigint | null;
  readonly recentSettledBids: LithosSettledBidStats;
  readonly buckets: readonly LithosDailyFeeBucket[];
  readonly txFeesLoading: boolean;
  readonly txFeesComplete: boolean;
}

function recentSettledBids(records: readonly LithosSettledBlockRecord[], tipHeight: number) {
  const cutoffHeight = tipHeight - LITHOS_SETTLED_BID_WINDOW_DAYS * LITHOS_BLOCKS_PER_DAY;
  return records.filter(
    (r): r is LithosSettledBlockRecord & { queuedPosition: LithosSettledQueueEntry } =>
      r.height > cutoffHeight &&
      r.height <= tipHeight &&
      r.queuedPosition !== undefined &&
      r.queuedPosition.priorityFeeNano > 0n
  );
}

function summarizeSettledBids(
  records: readonly LithosSettledBlockRecord[],
  tipHeight: number
): LithosSettledBidStats {
  const bids = recentSettledBids(records, tipHeight);
  const aprs: number[] = [];
  for (const { queuedPosition, txFeeNano, height } of bids) {
    if (txFeeNano === null) continue;
    const cost = LITHOS_PRINCIPAL_FLOOR + queuedPosition.priorityFeeNano + LITHOS_JOIN_TX_FEE;
    const permitDust = queuedPosition.permitLit > 0n ? LITHOS_PERMIT_RETURN_ERG : 0n;
    const profit = LITHOS_FIXED_REWARD_NANO + txFeeNano + permitDust - cost - LITHOS_CLAIM_TX_FEE;
    const cycleBlocks = height - queuedPosition.joinHeight + LITHOS_COINBASE_LOCK_BLOCKS;
    aprs.push((Number(profit) / Number(cost)) * ((365 * LITHOS_BLOCKS_PER_DAY) / cycleBlocks) * 100);
  }
  aprs.sort((a, b) => a - b);
  const lowerMid = Math.floor((aprs.length - 1) / 2);
  const upperMid = Math.floor(aprs.length / 2);
  return {
    medianBidNano: medianBigInt(bids.map(({ queuedPosition }) => queuedPosition.priorityFeeNano)),
    bidCount: bids.length,
    medianAprPct: aprs.length > 0 ? (aprs[lowerMid] + aprs[upperMid]) / 2 : null,
    aprSampleCount: aprs.length
  };
}

function toUtcDayKey(tsMs: number): { readonly dayKey: string; readonly startMs: number } {
  const startMs = Math.floor(tsMs / DAY_MS) * DAY_MS;
  const d = new Date(startMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return { dayKey: `${y}-${m}-${day}`, startMs };
}

export function buildFeeHistoryReport(params: {
  readonly windowDays: 7 | 14 | 30;
  readonly tipHeight: number;
  readonly tipTimestampMs: number;
  readonly records: readonly LithosSettledBlockRecord[];
  readonly recentLithosBlocks?: number;
  readonly recentRetirementProofs?: readonly LithosProofOfSpendBox[];
  readonly bidFlow?: LithosBidFlow;
  readonly feeHistorySampleIds?: ReadonlySet<string>;
  readonly txFeesLoading: boolean;
  readonly txFeesComplete: boolean;
}): LithosFeeHistoryReport {
  const {
    windowDays,
    tipHeight,
    tipTimestampMs,
    records,
    recentLithosBlocks = records.filter((r) =>
      r.height > tipHeight - LITHOS_SETTLED_BID_WINDOW_DAYS * LITHOS_BLOCKS_PER_DAY && r.height <= tipHeight
    ).length,
    recentRetirementProofs = [],
    bidFlow = { blocksLastSixHours: 0, blocksLastDay: 0, blocksLastWeek: recentLithosBlocks, joinsLastWeek: [] },
    feeHistorySampleIds,
    txFeesLoading,
    txFeesComplete
  } = params;

  const byDay = new Map<
    string,
    {
      startMs: number;
      lithosBlocks: number;
      settledPrioritySumNano: bigint;
      txFeeSampleCount: number;
      txFeeSumNano: bigint;
      clearanceCount: number;
      bidCount: number;
    }
  >();

  let totalSettledPriorityNano = 0n;
  let txFeeSampledBlocks = 0;
  let txFeeTotalSampledNano = 0n;
  let recentFeeSamples = 0;
  let recentFeeSumNano = 0n;
  const recentCutoff = tipHeight - LITHOS_SETTLED_BID_WINDOW_DAYS * LITHOS_BLOCKS_PER_DAY;
  let bidSelectionCount = 0;
  let bidSelectionPrioritySum = 0n;
  let clearanceSelectionCount = 0;
  let clearanceSelectionPrioritySum = 0n;

  for (const r of records) {
    const { dayKey, startMs } = toUtcDayKey(r.timestampMs);
    let agg = byDay.get(dayKey);
    if (!agg) {
      agg = {
        startMs,
        lithosBlocks: 0,
        settledPrioritySumNano: 0n,
        txFeeSampleCount: 0,
        txFeeSumNano: 0n,
        clearanceCount: 0,
        bidCount: 0
      };
      byDay.set(dayKey, agg);
    }

    agg.lithosBlocks += 1;
    agg.settledPrioritySumNano += r.priorityFeeNano;
    totalSettledPriorityNano += r.priorityFeeNano;

    if (r.selectedByClearance) {
      agg.clearanceCount += 1;
      clearanceSelectionCount += 1;
      clearanceSelectionPrioritySum += r.priorityFeeNano;
    } else {
      agg.bidCount += 1;
      bidSelectionCount += 1;
      bidSelectionPrioritySum += r.priorityFeeNano;
    }

    if (r.txFeeNano != null && (!feeHistorySampleIds || feeHistorySampleIds.has(r.blockId))) {
      agg.txFeeSampleCount += 1;
      agg.txFeeSumNano += r.txFeeNano;
      txFeeSampledBlocks += 1;
      txFeeTotalSampledNano += r.txFeeNano;
      if (r.height > recentCutoff && r.height <= tipHeight) {
        recentFeeSamples++;
        recentFeeSumNano += r.txFeeNano;
      }
    }
  }

  const buckets: LithosDailyFeeBucket[] = Array.from(byDay.entries())
    .sort((a, b) => a[1].startMs - b[1].startMs)
    .map(([dayKey, agg]) => ({
      dayKey,
      startMs: agg.startMs,
      lithosBlocks: agg.lithosBlocks,
      settledPrioritySumNano: agg.settledPrioritySumNano,
      avgSettledPriorityNano:
        agg.lithosBlocks > 0 ? agg.settledPrioritySumNano / BigInt(agg.lithosBlocks) : 0n,
      txFeeSampleCount: agg.txFeeSampleCount,
      txFeeSumNano: agg.txFeeSumNano,
      avgTxFeeNano:
        agg.txFeeSampleCount > 0 ? agg.txFeeSumNano / BigInt(agg.txFeeSampleCount) : null,
      clearanceCount: agg.clearanceCount,
      bidCount: agg.bidCount
    }));

  const totalLithosBlocks = records.length;
  const avgSettledPriorityNano =
    totalLithosBlocks > 0 ? totalSettledPriorityNano / BigInt(totalLithosBlocks) : null;

  const avgTxFeeNano =
    txFeeSampledBlocks > 0 ? txFeeTotalSampledNano / BigInt(txFeeSampledBlocks) : null;

  const dailyTxFees: { readonly dayKey: string; readonly avg: bigint }[] = [];
  for (const b of buckets) {
    if (b.avgTxFeeNano != null) {
      dailyTxFees.push({ dayKey: b.dayKey, avg: b.avgTxFeeNano });
    }
  }

  const medianDailyTxFeeNano = medianBigInt(dailyTxFees.map((d) => d.avg));

  let busiestDailyTxFeeNano: bigint | null = null;
  let busiestDayKey: string | null = null;
  for (const d of dailyTxFees) {
    if (busiestDailyTxFeeNano === null || d.avg > busiestDailyTxFeeNano) {
      busiestDailyTxFeeNano = d.avg;
      busiestDayKey = d.dayKey;
    }
  }

  const avgNetPerBlockNano =
    avgSettledPriorityNano != null
      ? LITHOS_FIXED_MARGIN_NANO + (avgTxFeeNano ?? 0n) - avgSettledPriorityNano
      : null;

  const affordableBidMedianNano =
    medianDailyTxFeeNano != null ? affordableBidNano(medianDailyTxFeeNano) : null;

  return {
    windowDays,
    fetchedAt: Date.now(),
    tipHeight,
    tipTimestampMs,
    totalLithosBlocks,
    recentLithosBlocks,
    recentRetirementProofs,
    bidFlow,
    matchedPriorityBlocks: totalLithosBlocks,
    totalSettledPriorityNano,
    avgSettledPriorityNano,
    txFeeSampledBlocks,
    txFeeTotalSampledNano,
    avgTxFeeNano,
    recentWeekAvgTxFeeNano: recentFeeSamples ? recentFeeSumNano / BigInt(recentFeeSamples) : null,
    medianDailyTxFeeNano,
    busiestDailyTxFeeNano,
    busiestDayKey,
    avgNetPerBlockNano,
    affordableBidMedianNano,
    bidSelectionCount,
    clearanceSelectionCount,
    avgBidSelectionPriorityNano:
      bidSelectionCount > 0 ? bidSelectionPrioritySum / BigInt(bidSelectionCount) : null,
    avgClearanceSelectionPriorityNano:
      clearanceSelectionCount > 0
        ? clearanceSelectionPrioritySum / BigInt(clearanceSelectionCount)
        : null,
    recentSettledBids: summarizeSettledBids(records, tipHeight),
    buckets,
    txFeesLoading,
    txFeesComplete
  };
}

/**
 * Picks up to `perDayCap` evenly spaced records per UTC day (plus always including the
 * newest record of each day) so daily block tx-fee estimates stay accurate while staying
 * polite to public Explorer rate limits.
 */
export function selectStratifiedBlockSamples(
  records: readonly LithosSettledBlockRecord[],
  perDayCap: number,
  maxTotalSamples: number
): LithosSettledBlockRecord[] {
  const byDay = new Map<string, LithosSettledBlockRecord[]>();
  for (const r of records) {
    if (!r.blockId) continue;
    const { dayKey } = toUtcDayKey(r.timestampMs);
    const list = byDay.get(dayKey) ?? [];
    list.push(r);
    byDay.set(dayKey, list);
  }

  const days = Array.from(byDay.keys()).sort();
  if (days.length === 0) return [];
  const effectivePerDay = Math.max(1, Math.min(perDayCap, Math.ceil(maxTotalSamples / days.length)));

  const chosen: LithosSettledBlockRecord[] = [];
  const seen = new Set<string>();

  for (const dayKey of days) {
    const dayRecs = (byDay.get(dayKey) ?? []).sort((a, b) => a.height - b.height);
    if (dayRecs.length <= effectivePerDay) {
      for (const r of dayRecs) {
        if (!seen.has(r.blockId)) {
          seen.add(r.blockId);
          chosen.push(r);
        }
      }
      continue;
    }
    for (let i = 0; i < effectivePerDay; i++) {
      const idx = Math.min(
        dayRecs.length - 1,
        Math.round((i * (dayRecs.length - 1)) / Math.max(1, effectivePerDay - 1))
      );
      const r = dayRecs[idx];
      if (!seen.has(r.blockId)) {
        seen.add(r.blockId);
        chosen.push(r);
      }
    }
  }

  return chosen.slice(0, maxTotalSamples);
}

/**
 * Two-stage Explorer history loader:
 *  - Stage 1: Joins Proof-of-Spend boxes (`LITHOS_GATE_ADDRESS`) with spent
 *    Collateral boxes (`LITHOS_COLLATERAL_ADDRESS`) on `spentTransactionId === pos.transactionId`
 *    for settled priority bids & clearance splits. Links spent queue boxes to their
 *    collateral activation for full-cycle settled bid APR.
 *  - Stage 2 (cached by block ID): Fetches stratified `/blocks/{blockId}`
 *    records per UTC day for exact block timestamps and Ergo transaction fees (`feeNano` on
 *    ErgoScan or summed `LITHOS_MINER_FEE_ERGO_TREE` outputs on Official Explorer).
 */
export async function loadLithosFeeHistory(params: {
  readonly explorer: LithosExplorerClient;
  readonly windowDays: 7 | 14 | 30;
  readonly blockFeeCache: Map<string, LithosBlockFeeInfo>;
  readonly onUpdate?: (report: LithosFeeHistoryReport) => void;
  readonly signal?: AbortSignal;
}): Promise<LithosFeeHistoryReport> {
  const { explorer, windowDays, blockFeeCache, onUpdate, signal } = params;

  const tip = await explorer.fetchTipBlockSummary(signal);
  const windowBlocks = windowDays * LITHOS_BLOCKS_PER_DAY;
  const minHeight = Math.max(0, tip.height - windowBlocks);
  // Look back further for collateral box creation height since aged boxes can sit up to ~15k blocks before spend
  const collateralMinHeight = Math.max(0, minHeight - LITHOS_CLEARANCE_MAX_BLOCKS - 500);
  // Queue boxes may predate activation. Bound the lookback and omit unmatched positions from bid stats.
  const queueMinHeight = Math.max(0, collateralMinHeight - LITHOS_CLEARANCE_MAX_BLOCKS);

  const [gateBoxes, collateralBoxes] = await Promise.all([
    explorer.fetchRecentAddressBoxesWithBlock(LITHOS_GATE_ADDRESS, queueMinHeight, {
      maxPages: 55,
      signal
    }),
    explorer.fetchRecentAddressBoxesWithBlock(LITHOS_COLLATERAL_ADDRESS, collateralMinHeight, {
      maxPages: windowDays >= 30 ? 45 : 30,
      signal
    })
  ]);

  const recentCutoff = tip.height - LITHOS_SETTLED_BID_WINDOW_DAYS * LITHOS_BLOCKS_PER_DAY;
  const joinsLastWeek: number[] = [];
  const queuesByActivation = new Map<string, LithosQueueBox>();
  for (const { box } of gateBoxes) {
    if (!isQueueBox(box)) continue;
    try {
      const queue = decodeQueueBox(box);
      const height = box.settlementHeight || box.creationHeight;
      if (height > recentCutoff && height <= tip.height) joinsLastWeek.push(lithosFinderBidTick(queue.finderShare));
      if (box.spentTransactionId) queuesByActivation.set(box.spentTransactionId, queue);
    } catch {
      // Ignore malformed historical queue boxes.
    }
  }

  // Index spent collateral boxes by their spending transaction ID
  const spentByTxId = new Map<string, { readonly collat: LithosCollateralBox; readonly createdAt: number }>();
  for (const entry of collateralBoxes) {
    if (!entry.box.spentTransactionId) continue;
    if (!isCollateralBox(entry.box)) continue;
    try {
      const collat = decodeCollateralBox(entry.box);
      const createdAt =
        entry.box.settlementHeight > 0 ? entry.box.settlementHeight : entry.box.creationHeight;
      spentByTxId.set(entry.box.spentTransactionId, { collat, createdAt });
    } catch {
      // ignore malformed historical box
    }
  }

  // Match Proof-of-Spend boxes within the requested block window
  const rawRecords: LithosSettledBlockRecord[] = [];
  const seenPosTx = new Set<string>();
  const retirementCutoff = tip.height - LITHOS_RETIRING_HOLD_BLOCKS;
  const recentRetirementProofs: LithosProofOfSpendBox[] = [];
  let recentLithosBlocks = 0;
  let blocksLastDay = 0;
  let blocksLastSixHours = 0;

  for (const entry of gateBoxes as readonly LithosExplorerBoxWithBlock[]) {
    if (!isProofOfSpendBox(entry.box)) continue;
    if (seenPosTx.has(entry.box.transactionId)) continue;
    let pos;
    try {
      pos = decodeProofOfSpendBox(entry.box);
    } catch {
      continue;
    }
    if (pos.minedHeight < minHeight || pos.minedHeight > tip.height) continue;
    seenPosTx.add(entry.box.transactionId);
    if (pos.minedHeight > recentCutoff) recentLithosBlocks++;
    if (pos.minedHeight > tip.height - LITHOS_BLOCKS_PER_DAY) blocksLastDay++;
    if (pos.minedHeight > tip.height - LITHOS_BLOCKS_PER_DAY / 4) blocksLastSixHours++;
    if (pos.minedHeight >= retirementCutoff) recentRetirementProofs.push(pos);

    const matched = spentByTxId.get(entry.box.transactionId);
    if (!matched) continue;

    const cachedBlock = entry.blockId ? blockFeeCache.get(entry.blockId) : undefined;
    const approxTimestampMs =
      cachedBlock?.timestampMs ??
      tip.timestampMs - Math.max(0, tip.height - pos.minedHeight) * BLOCK_MS;
    const ageAtSpendBlocks = Math.max(0, pos.minedHeight - matched.createdAt);
    const queue = queuesByActivation.get(matched.collat.box.transactionId);
    const joinHeight = queue?.box.settlementHeight || queue?.box.creationHeight || 0;
    const queuedPosition =
      queue &&
      queue.lenderKeyHash === matched.collat.lenderKeyHash &&
      joinHeight > 0 &&
      joinHeight <= matched.createdAt &&
      matched.createdAt <= pos.minedHeight
        ? { joinHeight, priorityFeeNano: queue.priorityFee, permitLit: queue.permitLit }
        : undefined;

    rawRecords.push({
      blockId: entry.blockId,
      txId: entry.box.transactionId,
      height: pos.minedHeight,
      timestampMs: approxTimestampMs,
      priorityFeeNano: matched.collat.priorityFee,
      ageAtSpendBlocks,
      lenderKeyHash: matched.collat.lenderKeyHash,
      selectedByClearance: ageAtSpendBlocks >= LITHOS_CLEARANCE_DEFAULT_BLOCKS,
      txFeeNano: cachedBlock ? cachedBlock.feeNano : null,
      queuedPosition
    });
  }

  rawRecords.sort((a, b) => a.height - b.height);
  const bidFlow = { blocksLastSixHours, blocksLastDay, blocksLastWeek: recentLithosBlocks, joinsLastWeek };

  const perDayCap = windowDays === 7 ? 8 : windowDays === 14 ? 5 : 3;
  const maxTotal = windowDays === 7 ? 56 : windowDays === 14 ? 70 : 90;
  const samples = selectStratifiedBlockSamples(rawRecords, perDayCap, maxTotal);
  const feeHistorySampleIds = new Set(samples.map((r) => r.blockId));

  // Publish bids before the block fee requests finish.
  const stage1 = buildFeeHistoryReport({
    windowDays,
    tipHeight: tip.height,
    tipTimestampMs: tip.timestampMs,
    records: rawRecords,
    recentLithosBlocks,
    recentRetirementProofs,
    bidFlow,
    feeHistorySampleIds,
    txFeesLoading: rawRecords.length > 0,
    txFeesComplete: rawRecords.length === 0
  });
  onUpdate?.(stage1);

  if (rawRecords.length === 0) return stage1;

  // Also sample paid bids when floor positions dominate the general fee sample.
  const bidSamples = selectStratifiedBlockSamples(recentSettledBids(rawRecords, tip.height), 3, 24);
  const blocksToFetch = new Set([...bidSamples, ...samples].map((r) => r.blockId));
  const toFetch = Array.from(blocksToFetch).filter((id) => !blockFeeCache.has(id));

  const CONCURRENCY = 5;
  let cursor = 0;
  let rateLimitError: LithosScanError | undefined;

  async function worker() {
    while (!rateLimitError && cursor < toFetch.length) {
      if (signal?.aborted) return;
      const blockId = toFetch[cursor++];
      try {
        const info = await explorer.fetchBlockFeeInfo(blockId, signal);
        if (info) {
          blockFeeCache.set(blockId, info);
        }
      } catch (err) {
        if (err instanceof LithosScanError && err.status === 429) rateLimitError = err;
      }
    }
  }

  if (toFetch.length > 0) {
    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, toFetch.length) }, () => worker())
    );
  }

  if (signal?.aborted) {
    return stage1;
  }

  // Enrich records with exact block timestamps (anchoring un-fetched blocks to nearest fetched block)
  const fetchedAnchors: { readonly height: number; readonly timestampMs: number }[] = [];
  for (const r of rawRecords) {
    const info = r.blockId ? blockFeeCache.get(r.blockId) : undefined;
    if (info && info.timestampMs > 0) {
      fetchedAnchors.push({ height: info.height || r.height, timestampMs: info.timestampMs });
    }
  }
  fetchedAnchors.sort((a, b) => a.height - b.height);

  function estimateTimestamp(height: number): number {
    if (fetchedAnchors.length === 0) {
      return tip.timestampMs - Math.max(0, tip.height - height) * BLOCK_MS;
    }
    let nearest = fetchedAnchors[0];
    let bestDist = Math.abs(height - nearest.height);
    for (let i = 1; i < fetchedAnchors.length; i++) {
      const dist = Math.abs(height - fetchedAnchors[i].height);
      if (dist < bestDist) {
        bestDist = dist;
        nearest = fetchedAnchors[i];
      }
    }
    return nearest.timestampMs + (height - nearest.height) * BLOCK_MS;
  }

  const enriched: LithosSettledBlockRecord[] = rawRecords.map((r) => {
    const info = r.blockId ? blockFeeCache.get(r.blockId) : undefined;
    return {
      ...r,
      timestampMs: info?.timestampMs ?? estimateTimestamp(r.height),
      txFeeNano: info ? info.feeNano : null
    };
  });

  const finalReport = buildFeeHistoryReport({
    windowDays,
    tipHeight: tip.height,
    tipTimestampMs: tip.timestampMs,
    records: enriched,
    recentLithosBlocks,
    recentRetirementProofs,
    bidFlow,
    feeHistorySampleIds,
    txFeesLoading: false,
    txFeesComplete: !rateLimitError
  });
  onUpdate?.(finalReport);
  if (rateLimitError) throw rateLimitError;
  return finalReport;
}
