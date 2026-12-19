import { decode, SBool, SColl, SInt, SLong, SPair } from "@fleet-sdk/serializer";
import type { ChainBox } from "../zc/boxes";
import { LONG_MAX } from "../zc/boxes";
import { isValidCompressedPubKeyHex } from "./codec";
import { LITHOS_LIT_TOKEN_ID } from "./contracts";
import { DF_ACCUMULATOR_NFT, DF_TREES } from "./forwardContracts";

export const EPOCH_LENGTH = 128;
const RING_SIZE = 128;
export const MIN_LEAD = 2;
export const MAX_LEAD = 120;
export const MAX_WINDOW = 120;
export const SIDE_FEE = 7_500_000_000n;
export const RECORD_REWARD = 5_000_000_000n;
export const POSITION_ERG = 4_000_000n;
export const TX_FEE = 1_000_000n;
export const LIT_UNIT = 1_000_000_000n;
const MAX_NOTIONAL = 1_000_000_000n * LIT_UNIT;
const ACCUMULATOR_DEPOSIT = 10n * LIT_UNIT;
const INT_MAX = 2_147_483_647;

export interface ForwardTerms {
  strike: bigint;
  notional: bigint;
  start: number;
  length: number;
}

export interface ForwardOffer {
  box: ChainBox;
  makerTree: string;
  makerLong: boolean;
  terms: ForwardTerms;
  expiry: number;
  lit: bigint;
}

export interface ForwardPosition {
  box: ChainBox;
  longTree: string;
  shortTree: string;
  terms: ForwardTerms;
}

export interface ForwardAccumulator {
  box: ChainBox;
  lastEpoch: number;
  lit: bigint;
  ring: readonly bigint[];
}

export function epochOf(height: number): number {
  return Math.floor((height - 1) / EPOCH_LENGTH);
}

export type ForwardWindow = Pick<ForwardTerms, "start" | "length">;

export function windowEnd(terms: ForwardWindow): number {
  return terms.start + terms.length - 1;
}

export const STANDARD_WINDOWS = [1, 8, 16, 40] as const;

/** Shared series are anchored to epoch zero, independent of local time and block pace. */
export function standardStarts(height: number, length: (typeof STANDARD_WINDOWS)[number]) {
  const posting = epochOf(height + 1);
  const first = Math.ceil((posting + MIN_LEAD) / length) * length;
  const count = Math.floor((posting + MAX_LEAD - first) / length) + 1;
  return Array.from({ length: Math.min(4, count) }, (_, i) => first + i * length);
}

export function lastFillHeight(start: number): number {
  return (start - 1) * EPOCH_LENGTH + 1;
}

export function margin(terms: ForwardTerms): bigint {
  return terms.notional / 5n;
}

export function sideLit(terms: ForwardTerms): bigint {
  return margin(terms) + SIDE_FEE;
}

export function tradeTermsIssue(terms: ForwardTerms): string | undefined {
  if (!validTerms(terms) || terms.notional > MAX_NOTIONAL) {
    return "Enter a positive strike and margin and a window of 1–120 epochs.";
  }
}

export function createIssue(
  terms: ForwardTerms,
  expiry: number,
  height: number
): string | undefined {
  const issue = tradeTermsIssue(terms);
  if (issue) return issue;
  // The first fill follows the creation. Use the epoch the creation can be mined in.
  if (!hasLead(terms.start, epochOf(height + 1)))
    return "The window must start 2–120 epochs ahead.";
  if (!Number.isInteger(expiry) || expiry <= height + 1 || expiry > lastFillHeight(terms.start)) {
    return `Expiry must be between blocks ${height + 2} and ${lastFillHeight(terms.start)}.`;
  }
}

export function fillIssue(offer: ForwardOffer, height: number): string | undefined {
  if (height + 1 > offer.expiry || height + 1 > lastFillHeight(offer.terms.start))
    return "Offer expired.";
  if (offer.lit < sideLit(offer.terms)) return "The maker’s offer is underfunded.";
  if (offer.box.assets.some(({ tokenId }) => tokenId !== LITHOS_LIT_TOKEN_ID))
    return "Offer contains unexpected tokens.";
  const issue = tradeTermsIssue(offer.terms);
  if (issue) return issue;
  if (!hasLead(offer.terms.start, epochOf(height)))
    return "The window must start 2–120 epochs ahead.";
  if (!hasLead(offer.terms.start, epochOf(height - 1)))
    return "This offer can be filled from the next block.";
}

function hasLead(start: number, epoch: number): boolean {
  return start >= epoch + MIN_LEAD && start <= epoch + MAX_LEAD;
}

function validTerms({ strike, notional, start, length }: ForwardTerms): boolean {
  return (
    strike > 0n &&
    strike <= LONG_MAX &&
    notional >= 5n &&
    notional <= LONG_MAX &&
    Number.isInteger(length) &&
    length >= 1 &&
    length <= MAX_WINDOW &&
    Number.isInteger(start) &&
    start >= 0 &&
    start <= INT_MAX - length
  );
}

function readTerms(regs: ChainBox["additionalRegisters"]): ForwardTerms | undefined {
  const strike = decode(regs.R6)?.data;
  const notional = decode(regs.R7)?.data;
  const window = decode(regs.R8)?.data;
  if (typeof strike !== "bigint" || typeof notional !== "bigint" || !Array.isArray(window)) return;
  const [start, length] = window;
  if (![start, length].every(Number.isInteger)) return;
  const terms = { strike, notional, start, length };
  if (
    validTerms(terms) &&
    SLong(strike).toHex() === regs.R6 &&
    SLong(notional).toHex() === regs.R7 &&
    SPair(SInt(start), SInt(length)).toHex() === regs.R8
  )
    return terms;
}

function bytesToPubKeyTree(register: string | undefined): string | undefined {
  const clean = register?.trim().toLowerCase();
  if (clean?.startsWith("08cd") && isValidCompressedPubKeyHex(clean.slice(4)))
    return `00${clean}`;
}

function readSigmaPropTree(register: string | undefined): string | undefined {
  const p2pk = bytesToPubKeyTree(register);
  if (p2pk) return p2pk;
  const clean = register?.trim().toLowerCase();
  if (clean && clean.length >= 4 && clean.length % 2 === 0 && /^08[0-9a-f]+$/.test(clean)) {
    return `00${clean}`;
  }
}

export function readForwardOffer(box: ChainBox): ForwardOffer | null {
  if (box.ergoTree !== DF_TREES.offer) return null;
  try {
    const regs = box.additionalRegisters;
    const terms = readTerms(regs);
    const makerTree = bytesToPubKeyTree(regs.R4);
    const makerLong = decode(regs.R5)?.data;
    const expiry = decode(regs.R9)?.data;
    if (
      !terms ||
      !makerTree ||
      typeof makerLong !== "boolean" ||
      typeof expiry !== "number" ||
      !Number.isInteger(expiry) ||
      SBool(makerLong).toHex() !== regs.R5 ||
      SInt(expiry).toHex() !== regs.R9
    )
      return null;
    const lit = box.assets.find(({ tokenId }) => tokenId === LITHOS_LIT_TOKEN_ID)?.amount ?? 0n;
    return { box, terms, makerTree, makerLong, expiry, lit };
  } catch {
    return null;
  }
}

export function readForwardPosition(box: ChainBox): ForwardPosition | null {
  if (box.ergoTree !== DF_TREES.position || box.value < POSITION_ERG || box.assets.length === 0)
    return null;
  try {
    const [asset] = box.assets;
    const terms = readTerms(box.additionalRegisters);
    const longTree = readSigmaPropTree(box.additionalRegisters.R4);
    const shortTree = readSigmaPropTree(box.additionalRegisters.R5);
    if (
      !terms ||
      !longTree ||
      !shortTree ||
      asset.tokenId !== LITHOS_LIT_TOKEN_ID ||
      asset.amount < 2n * margin(terms) + ACCUMULATOR_DEPOSIT
    )
      return null;
    return { box, terms, longTree, shortTree };
  } catch {
    return null;
  }
}

export function readForwardAccumulator(box: ChainBox): ForwardAccumulator | null {
  const [nft, lit] = box.assets;
  if (
    box.ergoTree !== DF_TREES.accumulator ||
    nft?.tokenId !== DF_ACCUMULATOR_NFT ||
    nft.amount !== 1n ||
    box.assets.length > 2 ||
    (lit && (lit.tokenId !== LITHOS_LIT_TOKEN_ID || lit.amount <= 0n))
  )
    return null;
  try {
    const regs = box.additionalRegisters;
    const lastEpoch = decode(regs.R4)?.data;
    const ring = decode(regs.R5)?.data;
    if (
      typeof lastEpoch !== "number" ||
      !Number.isInteger(lastEpoch) ||
      lastEpoch < 0 ||
      SInt(lastEpoch).toHex() !== regs.R4 ||
      !Array.isArray(ring) ||
      ring.length !== RING_SIZE ||
      !ring.every((entry): entry is bigint => typeof entry === "bigint" && entry >= 0n) ||
      SColl(SLong, ring).toHex() !== regs.R5 ||
      ring[lastEpoch % RING_SIZE] === 0n
    )
      return null;
    return { box, lastEpoch, ring, lit: lit?.amount ?? 0n };
  } catch {
    return null;
  }
}

export function recordedDifficulty(acc: ForwardAccumulator, epoch: number): bigint | null {
  if (epoch < 0 || epoch > acc.lastEpoch || acc.lastEpoch - epoch >= RING_SIZE) return null;
  return acc.ring[epoch % RING_SIZE] || null;
}

export interface DifficultyPoint {
  epoch: number;
  difficulty: bigint | null;
}

export function difficultyHistory(acc: ForwardAccumulator): DifficultyPoint[] {
  const first = Math.max(0, acc.lastEpoch - RING_SIZE + 1);
  return Array.from({ length: acc.lastEpoch - first + 1 }, (_, i) => ({
    epoch: first + i,
    difficulty: recordedDifficulty(acc, first + i)
  }));
}

/** Keep gaps explicit, even when the recorder is several epochs behind the header. */
export function marketHistory(
  acc: ForwardAccumulator | null,
  currentEpoch: number | null,
  current: bigint | null
): DifficultyPoint[] {
  if (currentEpoch === null) return acc ? difficultyHistory(acc) : [];
  const size = acc ? Math.min(currentEpoch + 1, RING_SIZE) : 1;
  return Array.from({ length: size }, (_, i) => {
    const epoch = currentEpoch - size + i + 1;
    const recorded = acc && recordedDifficulty(acc, epoch);
    return { epoch, difficulty: epoch === currentEpoch ? (current ?? recorded) : recorded };
  });
}

/** A settlement-style mean for each complete trailing window in a contiguous epoch series. */
export function trailingDifficultyAverages(
  history: readonly DifficultyPoint[],
  span: number
): DifficultyPoint[] {
  if (!Number.isInteger(span) || span < 1)
    throw new RangeError("The moving average needs a positive epoch count.");
  let sum = 0n;
  let missing = 0;
  return history.map(({ epoch, difficulty }, i) => {
    sum += difficulty ?? 0n;
    if (difficulty === null) missing++;
    if (i >= span) {
      const outgoing = history[i - span].difficulty;
      sum -= outgoing ?? 0n;
      if (outgoing === null) missing--;
    }
    const complete = i + 1 >= span && missing === 0;
    return { epoch, difficulty: complete ? sum / BigInt(span) : null };
  });
}

export function payout(terms: ForwardTerms, sum: bigint): bigint {
  const base = BigInt(terms.length) * terms.strike;
  const raw = (terms.notional * (sum - base)) / base;
  const cap = margin(terms);
  return raw > cap ? cap : raw < -cap ? -cap : raw;
}

export function forwardWindowMark(acc: ForwardAccumulator, terms: ForwardTerms) {
  if (acc.lastEpoch - terms.start >= RING_SIZE) {
    return { count: terms.length, average: null, shift: 0n, refund: true };
  }
  const count = Math.min(terms.length, acc.lastEpoch - terms.start + 1);
  if (count <= 0) return null;
  let sum = 0n;
  for (let epoch = terms.start; epoch < terms.start + count; epoch++) {
    const difficulty = recordedDifficulty(acc, epoch);
    if (difficulty === null) return null;
    sum += difficulty;
  }
  return {
    count,
    average: sum / BigInt(count),
    shift: payout({ ...terms, length: count }, sum),
    refund: false
  };
}

export function forwardPositionProgress(
  terms: ForwardTerms,
  accumulator: ForwardAccumulator | null,
  currentEpoch: number | null,
  pending: boolean
) {
  const mark = accumulator && !pending ? forwardWindowMark(accumulator, terms) : null;
  const move =
    mark?.average == null
      ? null
      : Number(((mark.average - terms.strike) * 1_000_000_000n) / terms.strike) / 1e9;
  const upcoming =
    currentEpoch !== null
      ? currentEpoch < terms.start
      : accumulator !== null && accumulator.lastEpoch < terms.start;
  const status = pending
    ? "Pending"
    : mark?.refund
      ? "Awaiting refund"
      : mark?.count === terms.length
        ? "Awaiting settlement"
        : upcoming
          ? "Upcoming"
          : "Recording";
  return { mark, move, status };
}
