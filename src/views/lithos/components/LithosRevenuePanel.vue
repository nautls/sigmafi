<script setup lang="ts">
import { RefreshCwIcon } from "@zhuowenli/vue-feather-icons";
import { computed, ref } from "vue";
import {
  LITHOS_FIXED_MARGIN_NANO,
  LITHOS_FIXED_REWARD_NANO,
  LITHOS_PRINCIPAL_FLOOR,
  LithosDailyFeeBucket,
  LithosFeeHistoryReport,
  LithosMarketSnapshot
} from "@/services/lithos";
import { formatNumber } from "@/utils/zcMath";

const props = defineProps<{
  snapshot: LithosMarketSnapshot | null;
  feeHistory: LithosFeeHistoryReport | null;
  feeHistoryDays: 7 | 14 | 30;
  feeHistoryLoading: boolean;
  feeHistoryError: string | null;
}>();

const emit = defineEmits<{
  (e: "change-days", days: 7 | 14 | 30): void;
  (e: "refresh"): void;
}>();

const WINDOWS: readonly (7 | 14 | 30)[] = [7, 14, 30];
const trueScale = ref<boolean>(false);

const SVG_W = 760;
const SVG_H = 220;
const PAD = { t: 18, r: 18, b: 30, l: 60 };
const INNER_W = SVG_W - PAD.l - PAD.r;
const INNER_H = SVG_H - PAD.t - PAD.b;

const hoverSettlement = ref<LithosDailyFeeBucket | null>(null);
const hoverTxFee = ref<LithosDailyFeeBucket | null>(null);

const bestLiveBid = computed<bigint>(() => {
  const list = props.snapshot?.confirmedCollateral ?? [];
  let max = 0n;
  for (const c of list) {
    if (c.priorityFee > max) max = c.priorityFee;
  }
  return max;
});

// ─── Chart 1: Average Settlement Value (Daily Avg Priority Bid / Lithos Block) ─

const settlementPoints = computed(() =>
  (props.feeHistory?.buckets ?? []).filter((b) => b.lithosBlocks > 0)
);

const settlementYMax = computed(() => {
  let max = Number(bestLiveBid.value);
  for (const b of settlementPoints.value) {
    const v = Number(b.avgSettledPriorityNano);
    if (v > max) max = v;
  }
  return Math.max(max * 1.15, 5_000_000);
});

const settlementCoords = computed(() => {
  const pts = settlementPoints.value;
  if (pts.length === 0) return [];
  return pts.map((b, i) => {
    const x =
      pts.length === 1
        ? PAD.l + INNER_W / 2
        : PAD.l + (i / (pts.length - 1)) * INNER_W;
    const y =
      PAD.t + INNER_H - (Number(b.avgSettledPriorityNano) / settlementYMax.value) * INNER_H;
    return { b, x, y };
  });
});

const settlementLinePath = computed(() =>
  settlementCoords.value
    .map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`)
    .join(" ")
);

const settlementAreaPath = computed(() => {
  const pts = settlementCoords.value;
  if (pts.length < 2) return "";
  const base = PAD.t + INNER_H;
  return `${settlementLinePath.value} L${pts[pts.length - 1].x.toFixed(1)},${base} L${pts[0].x.toFixed(1)},${base} Z`;
});

const bestLiveRefY = computed(
  () => PAD.t + INNER_H - (Number(bestLiveBid.value) / settlementYMax.value) * INNER_H
);

const settlementYTicks = computed(() =>
  [0, 0.33, 0.66, 1].map((f) => ({
    y: PAD.t + INNER_H - f * INNER_H,
    label: ((settlementYMax.value * f) / 1e9).toFixed(4)
  }))
);

const liveToSettledRatio = computed(() => {
  const avg = props.feeHistory?.avgSettledPriorityNano;
  if (!avg || avg <= 0n || bestLiveBid.value <= 0n) return null;
  return Number(bestLiveBid.value) / Number(avg);
});

// ─── Chart 2: Daily Lithos Block Fees (Ergo Tx Fees / Lithos Block) ──────────

const txFeePoints = computed(() =>
  (props.feeHistory?.buckets ?? []).filter((b) => b.avgTxFeeNano != null)
);

const txFeeYMax = computed(() => {
  let max = 0;
  for (const b of txFeePoints.value) {
    const v = Number(b.avgTxFeeNano ?? 0n);
    if (v > max) max = v;
  }
  return Math.max(max * 1.18, 5_000_000);
});

const txFeeCoords = computed(() => {
  const pts = txFeePoints.value;
  if (pts.length === 0) return [];
  return pts.map((b, i) => {
    const x =
      pts.length === 1
        ? PAD.l + INNER_W / 2
        : PAD.l + (i / (pts.length - 1)) * INNER_W;
    const y =
      PAD.t + INNER_H - (Number(b.avgTxFeeNano ?? 0n) / txFeeYMax.value) * INNER_H;
    return { b, x, y };
  });
});

const txFeeLinePath = computed(() =>
  txFeeCoords.value
    .map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`)
    .join(" ")
);

const txFeeAreaPath = computed(() => {
  const pts = txFeeCoords.value;
  if (pts.length < 2) return "";
  const base = PAD.t + INNER_H;
  return `${txFeeLinePath.value} L${pts[pts.length - 1].x.toFixed(1)},${base} L${pts[0].x.toFixed(1)},${base} Z`;
});

const medianTxFeeY = computed(() => {
  const med = props.feeHistory?.medianDailyTxFeeNano;
  if (med == null) return null;
  return PAD.t + INNER_H - (Number(med) / txFeeYMax.value) * INNER_H;
});

const txFeeYTicks = computed(() =>
  [0, 0.33, 0.66, 1].map((f) => ({
    y: PAD.t + INNER_H - f * INNER_H,
    label: ((txFeeYMax.value * f) / 1e9).toFixed(4)
  }))
);

// ─── Card 3: Average Lender Revenue Ledger Bridge ────────────────────────────

const ledgerScaleNano = computed(() => {
  if (trueScale.value) return Number(LITHOS_FIXED_REWARD_NANO);
  const tx = Number(props.feeHistory?.avgTxFeeNano ?? 0n);
  const bid = Number(props.feeHistory?.avgSettledPriorityNano ?? 0n);
  const net = Math.abs(Number(props.feeHistory?.avgNetPerBlockNano ?? LITHOS_FIXED_MARGIN_NANO));
  return Math.max(Number(LITHOS_FIXED_MARGIN_NANO), tx, bid, net, 10_000_000);
});

function ledgerPct(nano: bigint | null): number {
  if (nano == null || nano === 0n) return 0;
  const abs = nano < 0n ? -nano : nano;
  return Math.min(100, Math.max(1.5, (Number(abs) / ledgerScaleNano.value) * 100));
}

function fmtErg(nano: bigint | null, maxDec = 4): string {
  if (nano == null) return "—";
  return formatNumber(Number(nano) / 1e9, maxDec, 4);
}

function fmtSignedErg(nano: bigint | null): string {
  if (nano == null) return "—";
  const sign = nano > 0n ? "+" : nano < 0n ? "−" : "";
  const abs = nano < 0n ? -nano : nano;
  return `${sign}${formatNumber(Number(abs) / 1e9, 4, 4)} ERG`;
}

function shortDate(dayKey: string): string {
  const parts = dayKey.split("-");
  if (parts.length !== 3) return dayKey;
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const m = Number(parts[1]) - 1;
  return `${months[m] ?? parts[1]} ${Number(parts[2])}`;
}
</script>

<template>
  <div class="space-y-4">
    <!-- Window Toolbar & Status -->
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex flex-wrap items-center gap-2">
        <div class="sf-seg inline-flex">
          <button
            v-for="w in WINDOWS"
            :key="w"
            type="button"
            class="sf-seg-btn px-2.5 py-1 text-[11px]"
            :class="feeHistoryDays === w ? 'is-active tone-cobalt' : ''"
            @click="emit('change-days', w)"
          >
            {{ w }}d
          </button>
        </div>
        <span
          v-if="feeHistory"
          class="sf-mono text-[10.5px] text-[color:var(--sf-muted)]"
        >
          {{ feeHistory.totalLithosBlocks.toLocaleString("en-US") }} settled Lithos blocks
          <template v-if="feeHistory.txFeeSampledBlocks > 0">
            · {{ feeHistory.txFeeSampledBlocks }} blocks sampled for tx fees
          </template>
          <template v-else-if="feeHistory.txFeesLoading">
            · sampling block tx fees…
          </template>
        </span>
      </div>

      <button
        type="button"
        class="sf-btn-outline inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px]"
        :disabled="feeHistoryLoading"
        @click="emit('refresh')"
      >
        <refresh-cw-icon class="h-3 w-3" :class="feeHistoryLoading ? 'animate-spin' : ''" />
        <span>Refresh History</span>
      </button>
    </div>

    <div
      v-if="feeHistoryError"
      class="rounded-xl border border-[color:var(--sf-line-ask)] bg-[color:var(--sf-ask-soft)]/60 px-3.5 py-2.5 text-[12px] text-[color:var(--sf-ask)]"
    >
      {{ feeHistoryError }}
    </div>

    <!-- Chart 1: Average Settlement Value -->
    <div class="rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] p-3.5">
      <div class="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h3 class="sf-display text-[15px] font-bold text-[color:var(--sf-ink)]">
            Average Settlement Value
          </h3>
          <p class="text-[11.5px] text-[color:var(--sf-muted)]">
            Daily average priority bid paid out per settled Lithos block vs current best live ask.
          </p>
        </div>
        <div v-if="feeHistory?.avgSettledPriorityNano != null" class="sf-mono text-right">
          <div class="text-[15px] font-bold text-[color:var(--sf-cobalt)]">
            {{ fmtErg(feeHistory.avgSettledPriorityNano) }} ERG
          </div>
          <div class="text-[10px] text-[color:var(--sf-muted)]">{{ feeHistory.windowDays }}d avg / block</div>
        </div>
      </div>

      <div
        v-if="!feeHistory && feeHistoryLoading"
        class="py-12 text-center text-[12px] text-[color:var(--sf-muted)]"
      >
        Scanning historical Proof-of-Spend &amp; spent collateral boxes…
      </div>
      <div
        v-else-if="settlementCoords.length === 0"
        class="py-12 text-center text-[12px] text-[color:var(--sf-muted)]"
      >
        No settled Lithos blocks found in this window.
      </div>
      <div v-else class="relative">
        <div
          v-if="hoverSettlement"
          class="pointer-events-none absolute right-3 top-2 z-20 rounded-lg border border-[color:var(--sf-line-strong)] bg-[color:var(--sf-card-elevated)] px-2.5 py-1.5 text-[10.5px] shadow-lg"
        >
          <div class="sf-mono font-bold text-[color:var(--sf-cobalt)]">
            {{ fmtErg(hoverSettlement.avgSettledPriorityNano) }} ERG / block
          </div>
          <div class="sf-mono text-[color:var(--sf-muted)]">
            {{ shortDate(hoverSettlement.dayKey) }} · {{ hoverSettlement.lithosBlocks }} Lithos blk
          </div>
        </div>

        <svg
          :viewBox="`0 0 ${SVG_W} ${SVG_H}`"
          class="block h-auto w-full select-none"
          @mouseleave="hoverSettlement = null"
        >
          <defs>
            <linearGradient id="lithosSettleGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="var(--sf-cobalt)" stop-opacity="0.32" />
              <stop offset="100%" stop-color="var(--sf-cobalt)" stop-opacity="0.02" />
            </linearGradient>
          </defs>

          <g v-for="t in settlementYTicks" :key="t.y">
            <line
              :x1="PAD.l"
              :x2="SVG_W - PAD.r"
              :y1="t.y"
              :y2="t.y"
              stroke="var(--sf-line)"
              stroke-dasharray="2 3"
            />
            <text
              :x="PAD.l - 8"
              :y="t.y + 3"
              text-anchor="end"
              fill="var(--sf-muted)"
              font-size="9.5"
              class="sf-mono"
            >
              {{ t.label }}
            </text>
          </g>

          <!-- Best Live Bid Reference Line -->
          <g v-if="bestLiveBid > 0n">
            <line
              :x1="PAD.l"
              :x2="SVG_W - PAD.r"
              :y1="bestLiveRefY"
              :y2="bestLiveRefY"
              stroke="var(--sf-danger)"
              stroke-width="1.3"
              stroke-dasharray="5 4"
            />
            <text
              :x="SVG_W - PAD.r - 4"
              :y="Math.max(PAD.t + 11, bestLiveRefY - 4)"
              text-anchor="end"
              fill="var(--sf-danger)"
              font-size="9.5"
              class="sf-mono"
            >
              best live bid · {{ fmtErg(bestLiveBid) }} ERG
            </text>
          </g>

          <path v-if="settlementAreaPath" :d="settlementAreaPath" fill="url(#lithosSettleGrad)" />
          <path
            v-if="settlementLinePath"
            :d="settlementLinePath"
            fill="none"
            stroke="var(--sf-cobalt)"
            stroke-width="2.2"
            stroke-linejoin="round"
          />

          <g v-for="p in settlementCoords" :key="p.b.dayKey">
            <circle
              :cx="p.x"
              :cy="p.y"
              :r="hoverSettlement?.dayKey === p.b.dayKey ? 5.5 : 3.5"
              fill="var(--sf-cobalt)"
              stroke="var(--sf-card)"
              stroke-width="1.5"
              class="cursor-pointer"
              @mouseenter="hoverSettlement = p.b"
            />
            <rect
              :x="p.x - 16"
              :y="PAD.t"
              width="32"
              :height="INNER_H"
              fill="transparent"
              class="cursor-pointer"
              @mouseenter="hoverSettlement = p.b"
            />
          </g>

          <!-- X Labels (first, middle, last) -->
          <text
            v-if="settlementCoords[0]"
            :x="settlementCoords[0].x"
            :y="SVG_H - 8"
            text-anchor="start"
            fill="var(--sf-muted)"
            font-size="9.5"
            class="sf-mono"
          >
            {{ shortDate(settlementCoords[0].b.dayKey) }}
          </text>
          <text
            v-if="settlementCoords.length > 2"
            :x="settlementCoords[Math.floor(settlementCoords.length / 2)].x"
            :y="SVG_H - 8"
            text-anchor="middle"
            fill="var(--sf-muted)"
            font-size="9.5"
            class="sf-mono"
          >
            {{ shortDate(settlementCoords[Math.floor(settlementCoords.length / 2)].b.dayKey) }}
          </text>
          <text
            v-if="settlementCoords.length > 1"
            :x="settlementCoords[settlementCoords.length - 1].x"
            :y="SVG_H - 8"
            text-anchor="end"
            fill="var(--sf-muted)"
            font-size="9.5"
            class="sf-mono"
          >
            {{ shortDate(settlementCoords[settlementCoords.length - 1].b.dayKey) }}
          </text>
        </svg>

        <div
          v-if="liveToSettledRatio != null"
          class="sf-mono mt-2 border-t border-[color:var(--sf-line)] pt-2 text-[10.5px] text-[color:var(--sf-muted)]"
        >
          Current top live bid is
          <strong class="text-[color:var(--sf-ink)]">{{ liveToSettledRatio.toFixed(2) }}×</strong>
          what settled on average over the last {{ feeHistory?.windowDays }} days.
        </div>
      </div>
    </div>

    <!-- Chart 2: Daily Lithos Block Tx Fees -->
    <div class="rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] p-3.5">
      <div class="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h3 class="sf-display text-[15px] font-bold text-[color:var(--sf-ink)]">
            Daily Lithos Block Transaction Fees
          </h3>
          <p class="text-[11.5px] text-[color:var(--sf-muted)]">
            Average Ergo transaction fees earned by the collateral lender per mined Lithos block.
          </p>
        </div>
        <span
          v-if="feeHistory?.txFeesLoading"
          class="sf-mono rounded-md bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-600 dark:text-amber-300"
        >
          Sampling blocks…
        </span>
      </div>

      <div
        v-if="txFeeCoords.length === 0"
        class="py-10 text-center text-[12px] text-[color:var(--sf-muted)]"
      >
        {{
          feeHistory?.txFeesLoading || feeHistoryLoading
            ? "Fetching block transaction fees from Explorer…"
            : "No block transaction fee samples available for this window."
        }}
      </div>
      <div v-else class="relative">
        <div
          v-if="hoverTxFee"
          class="pointer-events-none absolute right-3 top-2 z-20 rounded-lg border border-[color:var(--sf-line-strong)] bg-[color:var(--sf-card-elevated)] px-2.5 py-1.5 text-[10.5px] shadow-lg"
        >
          <div class="sf-mono font-bold text-amber-600 dark:text-amber-300">
            {{ fmtErg(hoverTxFee.avgTxFeeNano) }} ERG / block
          </div>
          <div class="sf-mono text-[color:var(--sf-muted)]">
            {{ shortDate(hoverTxFee.dayKey) }} · {{ hoverTxFee.txFeeSampleCount }}/{{ hoverTxFee.lithosBlocks }} blk sampled
          </div>
        </div>

        <svg
          :viewBox="`0 0 ${SVG_W} ${SVG_H}`"
          class="block h-auto w-full select-none"
          @mouseleave="hoverTxFee = null"
        >
          <defs>
            <linearGradient id="lithosTxFeeGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="#f59e0b" stop-opacity="0.34" />
              <stop offset="100%" stop-color="#f59e0b" stop-opacity="0.02" />
            </linearGradient>
          </defs>

          <g v-for="t in txFeeYTicks" :key="t.y">
            <line
              :x1="PAD.l"
              :x2="SVG_W - PAD.r"
              :y1="t.y"
              :y2="t.y"
              stroke="var(--sf-line)"
              stroke-dasharray="2 3"
            />
            <text
              :x="PAD.l - 8"
              :y="t.y + 3"
              text-anchor="end"
              fill="var(--sf-muted)"
              font-size="9.5"
              class="sf-mono"
            >
              {{ t.label }}
            </text>
          </g>

          <!-- Median day reference line -->
          <g v-if="medianTxFeeY != null && feeHistory?.medianDailyTxFeeNano != null">
            <line
              :x1="PAD.l"
              :x2="SVG_W - PAD.r"
              :y1="medianTxFeeY"
              :y2="medianTxFeeY"
              stroke="#d97706"
              stroke-width="1.3"
              stroke-dasharray="5 4"
            />
            <text
              :x="SVG_W - PAD.r - 4"
              :y="Math.max(PAD.t + 11, medianTxFeeY - 4)"
              text-anchor="end"
              fill="#d97706"
              font-size="9.5"
              class="sf-mono"
            >
              median day · {{ fmtErg(feeHistory.medianDailyTxFeeNano) }} ERG
            </text>
          </g>

          <path v-if="txFeeAreaPath" :d="txFeeAreaPath" fill="url(#lithosTxFeeGrad)" />
          <path
            v-if="txFeeLinePath"
            :d="txFeeLinePath"
            fill="none"
            stroke="#d97706"
            stroke-width="2.2"
            stroke-linejoin="round"
          />

          <g v-for="p in txFeeCoords" :key="p.b.dayKey">
            <circle
              :cx="p.x"
              :cy="p.y"
              :r="hoverTxFee?.dayKey === p.b.dayKey ? 5.5 : 3.5"
              fill="#f59e0b"
              stroke="var(--sf-card)"
              stroke-width="1.5"
              class="cursor-pointer"
              @mouseenter="hoverTxFee = p.b"
            />
            <rect
              :x="p.x - 16"
              :y="PAD.t"
              width="32"
              :height="INNER_H"
              fill="transparent"
              class="cursor-pointer"
              @mouseenter="hoverTxFee = p.b"
            />
          </g>

          <text
            v-if="txFeeCoords[0]"
            :x="txFeeCoords[0].x"
            :y="SVG_H - 8"
            text-anchor="start"
            fill="var(--sf-muted)"
            font-size="9.5"
            class="sf-mono"
          >
            {{ shortDate(txFeeCoords[0].b.dayKey) }}
          </text>
          <text
            v-if="txFeeCoords.length > 2"
            :x="txFeeCoords[Math.floor(txFeeCoords.length / 2)].x"
            :y="SVG_H - 8"
            text-anchor="middle"
            fill="var(--sf-muted)"
            font-size="9.5"
            class="sf-mono"
          >
            {{ shortDate(txFeeCoords[Math.floor(txFeeCoords.length / 2)].b.dayKey) }}
          </text>
          <text
            v-if="txFeeCoords.length > 1"
            :x="txFeeCoords[txFeeCoords.length - 1].x"
            :y="SVG_H - 8"
            text-anchor="end"
            fill="var(--sf-muted)"
            font-size="9.5"
            class="sf-mono"
          >
            {{ shortDate(txFeeCoords[txFeeCoords.length - 1].b.dayKey) }}
          </text>
        </svg>

        <!-- 3 Fee Readout Cards -->
        <div v-if="feeHistory" class="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-3">
          <div class="rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2">
            <div class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.08em] text-amber-700 dark:text-amber-300">
              Median Day
            </div>
            <div class="sf-mono mt-0.5 text-[15px] font-bold text-amber-700 dark:text-amber-300">
              {{ fmtErg(feeHistory.medianDailyTxFeeNano) }}
              <span class="text-[10.5px] font-normal opacity-80">ERG / blk</span>
            </div>
          </div>

          <div class="rounded-xl border border-[color:var(--sf-line)] bg-[color:var(--sf-card)] px-3 py-2">
            <div class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.08em] text-[color:var(--sf-muted)]">
              Window Average
            </div>
            <div class="sf-mono mt-0.5 text-[15px] font-bold text-[color:var(--sf-ink)]">
              {{ fmtErg(feeHistory.avgTxFeeNano) }}
              <span class="text-[10.5px] font-normal text-[color:var(--sf-muted)]">ERG / blk</span>
            </div>
          </div>

          <div class="rounded-xl border border-[color:var(--sf-line)] bg-[color:var(--sf-card)] px-3 py-2">
            <div class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.08em] text-[color:var(--sf-muted)]">
              Busiest Day
              <span v-if="feeHistory.busiestDayKey" class="opacity-75">
                ({{ shortDate(feeHistory.busiestDayKey) }})
              </span>
            </div>
            <div class="sf-mono mt-0.5 text-[15px] font-bold text-[color:var(--sf-ink)]">
              {{ fmtErg(feeHistory.busiestDailyTxFeeNano) }}
              <span class="text-[10.5px] font-normal text-[color:var(--sf-muted)]">ERG / blk</span>
            </div>
          </div>
        </div>

        <div
          v-if="feeHistory?.affordableBidMedianNano != null"
          class="sf-mono mt-2.5 border-t border-[color:var(--sf-line)] pt-2 text-[10.5px] text-[color:var(--sf-muted)]"
        >
          Median-day break-even ceiling:
          <strong class="text-[color:var(--sf-ink)]">
            {{ fmtErg(feeHistory.affordableBidMedianNano) }} ERG
          </strong>
          (0.0850 fixed margin + {{ fmtErg(feeHistory.medianDailyTxFeeNano) }} median block fees).
        </div>
      </div>
    </div>

    <!-- Card 3: Average Lender Revenue Ledger Bridge -->
    <div
      v-if="feeHistory"
      class="rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] p-3.5"
    >
      <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 class="sf-display text-[15px] font-bold text-[color:var(--sf-ink)]">
            Average Lender Revenue Per Block
          </h3>
          <p class="text-[11.5px] text-[color:var(--sf-muted)]">
            Fixed coinbase margin plus variable block transaction fees minus settled priority bid.
          </p>
        </div>

        <label
          class="sf-mono inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[color:var(--sf-line)] bg-[color:var(--sf-card)] px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.06em] text-[color:var(--sf-muted)]"
        >
          <input v-model="trueScale" type="checkbox" class="h-3 w-3 accent-[color:var(--sf-cobalt)]" />
          <span>True scale</span>
        </label>
      </div>

      <div class="space-y-2 text-[12px]">
        <!-- Fixed legs -->
        <div class="grid grid-cols-[145px_minmax(0,1fr)_105px] items-center gap-3">
          <span class="text-[color:var(--sf-muted)]">Net block reward</span>
          <div class="h-2 overflow-hidden rounded-full" :class="trueScale ? 'bg-[color:var(--sf-line)]' : 'bg-transparent'">
            <div
              v-if="trueScale"
              class="h-full rounded-full bg-[color:var(--sf-cobalt)]/55 transition-all duration-300"
              :style="{ width: `${ledgerPct(LITHOS_FIXED_REWARD_NANO)}%` }"
            />
          </div>
          <span class="sf-mono text-right text-[color:var(--sf-muted)]">+3.0000 ERG</span>
        </div>

        <div class="grid grid-cols-[145px_minmax(0,1fr)_105px] items-center gap-3">
          <span class="text-[color:var(--sf-muted)]">Collateral floor</span>
          <div class="h-2 overflow-hidden rounded-full" :class="trueScale ? 'bg-[color:var(--sf-line)]' : 'bg-transparent'">
            <div
              v-if="trueScale"
              class="h-full rounded-full bg-[color:var(--sf-muted)]/55 transition-all duration-300"
              :style="{ width: `${ledgerPct(LITHOS_PRINCIPAL_FLOOR)}%` }"
            />
          </div>
          <span class="sf-mono text-right text-[color:var(--sf-muted)]">−2.9150 ERG</span>
        </div>

        <div class="grid grid-cols-[145px_minmax(0,1fr)_105px] items-center gap-3 border-b border-[color:var(--sf-line)] pb-2">
          <span class="font-medium text-[color:var(--sf-ink-2)]">Fixed margin</span>
          <div class="h-2.5 overflow-hidden rounded-full bg-[color:var(--sf-line)]">
            <div
              class="h-full rounded-full bg-[color:var(--sf-cobalt)] transition-all duration-300"
              :style="{ width: `${ledgerPct(LITHOS_FIXED_MARGIN_NANO)}%` }"
            />
          </div>
          <span class="sf-mono text-right font-semibold text-[color:var(--sf-cobalt)]">
            +0.0850 ERG
          </span>
        </div>

        <!-- Variable legs -->
        <div class="grid grid-cols-[145px_minmax(0,1fr)_105px] items-center gap-3 pt-1">
          <span class="text-[color:var(--sf-ink-2)]">Block tx fees (avg)</span>
          <div class="h-2.5 overflow-hidden rounded-full bg-[color:var(--sf-line)]">
            <div
              class="h-full rounded-full bg-amber-500 transition-all duration-300"
              :style="{ width: `${ledgerPct(feeHistory.avgTxFeeNano)}%` }"
            />
          </div>
          <span class="sf-mono text-right font-medium text-amber-600 dark:text-amber-300">
            {{ feeHistory.avgTxFeeNano != null ? `+${fmtErg(feeHistory.avgTxFeeNano)} ERG` : "…" }}
          </span>
        </div>

        <div class="grid grid-cols-[145px_minmax(0,1fr)_105px] items-center gap-3">
          <span class="text-[color:var(--sf-ink-2)]">Priority bid (avg)</span>
          <div class="h-2.5 overflow-hidden rounded-full bg-[color:var(--sf-line)]">
            <div
              class="h-full rounded-full bg-red-500 transition-all duration-300"
              :style="{ width: `${ledgerPct(feeHistory.avgSettledPriorityNano)}%` }"
            />
          </div>
          <span class="sf-mono text-right font-medium text-[color:var(--sf-danger)]">
            {{
              feeHistory.avgSettledPriorityNano != null
                ? `−${fmtErg(feeHistory.avgSettledPriorityNano)} ERG`
                : "—"
            }}
          </span>
        </div>

        <!-- Net Row -->
        <div class="grid grid-cols-[145px_minmax(0,1fr)_105px] items-center gap-3 border-t border-[color:var(--sf-line-strong)] pt-2.5">
          <span class="font-bold text-[color:var(--sf-ink)]">Net per block</span>
          <div class="h-3 overflow-hidden rounded-full bg-[color:var(--sf-line)]">
            <div
              class="h-full rounded-full transition-all duration-300"
              :style="{
                width: `${ledgerPct(feeHistory.avgNetPerBlockNano)}%`,
                background:
                  (feeHistory.avgNetPerBlockNano ?? 0n) >= 0n ? 'var(--sf-bid)' : 'var(--sf-danger)'
              }"
            />
          </div>
          <span
            class="sf-mono text-right text-[14px] font-bold"
            :class="
              (feeHistory.avgNetPerBlockNano ?? 0n) >= 0n
                ? 'text-[color:var(--sf-bid)]'
                : 'text-[color:var(--sf-danger)]'
            "
          >
            {{ fmtSignedErg(feeHistory.avgNetPerBlockNano) }}
          </span>
        </div>
      </div>
    </div>

    <!-- Card 4: Selection Split (By Bid vs Through Clearance) -->
    <div
      v-if="feeHistory && feeHistory.totalLithosBlocks > 0"
      class="grid grid-cols-1 gap-3 sm:grid-cols-2"
    >
      <div class="rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] p-3.5">
        <div class="flex items-baseline justify-between">
          <span class="sf-mono text-[10.5px] font-bold uppercase tracking-[0.08em] text-[color:var(--sf-cobalt)]">
            Settled By Bid
          </span>
          <span class="sf-mono text-[10.5px] text-[color:var(--sf-muted)]">
            {{ feeHistory.bidSelectionCount }} blocks ({{
              Math.round((feeHistory.bidSelectionCount / feeHistory.totalLithosBlocks) * 100)
            }}%)
          </span>
        </div>
        <div class="sf-mono mt-1.5 text-[16px] font-bold text-[color:var(--sf-ink)]">
          {{ fmtErg(feeHistory.avgBidSelectionPriorityNano) }}
          <span class="text-[11px] font-normal text-[color:var(--sf-muted)]">ERG mean bid</span>
        </div>
        <div class="mt-0.5 text-[11px] text-[color:var(--sf-muted)]">
          Boxes spent under 7,200 blocks age via priority ranking.
        </div>
      </div>

      <div class="rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] p-3.5">
        <div class="flex items-baseline justify-between">
          <span class="sf-mono text-[10.5px] font-bold uppercase tracking-[0.08em] text-indigo-600 dark:text-indigo-300">
            Through Clearance (≥ 7,200 blk)
          </span>
          <span class="sf-mono text-[10.5px] text-[color:var(--sf-muted)]">
            {{ feeHistory.clearanceSelectionCount }} blocks ({{
              Math.round((feeHistory.clearanceSelectionCount / feeHistory.totalLithosBlocks) * 100)
            }}%)
          </span>
        </div>
        <div class="sf-mono mt-1.5 text-[16px] font-bold text-[color:var(--sf-ink)]">
          {{ fmtErg(feeHistory.avgClearanceSelectionPriorityNano) }}
          <span class="text-[11px] font-normal text-[color:var(--sf-muted)]">ERG mean bid</span>
        </div>
        <div class="mt-0.5 text-[11px] text-[color:var(--sf-muted)]">
          Aged boxes swept oldest-first once past default clearance.
        </div>
      </div>
    </div>
  </div>
</template>
