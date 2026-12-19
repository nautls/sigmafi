import {
  EPOCH_LENGTH,
  LIT_UNIT,
  SIDE_FEE,
  windowEnd
} from "@/services/lithos/forwards";
import type { ForwardWindow } from "@/services/lithos/forwards";
import type { NextDifficulty } from "@/services/lithos/nextDifficulty";
import { LONG_MAX } from "@/services/zc/boxes";

export const BLOCK_MS = 120_000;
export const ACCUMULATOR_DEPOSIT = 10_000_000_000n;
export const SETTLE_REWARD = 2n * SIDE_FEE - ACCUMULATOR_DEPOSIT;

const integer = new Intl.NumberFormat("en-US");

const DIFFICULTY_UNITS = [
  { suffix: "E", at: 10n ** 18n },
  { suffix: "P", at: 10n ** 15n },
  { suffix: "T", at: 10n ** 12n },
  { suffix: "G", at: 10n ** 9n },
  { suffix: "M", at: 10n ** 6n },
  { suffix: "k", at: 10n ** 3n }
] as const;

const SI_POWERS: Record<string, number> = {
  "": 0,
  K: 3,
  M: 6,
  G: 9,
  T: 12,
  P: 15,
  E: 18
};

export const formatInteger = (value: number | bigint) => integer.format(value);

/**
 * Formats an Ergo difficulty integer with compact SI units (k, M, G, T, P, E) using exact BigInt
 * scaling, trimming trailing decimal zeros so e.g. 6 * 10^12 renders cleanly as "6T".
 */
export function formatDifficulty(value: number | bigint, maxDecimals = 2): string {
  let raw: bigint;
  if (typeof value === "bigint") {
    raw = value;
  } else {
    if (!Number.isFinite(value)) return "—";
    raw = BigInt(Math.round(value));
  }
  if (raw < 0n) return `−${formatDifficulty(-raw, maxDecimals)}`;
  if (raw < 1000n) return raw.toString();

  let unitIndex = DIFFICULTY_UNITS.findIndex((u) => raw >= u.at);
  if (unitIndex < 0) return raw.toString();

  const dp = Math.max(0, Math.min(6, maxDecimals));
  const scale = 10n ** BigInt(dp);
  let unit = DIFFICULTY_UNITS[unitIndex];
  let scaled = (raw * scale + unit.at / 2n) / unit.at;

  // Handle carry-over into the next larger SI unit (e.g. 999.999G -> 1T)
  if (scaled >= 1000n * scale && unitIndex > 0) {
    unitIndex -= 1;
    unit = DIFFICULTY_UNITS[unitIndex];
    scaled = (raw * scale + unit.at / 2n) / unit.at;
  }

  const whole = (scaled / scale).toString();
  const frac = dp > 0 ? (scaled % scale).toString().padStart(dp, "0").replace(/0+$/, "") : "";
  return `${whole}${frac ? `.${frac}` : ""}${unit.suffix}`;
}

/** Editable compact SI string for form inputs (e.g. "6.427T" or "6T"). */
export function formatDifficultyInput(value: bigint, maxDecimals = 3): string {
  return formatDifficulty(value, maxDecimals);
}

/**
 * Parses a human-friendly SI difficulty string ("6T", "6.427T", "500G", "1.2P") or plain integer
 * into exact whole difficulty units as a BigInt, or returns null when invalid.
 */
export function parseDifficulty(input: string): bigint | null {
  const clean = input.replace(/[,\s_]/g, "").toUpperCase();
  const match = /^(\d+(?:\.\d+)?|\.\d+)([KMGTPE]?)$/.exec(clean);
  if (!match) return null;
  const [, digits, suffix] = match;
  const power = SI_POWERS[suffix];
  if (power === undefined) return null;
  const [whole = "", frac = ""] = digits.split(".");
  if (frac.length > power) {
    // Round beyond integer precision cleanly
    const kept = frac.slice(0, power);
    const roundDigit = Number(frac[power] ?? "0");
    const base = BigInt(whole || "0") * 10n ** BigInt(power) + BigInt(kept.padEnd(power, "0") || "0");
    const result = roundDigit >= 5 ? base + 1n : base;
    return result > 0n && result <= LONG_MAX ? result : null;
  }
  const result =
    BigInt(whole || "0") * 10n ** BigInt(power) +
    (power > 0 ? BigInt(frac.padEnd(power, "0")) : 0n);
  return result > 0n && result <= LONG_MAX ? result : null;
}

/** Scales a difficulty BigInt by (1 + frac), staying in BigInt precision. */
export function scaleDifficulty(base: bigint, frac: number): bigint {
  const ppb = BigInt(Math.round((1 + frac) * 1e9));
  const scaled = (base * ppb + 500_000_000n) / 1_000_000_000n;
  return scaled > 0n ? scaled : 1n;
}

/** Exact BigInt ratio `(a / b) - 1` returned as a Number, or null when `b <= 0`. */
export function difficultyMove(a: bigint, b: bigint): number | null {
  if (b <= 0n) return null;
  return Number(((a - b) * 1_000_000_000n) / b) / 1e9;
}

export function formatMove(move: number | null | undefined, maxDecimals = 1): string {
  if (move == null || !Number.isFinite(move)) return "—";
  const pct = move * 100;
  const rounded = Math.round(Math.abs(pct) * 10 ** maxDecimals);
  const sign = rounded === 0 ? "" : pct > 0 ? "+" : "−";
  const body = Math.abs(pct).toFixed(maxDecimals).replace(/\.0+$/, "");
  return `${sign}${body}%`;
}

export function formatAmount(raw: bigint, maxDecimals = 9): string {
  if (raw < 0n) return `−${formatAmount(-raw, maxDecimals)}`;
  const dp = Math.max(0, Math.min(9, maxDecimals));
  if (dp === 9) {
    const fraction = (raw % LIT_UNIT).toString().padStart(9, "0").replace(/0+$/, "");
    return `${formatInteger(raw / LIT_UNIT)}${fraction ? `.${fraction}` : ""}`;
  }
  const divisor = 10n ** BigInt(9 - dp);
  const rounded = (raw + divisor / 2n) / divisor;
  const scale = 10n ** BigInt(dp);
  const whole = rounded / scale;
  const frac = dp > 0 ? (rounded % scale).toString().padStart(dp, "0").replace(/0+$/, "") : "";
  return `${formatInteger(whole)}${frac ? `.${frac}` : ""}`;
}

export function formatAmountSigned(raw: bigint, maxDecimals = 2): string {
  if (raw === 0n) return "0";
  return `${raw > 0n ? "+" : "−"}${formatAmount(raw > 0n ? raw : -raw, maxDecimals)}`;
}

/** Compact LIT formatter for high-level KPIs and chart axes (compact past 100k). */
export function formatLitCompact(raw: bigint, maxDecimals = 2): string {
  if (raw < 0n) return `−${formatLitCompact(-raw, maxDecimals)}`;
  const whole = Number(raw) / Number(LIT_UNIT);
  if (whole >= 1_000_000) {
    return `${(whole / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
  }
  if (whole >= 100_000) {
    return `${(whole / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  return formatAmount(raw, maxDecimals);
}

export function parseLit(value: string): bigint | null {
  const clean = value.replace(/[,\s]/g, "").trim();
  if (!/^(?:\d{1,10}(?:\.\d{0,9})?|\.\d{1,9})$/.test(clean)) return null;
  const [whole, fraction = ""] = clean.split(".");
  return BigInt(whole || "0") * LIT_UNIT + BigInt(fraction.padEnd(9, "0"));
}

/** LIT gained or lost per 1% move in average difficulty (5% of margin). */
export function perPercentLit(marginRaw: bigint): bigint {
  return marginRaw / 20n;
}

/** Formats a transfer amount as a percentage of margin, e.g. "+38% of margin". */
export function marginShareText(amount: bigint | null, stake: bigint): string {
  if (amount == null || stake <= 0n) return "";
  const pct = Number((amount * 1000n) / stake) / 10;
  const abs = Math.abs(pct);
  const formatted = abs < 10 ? abs.toFixed(1).replace(/\.0$/, "") : Math.round(abs).toString();
  const sign = pct > 0 ? "+" : pct < 0 ? "−" : "";
  return `${sign}${formatted}% of margin`;
}

export const epochStart = (epoch: number) => epoch * EPOCH_LENGTH + 1;
export const epochEnd = (epoch: number) => (epoch + 1) * EPOCH_LENGTH;

export function formatWindow(terms: ForwardWindow, blocks: boolean): string {
  const from = blocks ? epochStart(terms.start) : terms.start;
  const through = blocks ? epochEnd(windowEnd(terms)) : windowEnd(terms);
  return from === through
    ? formatInteger(from)
    : `${formatInteger(from)}–${formatInteger(through)}`;
}

export function formatEpochsCount(count: number, blocks: boolean, short = false): string {
  if (blocks) return `${formatInteger(count * EPOCH_LENGTH)} ${short ? "blk" : "blocks"}`;
  if (short) return `${formatInteger(count)} ep`;
  return `${formatInteger(count)} ${count === 1 ? "epoch" : "epochs"}`;
}

export function formatEpochAt(epoch: number, blocks: boolean): string {
  return blocks ? `Block ${formatInteger(epochStart(epoch))}` : `Epoch ${formatInteger(epoch)}`;
}

/** Rough human duration for a block count at Ergo's 2-minute target block time. */
export function formatSpanBlocks(blocks: number): string {
  if (!Number.isFinite(blocks)) return "—";
  const safe = Math.max(0, blocks);
  const mins = (safe * BLOCK_MS) / 60_000;
  if (mins < 90) return `${Math.max(1, Math.round(mins))} min`;
  const hrs = mins / 60;
  if (hrs < 36) return `${hrs < 10 ? hrs.toFixed(1).replace(/\.0$/, "") : Math.round(hrs)} h`;
  const days = hrs / 24;
  return `${days < 10 ? days.toFixed(1).replace(/\.0$/, "") : Math.round(days)} days`;
}

export function formatStartsIn(
  startEpoch: number,
  currentEpoch: number | null,
  tipHeight: number | undefined,
  blocks: boolean
): string {
  if (currentEpoch === null || tipHeight === undefined) return "—";
  const blocksUntil = Math.max(0, epochStart(startEpoch) - tipHeight - 1);
  if (blocks) return `${formatInteger(blocksUntil)} blk · ~${formatSpanBlocks(blocksUntil)}`;
  const epDiff = Math.max(0, startEpoch - currentEpoch);
  return `${formatInteger(epDiff)} ep · ~${formatSpanBlocks(blocksUntil)}`;
}

export function estimateHeightDate(
  targetHeight: number,
  tipHeight: number,
  nowMs = Date.now()
): Date {
  return new Date(nowMs + (targetHeight - tipHeight) * BLOCK_MS);
}

export function formatShortDate(date: Date): string {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) return "—";
  return date.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: false
  });
}

export interface EstimateConfidence {
  level: "weak" | "medium" | "strong" | "final";
  label: "Weak" | "Medium" | "Strong" | "Final";
  pct: number;
}

export function nextEstimateConfidence(
  next: Pick<NextDifficulty, "epoch" | "fromHeight" | "exact">
): EstimateConfidence {
  const mined = next.fromHeight - (next.epoch - 1) * EPOCH_LENGTH;
  const clamped = Math.max(0, Math.min(EPOCH_LENGTH, mined));
  const pct = next.exact ? 100 : Math.floor((clamped / EPOCH_LENGTH) * 100);
  if (next.exact) {
    return { level: "final", label: "Final", pct: 100 };
  }
  if (clamped * 100 < EPOCH_LENGTH * 65) {
    return { level: "weak", label: "Weak", pct };
  }
  if (clamped * 100 < EPOCH_LENGTH * 90) {
    return { level: "medium", label: "Medium", pct };
  }
  return { level: "strong", label: "Strong", pct };
}

export type ForwardPositionTone = "cobalt" | "bid" | "ask" | "warn" | "neutral";

export function positionStatusMeta(status: string): {
  label: string;
  key: "waiting" | "in_window" | "settleable" | "refundable" | "pending";
  tone: ForwardPositionTone;
  hint: string;
} {
  switch (status) {
    case "Pending":
      return {
        label: "Pending",
        key: "pending",
        tone: "cobalt",
        hint: "Waiting for block confirmation in the mempool"
      };
    case "Awaiting settlement":
      return {
        label: "Settleable",
        key: "settleable",
        tone: "bid",
        hint: "Every epoch in the window is recorded; ready to settle"
      };
    case "Awaiting refund":
      return {
        label: "Refundable",
        key: "refundable",
        tone: "warn",
        hint: "Window aged past the 128-epoch ring; each side receives its margin back"
      };
    case "Upcoming":
      return {
        label: "Waiting",
        key: "waiting",
        tone: "neutral",
        hint: "Window has not started yet"
      };
    default:
      return {
        label: "In window",
        key: "in_window",
        tone: "cobalt",
        hint: "Epochs of this window are actively being recorded"
      };
  }
}
