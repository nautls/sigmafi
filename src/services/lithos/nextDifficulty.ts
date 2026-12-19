import { EPOCH_LENGTH, epochOf } from "./forwards";

export interface DifficultyHeader {
  height: number;
  timestamp: number;
  difficulty: bigint;
}

export interface NextDifficulty {
  epoch: number;
  fromHeight: number;
  difficulty: bigint;
  exact: boolean;
}

const INTERVALS = 8;
const PRECISION = 1_000_000_000n;
const TARGET_MS = 120_000n * BigInt(EPOCH_LENGTH);

// Ergo's compact nBits round trip keeps three significant bytes, including the sign bit.
function normalized(value: bigint): bigint {
  if (value <= 0n) return 0n;
  let shift = 0n;
  while (value >> shift >= 0x800000n) shift += 8n;
  return (value >> shift) << shift;
}

/** Mainnet EIP-37, using the same intermediate integer divisions as Lithos NextDifficulty. */
export function estimateNextDifficulty(
  complete: readonly DifficultyHeader[],
  tip: DifficultyHeader
): NextDifficulty | null {
  if (complete.length !== INTERVALS || !Number.isSafeInteger(tip.height)) return null;
  const epoch = epochOf(tip.height);
  const previous = complete[INTERVALS - 1];
  const progress = tip.height - previous.height;
  if (progress < 1 || progress > EPOCH_LENGTH) return null;
  const endHeight = (epoch + 1) * EPOCH_LENGTH;
  const projectedEnd = {
    ...tip,
    height: endHeight,
    timestamp:
      previous.timestamp +
      Math.floor(((tip.timestamp - previous.timestamp) * EPOCH_LENGTH) / progress)
  };
  const ends = [...complete, projectedEnd];
  let x = 0n,
    y = 0n,
    xy = 0n,
    xx = 0n,
    classic = 0n;
  for (let i = 1; i < ends.length; i++) {
    const a = ends[i - 1];
    const b = ends[i];
    const elapsed = b.timestamp - a.timestamp;
    if (
      b.height - a.height !== EPOCH_LENGTH ||
      !Number.isSafeInteger(elapsed) ||
      elapsed <= 0 ||
      a.difficulty <= 0n ||
      b.difficulty <= 0n
    )
      return null;
    const h = BigInt(b.height);
    classic = (b.difficulty * TARGET_MS) / BigInt(elapsed);
    x += h;
    y += classic;
    xy += h * classic;
    xx += h * h;
  }
  const n = BigInt(INTERVALS);
  const slope = ((xy * n - x * y) * PRECISION) / (xx * n - x * x);
  const intercept = (y * PRECISION - slope * x) / n / PRECISION;
  const fitted = normalized(intercept + (slope * BigInt(endHeight + EPOCH_LENGTH)) / PRECISION);
  const low = tip.difficulty / 2n;
  const high = (tip.difficulty * 3n) / 2n;
  const limit = (v: bigint) => (v < low ? low : v > high ? high : v);
  const difficulty = normalized(limit((classic + limit(fitted)) / 2n));
  return { epoch: epoch + 1, fromHeight: tip.height, difficulty, exact: progress === EPOCH_LENGTH };
}

// Hergmes carries only the latest 10 headers. Read the eight older boundaries together,
// once per epoch. No wallet or order information is sent to the historical source.
export async function readEpochEnds(endpoint: string, epoch: number, signal: AbortSignal) {
  const heights = Array.from(
    { length: INTERVALS },
    (_, i) => (epoch - INTERVALS + 1 + i) * EPOCH_LENGTH
  );
  const fields = heights.map(
    (height, i) => `e${i}: blockHeaders(height: ${height}, take: 1) { height timestamp difficulty }`
  );
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      query: `query DifficultyEpochEnds { state { network } ${fields.join(" ")} }`
    }),
    signal
  });
  if (!response.ok) throw new Error("Epoch history unavailable");
  const { data, errors } = await response.json();
  if (errors?.length || String(data?.state?.network ?? "").trim().toLowerCase() !== "mainnet")
    throw new Error("Invalid epoch history");
  return heights.map((height, i): DifficultyHeader => {
    const header = data[`e${i}`]?.[0];
    const timestamp = Number(header?.timestamp);
    if (
      header?.height !== height ||
      !Number.isSafeInteger(timestamp) ||
      timestamp <= 0 ||
      !/^\d{1,19}$/.test(header.difficulty) ||
      (typeof header.difficulty === "number" && !Number.isSafeInteger(header.difficulty))
    )
      throw new Error("Missing or invalid epoch boundary");
    return { height, timestamp, difficulty: BigInt(header.difficulty) };
  });
}
