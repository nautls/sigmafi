import {
  LITHOS_ACTIVE_SET_SIZE,
  LITHOS_AGE_PRIORITY_THRESHOLD,
  LITHOS_ASSUMED_NET_BLOCK_REWARD,
  LITHOS_BLOCKS_PER_DAY,
  LITHOS_CLAIM_TX_FEE,
  LITHOS_COINBASE_LOCK_BLOCKS,
  LITHOS_JOIN_TX_FEE,
  LITHOS_PERMIT_RETURN_ERG,
  LITHOS_POOL_MULTIPLE,
  LITHOS_PRINCIPAL_FLOOR,
  LITHOS_PRIORITY_FEE_SOFT_MIN
} from "./contracts";
import type { LithosMarketSnapshot } from "./scanner";

export interface SimulatedQueueEntry {
  readonly key: string;
  readonly bidTick: number;
}

export interface SimulatedCollateral extends SimulatedQueueEntry {
  readonly height: number;
}

export interface SimulatedRetirement {
  readonly key: string;
  readonly height: number;
}

export interface LithosBidBook {
  readonly height: number;
  readonly queue: readonly SimulatedQueueEntry[];
  readonly active: readonly SimulatedCollateral[];
  readonly retirements: readonly SimulatedRetirement[];
  readonly blocksPerDay: number;
  readonly joinsPerDay: number;
  readonly futureBidTicks: readonly number[];
}

export interface LithosBidSimulationOptions {
  readonly trials?: number;
  readonly seed?: number;
  readonly clearanceAge?: number;
  readonly activationDelay?: number;
  readonly randomMinerShare?: number;
}

export const LITHOS_BID_SIMULATION_DEFAULTS = {
  clearanceAge: LITHOS_AGE_PRIORITY_THRESHOLD,
  // Effective observed recycle time, including inclusion after a proof becomes usable.
  activationDelay: 8,
  randomMinerShare: 0,
  trials: 96
} as const satisfies LithosBidSimulationOptions;

export interface LithosBidFlow {
  readonly blocksLastSixHours: number;
  readonly blocksLastDay: number;
  readonly blocksLastWeek: number;
  readonly joinsLastWeek: readonly number[];
}

// Calibrated before the chronological validation period.
export const LITHOS_BID_DAY_RATE_WEIGHT = 0.85;
export const LITHOS_BID_SHORT_RATE_WEIGHT = 0.5;

export function forecastLithosBlocksPerDay(
  flow: LithosBidFlow,
  dayWeight = LITHOS_BID_DAY_RATE_WEIGHT,
  shortWeight = LITHOS_BID_SHORT_RATE_WEIGHT
): number {
  const weekly = flow.blocksLastWeek / 7;
  const daily = dayWeight * flow.blocksLastDay + (1 - dayWeight) * weekly;
  return (shortWeight * flow.blocksLastSixHours * 4 + (1 - shortWeight) * daily) || weekly;
}

export interface LithosBidEstimate {
  readonly bidTick: number;
  readonly medianSettleBlocks: number | null;
  readonly p90SettleBlocks: number | null;
  readonly meanCycleBlocks: number;
  readonly settledFraction: number;
}

export interface LithosBidQuote extends LithosBidEstimate {
  readonly bidNano: bigint;
  readonly expectedAprPct: number | null;
  readonly medianCycleDays: number | null;
  readonly p90CycleDays: number | null;
}

export interface LithosBidRecommendation extends LithosBidQuote {
  readonly expectedAprPct: number;
  readonly medianCycleDays: number;
  readonly p90CycleDays: number;
}

export type LithosBidSimulationRequest = {
  readonly book: LithosBidBook;
  readonly blockFees: bigint;
  readonly hasPermit: boolean;
} & (
  | { readonly kind: "recommend" }
  | { readonly kind: "estimate"; readonly bidNano: bigint }
);

const BID_STEP = LITHOS_PRIORITY_FEE_SOFT_MIN;
const MAX_PROJECTION_BLOCKS = 45 * LITHOS_BLOCKS_PER_DAY;
const HYPOTHETICAL_KEY = "";

export function lithosBidTick(priorityFee: bigint): number {
  return Number(priorityFee / BID_STEP);
}

export function lithosFinderBidTick(finderShare: bigint): number {
  return lithosBidTick(finderShare * (1n + LITHOS_POOL_MULTIPLE));
}

export function buildLithosBidBook(snapshot: LithosMarketSnapshot, flow: LithosBidFlow): LithosBidBook | null {
  const blocksPerDay = forecastLithosBlocksPerDay(flow);
  if (!snapshot.pinsValid || !snapshot.completenessOk || snapshot.mempoolFork || blocksPerDay <= 0) return null;
  // The replay handles the pending clears and activations. Keep their inputs in the
  // confirmed book and include only the additional Joins on the emission chain.
  const queue = [...snapshot.confirmedQueue, ...snapshot.mempoolSteps.flatMap((step) => step.createdQueueBoxes)]
    .filter(({ position }) => position >= snapshot.confirmedEmission.head && position < snapshot.tipEmission.tail)
    .sort((a, b) => a.position < b.position ? -1 : a.position > b.position ? 1 : 0)
    .map((box) => ({ key: box.lenderKeyHash, bidTick: lithosFinderBidTick(box.finderShare) }));
  return {
    height: snapshot.height,
    queue,
    active: snapshot.confirmedCollateral.map((box) => ({
      key: box.lenderKeyHash,
      bidTick: lithosFinderBidTick(box.finderShare),
      height: box.box.settlementHeight || box.box.creationHeight
    })),
    retirements: snapshot.confirmedUnspentPos.map((box) => ({ key: box.retiredKeyHash, height: box.minedHeight })),
    blocksPerDay,
    joinsPerDay: flow.joinsLastWeek.length / 7,
    futureBidTicks: [...flow.joinsLastWeek]
  };
}

function seededRandom(seed: number): () => number {
  let value = seed >>> 0 || 1;
  return () => {
    value ^= value << 13;
    value ^= value >>> 17;
    value ^= value << 5;
    return ((value >>> 0) + 0.5) / 0x100000000;
  };
}

function quantile(numbers: readonly number[], fraction: number): number | null {
  const result = numbers[Math.ceil(numbers.length * fraction) - 1];
  return Number.isFinite(result) ? result : null;
}

/**
 * A shadow replay keeps the hypothetical position active until the end of each run.
 * For a particular bid, the real and shadow books agree through the first block
 * that would pick it. This lets one trajectory evaluate the whole bid ladder.
 */
export function simulateLithosBids(
  book: LithosBidBook,
  bidTicks: readonly number[],
  options: LithosBidSimulationOptions = {}
): LithosBidEstimate[] {
  if (!Number.isFinite(book.blocksPerDay) || book.blocksPerDay <= 0 || !bidTicks.length) return [];
  const bids = [...new Set(bidTicks)].sort((a, b) => a - b);
  const settlements = bids.map(() => [] as number[]);
  const { trials, clearanceAge, activationDelay, randomMinerShare } = {
    ...LITHOS_BID_SIMULATION_DEFAULTS, ...options
  };
  const rng = seededRandom(options.seed ?? book.height * 8191 + book.queue.length);
  const p = Math.min(1, book.blocksPerDay / LITHOS_BLOCKS_PER_DAY);
  const logMiss = Math.log1p(-p);
  const arrivalsPerBlock = Math.max(0, book.joinsPerDay) / LITHOS_BLOCKS_PER_DAY;
  const futureTicks = book.futureBidTicks.length ? book.futureBidTicks : [0];
  const initialQueue = [...book.queue, { key: HYPOTHETICAL_KEY, bidTick: 0 }];
  const horizon = book.height + MAX_PROJECTION_BLOCKS;

  for (let trial = 0; trial < trials; trial++) {
    const active = [...book.active];
    const keys = new Set([...book.active, ...book.retirements].map(({ key }) => key));
    const slots: { key: string | null; ready: number }[] = book.retirements
      .map(({ key, height }) => ({ key, ready: Math.max(book.height + 1, height + activationDelay) }))
      .sort((a, b) => a.ready - b.ready);
    const vacant = Math.max(0, LITHOS_ACTIVE_SET_SIZE - keys.size);
    slots.unshift(...Array.from({ length: vacant }, () => ({ key: null, ready: book.height + 1 })));
    const arrivalOffset = rng();
    let slotIndex = 0;
    let queueIndex = 0;
    let futureUsed = 0;
    let targetHeight = 0;
    let remaining = bids.length;
    let height = book.height;

    while (remaining > 0 && height < horizon) {
      height += p === 1 ? 1 : Math.max(1, Math.ceil(Math.log(rng()) / logMiss));
      if (height > horizon) break;

      while (queueIndex < initialQueue.length && keys.has(initialQueue[queueIndex].key)) queueIndex++;
      const futureCount = Math.floor((height - 1 - book.height) * arrivalsPerBlock + arrivalOffset);
      while (slotIndex < slots.length && slots[slotIndex].ready < height) {
        const queueEntry = initialQueue[queueIndex];
        if (!queueEntry && futureUsed >= futureCount) break;
        const slot = slots[slotIndex++];
        if (slot.key !== null) keys.delete(slot.key);
        if (queueEntry) {
          queueIndex++;
          keys.add(queueEntry.key);
          if (queueEntry.key === HYPOTHETICAL_KEY) targetHeight = slot.ready;
          else active.push({ ...queueEntry, height: slot.ready });
          while (queueIndex < initialQueue.length && keys.has(initialQueue[queueIndex].key)) queueIndex++;
        } else {
          const bidTick = futureTicks[Math.floor(rng() * futureTicks.length)];
          const arrivalHeight = book.height + Math.ceil((futureUsed + 1 - arrivalOffset) / arrivalsPerBlock);
          const key = `future:${futureUsed++}`;
          keys.add(key);
          active.push({ key, bidTick, height: Math.max(slot.ready, arrivalHeight) });
        }
      }

      let opponentIndex = -1;
      let threshold = Infinity;
      if (randomMinerShare > 0 && rng() < randomMinerShare) {
        if (targetHeight && rng() < 1 / (active.length + 1)) threshold = 0;
        if (active.length) opponentIndex = Math.floor(rng() * active.length);
      } else {
        // Clearance puts oldest inclusion first. Within an age or bid tie, draw uniformly.
        let oldest = Infinity;
        let topBid = -1;
        let ties = 0;
        for (let i = 0; i < active.length; i++) {
          const entry = active[i];
          const ageRank = height - entry.height >= clearanceAge ? entry.height : Infinity;
          if (ageRank < oldest || (ageRank === oldest && entry.bidTick > topBid)) {
            oldest = ageRank;
            topBid = entry.bidTick;
            opponentIndex = i;
            ties = 1;
          } else if (ageRank === oldest && entry.bidTick === topBid) {
            ties++;
            if (rng() < 1 / ties) opponentIndex = i;
          }
        }
        if (targetHeight) {
          const targetRank = height - targetHeight >= clearanceAge ? targetHeight : Infinity;
          if (!ties || targetRank < oldest) threshold = 0;
          else if (targetRank === oldest) threshold = topBid + (rng() < 1 / (ties + 1) ? 0 : 1);
        }
      }

      while (remaining > 0 && bids[remaining - 1] >= threshold) {
        remaining--;
        settlements[remaining].push(height - book.height);
      }
      if (opponentIndex >= 0) {
        const opponent = active[opponentIndex];
        active[opponentIndex] = active[active.length - 1];
        active.pop();
        slots.push({ key: opponent.key, ready: height + activationDelay });
      }
    }
    for (let index = 0; index < remaining; index++) settlements[index].push(Infinity);
  }

  return settlements.map((values, index) => {
    values.sort((a, b) => a - b);
    const meanWait = values.reduce((sum, wait) => sum + Math.min(wait, MAX_PROJECTION_BLOCKS), 0) / trials;
    return {
      bidTick: bids[index],
      medianSettleBlocks: quantile(values, 0.5),
      p90SettleBlocks: quantile(values, 0.9),
      meanCycleBlocks: meanWait + LITHOS_COINBASE_LOCK_BLOCKS,
      settledFraction: values.filter(Number.isFinite).length / trials
    };
  });
}

const BID_BASE_COST = LITHOS_PRINCIPAL_FLOOR + LITHOS_JOIN_TX_FEE;

function returnBeforeBid(blockFees: bigint, hasPermit: boolean): bigint {
  const permitReturn = hasPermit ? LITHOS_PERMIT_RETURN_ERG : 0n;
  return LITHOS_ASSUMED_NET_BLOCK_REWARD + blockFees + permitReturn - BID_BASE_COST - LITHOS_CLAIM_TX_FEE;
}

function quoteBidWithinHorizon(
  estimate: LithosBidEstimate,
  bidNano: bigint,
  beforeBid: bigint
): LithosBidRecommendation | null {
  if (estimate.medianSettleBlocks === null || estimate.p90SettleBlocks === null) return null;
  const roi = Number(beforeBid - bidNano) / Number(BID_BASE_COST + bidNano);
  return {
    ...estimate,
    bidNano,
    expectedAprPct: roi * (365 * LITHOS_BLOCKS_PER_DAY / estimate.meanCycleBlocks) * 100,
    medianCycleDays: (estimate.medianSettleBlocks + LITHOS_COINBASE_LOCK_BLOCKS) / LITHOS_BLOCKS_PER_DAY,
    p90CycleDays: (estimate.p90SettleBlocks + LITHOS_COINBASE_LOCK_BLOCKS) / LITHOS_BLOCKS_PER_DAY
  };
}

export function estimateLithosBid(
  book: LithosBidBook,
  bidNano: bigint,
  blockFees: bigint,
  hasPermit: boolean,
  options?: LithosBidSimulationOptions
): LithosBidQuote | null {
  if (bidNano < 0n) return null;
  const [estimate] = simulateLithosBids(book, [lithosBidTick(bidNano)], options);
  if (!estimate) return null;
  return quoteBidWithinHorizon(estimate, bidNano, returnBeforeBid(blockFees, hasPermit)) ?? {
    ...estimate,
    bidNano,
    expectedAprPct: null,
    medianCycleDays: estimate.medianSettleBlocks === null ? null :
      (estimate.medianSettleBlocks + LITHOS_COINBASE_LOCK_BLOCKS) / LITHOS_BLOCKS_PER_DAY,
    p90CycleDays: null
  };
}

export function recommendLithosBid(
  book: LithosBidBook,
  blockFees: bigint,
  hasPermit: boolean,
  options?: LithosBidSimulationOptions
): LithosBidRecommendation | null {
  const beforeBid = returnBeforeBid(blockFees, hasPermit);
  if (beforeBid <= 0n) return null;

  const maxTick = lithosBidTick(beforeBid - 1n);
  const levels = new Set<number>([
    ...book.active.map(({ bidTick }) => bidTick),
    ...book.queue.map(({ bidTick }) => bidTick),
    ...book.futureBidTicks
  ]);
  // Within a gap between observed bid levels, paying more cannot change selection.
  const candidates = [0, ...Array.from(levels).flatMap((tick) => [tick, tick + 1])]
    .filter((tick) => tick <= maxTick);
  const estimates = simulateLithosBids(book, candidates, options);
  let best: LithosBidRecommendation | null = null;
  for (const estimate of estimates) {
    const quote = quoteBidWithinHorizon(estimate, BigInt(estimate.bidTick) * BID_STEP, beforeBid);
    if (quote && (!best || quote.expectedAprPct > best.expectedAprPct)) best = quote;
  }
  return best;
}
