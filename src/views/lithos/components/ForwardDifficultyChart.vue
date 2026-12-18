<script setup lang="ts">
import { computed, ref } from "vue";
import {
  difficultyMove,
  epochEnd,
  epochStart,
  formatDifficulty,
  formatEpochsCount,
  formatInteger,
  formatMove,
  formatSpanBlocks
} from "../forwardFormat";
import {
  difficultyHistory,
  EPOCH_LENGTH,
  MIN_LEAD,
  trailingDifficultyAverages
} from "@/services/lithos/forwards";
import type { ForwardAccumulator } from "@/services/lithos/forwards";

const props = defineProps<{
  accumulator: ForwardAccumulator | null;
  currentEpoch: number | null;
  liveEpochDifficulty?: { epoch: number; difficulty: bigint } | null;
  showBlocks: boolean;
  unavailable: boolean;
}>();

const emit = defineEmits<{
  (e: "pick-start", epoch: number): void;
}>();

const range = ref(64);
const span = ref(8);
const mode = ref<"epoch" | "mean">("epoch");
const hoveredEpoch = ref<number | null>(null);
const svgRef = ref<SVGSVGElement | null>(null);

const DEPTHS = [16, 32, 64, 128] as const;
const WINDOWS = [4, 8, 16, 40, 80, 120] as const;

const SVG_W = 860;
const SVG_H = 183;
const PAD = { t: 18, r: 16, b: 30, l: 58 };
const FRACTIONS = [0, 0.25, 0.5, 0.75, 1];

interface SeriesPoint {
  epoch: number;
  difficulty: bigint | null;
  isLiveHeader?: boolean;
}

const fullHistory = computed<SeriesPoint[]>(() => {
  if (!props.accumulator) return [];
  const base: SeriesPoint[] = difficultyHistory(props.accumulator).map((pt) => ({
    epoch: pt.epoch,
    difficulty: pt.difficulty
  }));
  const live = props.liveEpochDifficulty;
  if (live && live.epoch > props.accumulator.lastEpoch) {
    // Fill any unrecorded gap epochs with null so the live tip epoch sits at the right x-coordinate
    for (let ep = props.accumulator.lastEpoch + 1; ep < live.epoch; ep++) {
      base.push({ epoch: ep, difficulty: null });
    }
    base.push({ epoch: live.epoch, difficulty: live.difficulty, isLiveHeader: true });
  }
  return base;
});

const series = computed<SeriesPoint[]>(() => {
  const hist = fullHistory.value;
  if (!hist.length) return [];
  if (mode.value === "mean") {
    return trailingDifficultyAverages(hist, span.value).slice(-range.value);
  }
  return hist.slice(-range.value);
});

const historyByEpoch = computed(() => {
  const map = new Map<number, SeriesPoint>();
  for (const pt of series.value) {
    map.set(pt.epoch, pt);
  }
  return map;
});

const futureSlots = computed(() => Math.max(5, Math.round(range.value / 10)));

const chartModel = computed(() => {
  const pts = series.value;
  const nums = pts.flatMap((p) => (p.difficulty === null ? [] : [Number(p.difficulty)]));
  if (!nums.length) return null;

  const hi = Math.max(...nums);
  const lo = Math.min(...nums);
  // Keep vertical relief expressive without anchoring at zero
  const floor = Math.max(0, lo - (hi - lo) * 0.42 - hi * 0.02);
  const ceil = hi + (hi - floor) * 0.14;
  const ySpan = Math.max(1, ceil - floor);

  const innerW = SVG_W - PAD.l - PAD.r;
  const innerH = SVG_H - PAD.t - PAD.b;
  const baseline = PAD.t + innerH;

  const firstEpoch = pts[0].epoch;
  const tipEpoch = props.currentEpoch ?? pts[pts.length - 1].epoch;
  const firstTradableEpoch = tipEpoch + MIN_LEAD;
  const lastSlotEpoch = Math.max(pts[pts.length - 1].epoch, firstTradableEpoch + futureSlots.value - 1);
  const slots = lastSlotEpoch - firstEpoch + 1;
  const bw = innerW / slots;
  const barW = Math.max(1.8, bw - Math.min(2.6, bw * 0.22));

  const xOf = (ep: number) => PAD.l + (ep - firstEpoch) * bw;
  const yOf = (val: number) => PAD.t + innerH - ((val - floor) / ySpan) * innerH;

  const bars =
    mode.value === "epoch"
      ? pts
          .filter((p): p is SeriesPoint & { difficulty: bigint } => p.difficulty !== null)
          .map((p) => {
            const x = xOf(p.epoch);
            const y = yOf(Number(p.difficulty));
            return {
              point: p,
              x,
              y,
              cx: x + barW / 2,
              h: Math.max(2, baseline - y)
            };
          })
      : [];

  let linePath = "";
  let areaPath = "";
  const linePoints: { epoch: number; x: number; y: number; difficulty: bigint; isLiveHeader?: boolean }[] = [];
  if (mode.value === "mean") {
    let segment: { x: number; y: number }[] = [];
    const flushSegment = () => {
      if (!segment.length) return;
      const d = segment.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
      linePath += (linePath ? " " : "") + d;
      if (segment.length > 1) {
        const first = segment[0];
        const last = segment[segment.length - 1];
        areaPath +=
          (areaPath ? " " : "") +
          `${d} L${last.x.toFixed(1)},${baseline.toFixed(1)} L${first.x.toFixed(1)},${baseline.toFixed(1)} Z`;
      }
      segment = [];
    };
    for (const p of pts) {
      if (p.difficulty === null) {
        flushSegment();
        continue;
      }
      const x = xOf(p.epoch) + barW / 2;
      const y = yOf(Number(p.difficulty));
      segment.push({ x, y });
      linePoints.push({
        epoch: p.epoch,
        x,
        y,
        difficulty: p.difficulty,
        isLiveHeader: p.isLiveHeader
      });
    }
    flushSegment();
  }

  const ticks = FRACTIONS.map((f) => {
    const val = floor + ySpan * f;
    return {
      y: yOf(val),
      label: formatDifficulty(BigInt(Math.round(val)), 1)
    };
  });

  const labelStep = Math.max(1, Math.ceil(slots / 7));
  const xLabels: { epoch: number; x: number; label: string }[] = [];
  for (let i = 0; i < slots; i++) {
    if ((slots - 1 - i) % labelStep === 0) {
      const ep = firstEpoch + i;
      xLabels.push({
        epoch: ep,
        x: xOf(ep) + bw / 2,
        label: formatInteger(props.showBlocks ? epochStart(ep) : ep)
      });
    }
  }

  const bandX = xOf(firstTradableEpoch);
  const bandEnd = PAD.l + innerW;
  const meanVal = nums.reduce((a, b) => a + b, 0) / nums.length;

  return {
    firstEpoch,
    lastSlotEpoch,
    tipEpoch,
    firstTradableEpoch,
    slots,
    bw,
    barW,
    baseline,
    innerW,
    innerH,
    xOf,
    yOf,
    bars,
    linePath,
    areaPath,
    linePoints,
    ticks,
    xLabels,
    bandX,
    bandEnd,
    lo,
    hi,
    meanVal
  };
});

function onSvgMove(ev: PointerEvent) {
  const m = chartModel.value;
  const svg = svgRef.value;
  if (!m || !svg) return;
  const rect = svg.getBoundingClientRect();
  if (rect.width <= 0) return;
  const vx = ((ev.clientX - rect.left) / rect.width) * SVG_W;
  const idx = Math.floor((vx - PAD.l) / m.bw);
  if (idx >= 0 && idx < m.slots) {
    hoveredEpoch.value = m.firstEpoch + idx;
  } else {
    hoveredEpoch.value = null;
  }
}

function onSvgClick() {
  const m = chartModel.value;
  if (!m || hoveredEpoch.value === null) return;
  if (hoveredEpoch.value >= m.firstTradableEpoch) {
    emit("pick-start", hoveredEpoch.value);
  }
}

const hoveredPoint = computed(() =>
  hoveredEpoch.value === null ? null : historyByEpoch.value.get(hoveredEpoch.value) ?? null
);

const prevHoveredPoint = computed(() =>
  hoveredEpoch.value === null ? null : historyByEpoch.value.get(hoveredEpoch.value - 1) ?? null
);

const hoveredMove = computed(() => {
  const cur = hoveredPoint.value?.difficulty;
  const prev = prevHoveredPoint.value?.difficulty;
  if (cur == null || prev == null) return null;
  return difficultyMove(cur, prev);
});

const hoveredLinePoint = computed(() => {
  if (mode.value !== "mean" || hoveredEpoch.value === null || !chartModel.value) return null;
  return chartModel.value.linePoints.find((p) => p.epoch === hoveredEpoch.value) ?? null;
});

const hoverCursorX = computed(() => {
  const m = chartModel.value;
  if (!m || hoveredEpoch.value === null) return null;
  return m.xOf(hoveredEpoch.value) + m.bw / 2;
});

const tooltipLeft = computed(() => {
  const cx = hoverCursorX.value;
  if (cx === null) return "50%";
  const pct = (cx / SVG_W) * 100;
  return `min(${Math.min(73, Math.max(4, pct - 11))}%, calc(100% - 192px))`;
});

const isHoveringTradableFuture = computed(
  () =>
    hoveredEpoch.value !== null &&
    chartModel.value !== null &&
    hoveredEpoch.value >= chartModel.value.firstTradableEpoch
);

const latestSummaryPoint = computed(() => {
  const pts = series.value;
  for (let i = pts.length - 1; i >= 0; i--) {
    if (pts[i].difficulty !== null) return pts[i];
  }
  return null;
});
</script>

<template>
  <section
    class="sf-terminal-plate overflow-hidden rounded-[22px] rounded-tl-[6px]"
    aria-labelledby="difficulty-heading"
  >
    <!-- Panel Header -->
    <div class="sf-panel-head flex flex-wrap items-center justify-between gap-x-2.5 gap-y-1.5 px-3.5 py-1.5">
      <div>
        <div
          class="sr-only"
        >
          Ergo Autolykos2 · 128-Block Epochs
        </div>
        <h2 id="difficulty-heading" class="sf-display text-[16px] font-bold text-[color:var(--sf-ink)]">
          Difficulty by {{ showBlocks ? "Block Range" : "Epoch" }}
        </h2>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <!-- Mode Toggle -->
        <div class="sf-seg" role="group" aria-label="Difficulty chart view">
          <button
            type="button"
            class="sf-seg-btn px-2 py-0.5 text-[10.5px]"
            :class="mode === 'epoch' ? 'is-active tone-cobalt' : ''"
            :aria-pressed="mode === 'epoch'"
            @click="mode = 'epoch'"
          >
            <span class="h-2 w-2 rounded-full bg-[color:var(--sf-cobalt)]" aria-hidden="true" />
            <span>Per epoch</span>
          </button>
          <button
            type="button"
            class="sf-seg-btn px-2.5 py-1 text-[11px]"
            :class="mode === 'mean' ? 'is-active tone-bid' : ''"
            :aria-pressed="mode === 'mean'"
            @click="mode = 'mean'"
          >
            <span class="h-2 w-2 rounded-full bg-[color:var(--sf-bid)]" aria-hidden="true" />
            <span>Moving average</span>
          </button>
        </div>

        <!-- Depth Range Selector -->
        <div class="sf-seg" role="group" aria-label="Difficulty chart depth in epochs">
          <button
            v-for="count in DEPTHS"
            :key="count"
            type="button"
            class="sf-seg-btn sf-mono px-1.5 py-0.5 text-[10.5px]"
            :class="range === count ? 'is-active tone-cobalt' : ''"
            :aria-pressed="range === count"
            @click="range = count"
          >
            {{ count }}
          </button>
        </div>
      </div>
    </div>

    <!-- Moving Average Window Sub-bar -->
    <transition name="sf-swap">
      <div
        v-if="mode === 'mean'"
        class="flex flex-wrap items-center justify-between gap-1.5 border-b border-[color:var(--sf-line)] bg-[color:var(--sf-well-soft)]/50 px-3.5 py-1.5"
      >
        <div class="flex flex-wrap items-center gap-2">
          <span
            class="sf-mono text-[10px] font-semibold uppercase tracking-[0.09em] text-[color:var(--sf-muted)]"
          >
            Trailing window
          </span>
          <div class="sf-seg" role="group" aria-label="Moving average window in epochs">
            <button
              v-for="win in WINDOWS"
              :key="win"
              type="button"
              class="sf-seg-btn sf-mono px-2 py-0.5 text-[11px]"
              :class="span === win ? 'is-active tone-bid' : ''"
              :aria-pressed="span === win"
              @click="span = win"
            >
              {{ win }}
            </button>
          </div>
        </div>
        <span class="sf-mono text-[11px] text-[color:var(--sf-muted)]">
          {{ formatEpochsCount(span, showBlocks) }} · ~{{ formatSpanBlocks(span * EPOCH_LENGTH) }}
        </span>
      </div>
    </transition>

    <!-- Chart Body -->
    <div v-if="chartModel" class="p-2">
      <!-- Top Telemetry Bar -->
      <div class="mb-1.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-[11px]">
        <div class="sf-mono flex flex-wrap items-center gap-x-3 gap-y-1 text-[color:var(--sf-muted)]">
          <span v-if="latestSummaryPoint && latestSummaryPoint.difficulty !== null">
            Latest:
            <strong class="font-semibold text-[color:var(--sf-ink)]">
              {{ formatDifficulty(latestSummaryPoint.difficulty, 2) }}
            </strong>
          </span>
          <span>
            Range:
            <strong class="font-semibold text-[color:var(--sf-ink-2)]">
              {{ formatDifficulty(chartModel.lo, 2) }} – {{ formatDifficulty(chartModel.hi, 2) }}
            </strong>
          </span>
          <span>
            Mean:
            <strong class="font-semibold text-[color:var(--sf-ink-2)]">
              {{ formatDifficulty(chartModel.meanVal, 2) }}
            </strong>
          </span>
        </div>
        <span class="sf-mono text-[10.5px] text-[color:var(--sf-bid)]">
          Select a shaded epoch to set your offer start
        </span>
      </div>

      <!-- Recessed SVG Stage -->
      <div
        class="sf-dock-well relative overflow-hidden rounded-xl border border-[color:var(--sf-line)] p-1"
        @pointerleave="hoveredEpoch = null"
      >
        <svg
          ref="svgRef"
          :viewBox="`0 0 ${SVG_W} ${SVG_H}`"
          class="block h-auto w-full select-none"
          :class="isHoveringTradableFuture ? 'cursor-pointer' : 'cursor-crosshair'"
          role="img"
          :aria-label="
            mode === 'mean'
              ? `${span}-epoch moving average difficulty ranged from ${formatDifficulty(chartModel.lo)} to ${formatDifficulty(chartModel.hi)}`
              : `Recorded epoch difficulty ranged from ${formatDifficulty(chartModel.lo)} to ${formatDifficulty(chartModel.hi)}`
          "
          @pointermove="onSvgMove"
          @click="onSvgClick"
        >
          <defs>
            <linearGradient id="dfBarGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="var(--sf-cobalt)" stop-opacity="0.92" />
              <stop offset="100%" stop-color="var(--sf-cobalt)" stop-opacity="0.22" />
            </linearGradient>
            <linearGradient id="dfLiveBarGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="var(--sf-bid)" stop-opacity="0.7" />
              <stop offset="100%" stop-color="var(--sf-bid)" stop-opacity="0.14" />
            </linearGradient>
            <linearGradient id="dfMeanAreaGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="var(--sf-bid)" stop-opacity="0.26" />
              <stop offset="100%" stop-color="var(--sf-bid)" stop-opacity="0.01" />
            </linearGradient>
            <pattern
              id="dfFutureHatch"
              width="7"
              height="7"
              patternUnits="userSpaceOnUse"
              patternTransform="rotate(45)"
            >
              <line
                x1="0"
                y1="0"
                x2="0"
                y2="7"
                stroke="var(--sf-bid)"
                stroke-opacity="0.18"
                stroke-width="2"
              />
            </pattern>
          </defs>

          <!-- Horizontal Gridlines + Y-Axis -->
          <g v-for="t in chartModel.ticks" :key="t.y">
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
              :y="t.y + 3.2"
              text-anchor="end"
              fill="var(--sf-muted)"
              font-size="10"
              class="sf-mono"
            >
              {{ t.label }}
            </text>
          </g>

          <!-- Future Tradable Window Zone ("windows start here") -->
          <g v-if="chartModel.bandX < chartModel.bandEnd">
            <rect
              :x="chartModel.bandX"
              :y="PAD.t"
              :width="chartModel.bandEnd - chartModel.bandX"
              :height="chartModel.baseline - PAD.t"
              fill="url(#dfFutureHatch)"
              rx="3"
            />
            <line
              :x1="chartModel.bandX"
              :y1="PAD.t"
              :x2="chartModel.bandX"
              :y2="chartModel.baseline"
              stroke="var(--sf-bid)"
              stroke-opacity="0.6"
              stroke-width="1.2"
              stroke-dasharray="4 3"
            />
            <text
              :x="chartModel.bandX + 6"
              :y="PAD.t + 12"
              fill="var(--sf-bid)"
              font-size="9.5"
              font-weight="600"
              class="sf-mono"
            >
              <tspan :x="chartModel.bandX + 6">windows</tspan>
              <tspan :x="chartModel.bandX + 6" dy="11">start here</tspan>
            </text>
          </g>

          <!-- Per-Epoch Bars -->
          <g v-if="mode === 'epoch'">
            <rect
              v-for="bar in chartModel.bars"
              :key="bar.point.epoch"
              :x="bar.x"
              :y="bar.y"
              :width="chartModel.barW"
              :height="bar.h"
              :rx="Math.min(2.5, chartModel.barW / 2)"
              :fill="bar.point.isLiveHeader ? 'url(#dfLiveBarGrad)' : 'url(#dfBarGrad)'"
              :stroke="bar.point.isLiveHeader ? 'var(--sf-bid)' : 'none'"
              :stroke-width="bar.point.isLiveHeader ? 1 : 0"
              :stroke-dasharray="bar.point.isLiveHeader ? '2 2' : undefined"
              :opacity="
                hoveredEpoch === null || hoveredEpoch === bar.point.epoch ? 1 : 0.45
              "
              class="bar-rect"
            />
          </g>

          <!-- Moving Average Area & Line -->
          <g v-else>
            <path v-if="chartModel.areaPath" :d="chartModel.areaPath" fill="url(#dfMeanAreaGrad)" />
            <path
              v-if="chartModel.linePath"
              :d="chartModel.linePath"
              fill="none"
              stroke="var(--sf-bid)"
              stroke-width="2.2"
              stroke-linejoin="round"
              stroke-linecap="round"
              class="sf-draw"
            />
          </g>

          <!-- Hover Vertical Guide + Active Point Halo -->
          <line
            v-if="hoverCursorX !== null"
            :x1="hoverCursorX"
            :x2="hoverCursorX"
            :y1="PAD.t"
            :y2="chartModel.baseline"
            :stroke="isHoveringTradableFuture ? 'var(--sf-bid)' : 'var(--sf-cobalt)'"
            stroke-opacity="0.55"
            stroke-width="1"
            stroke-dasharray="3 3"
          />

          <g v-if="hoveredLinePoint">
            <circle
              :cx="hoveredLinePoint.x"
              :cy="hoveredLinePoint.y"
              r="7.5"
              fill="var(--sf-bid)"
              fill-opacity="0.22"
            />
            <circle
              :cx="hoveredLinePoint.x"
              :cy="hoveredLinePoint.y"
              r="3.8"
              fill="var(--sf-bid)"
              stroke="var(--sf-card)"
              stroke-width="1.6"
            />
          </g>

          <!-- Baseline & X-Axis Labels -->
          <line
            :x1="PAD.l"
            :x2="SVG_W - PAD.r"
            :y1="chartModel.baseline"
            :y2="chartModel.baseline"
            stroke="var(--sf-line-strong)"
          />
          <text
            v-for="xl in chartModel.xLabels"
            :key="xl.epoch"
            :x="xl.x"
            :y="SVG_H - 9"
            text-anchor="middle"
            fill="var(--sf-muted)"
            font-size="10"
            class="sf-mono"
          >
            {{ xl.label }}
          </text>
        </svg>

        <!-- Frosted Floating Tooltip -->
        <transition name="sf-pop">
          <div
            v-if="hoveredEpoch !== null"
            class="sf-popover pointer-events-none absolute top-3 z-20 min-w-[184px] rounded-xl px-3 py-2 text-[11px]"
            :style="{ left: tooltipLeft }"
          >
            <div class="sf-mono flex items-center justify-between gap-2 font-semibold text-[color:var(--sf-ink)]">
              <span>
                {{
                  showBlocks
                    ? `Blocks ${formatInteger(epochStart(hoveredEpoch))}–${formatInteger(epochEnd(hoveredEpoch))}`
                    : `Epoch ${formatInteger(hoveredEpoch)}`
                }}
              </span>
              <span
                v-if="hoveredEpoch === chartModel.tipEpoch"
                class="rounded bg-[color:var(--sf-bid-soft)] px-1 py-[1px] text-[9px] uppercase text-[color:var(--sf-bid)]"
              >
                Now
              </span>
            </div>

            <template v-if="hoveredPoint && hoveredPoint.difficulty !== null">
              <div class="sf-mono mt-1.5 flex items-center justify-between gap-3">
                <span class="flex items-center gap-1.5 text-[color:var(--sf-muted)]">
                  <span
                    class="h-2 w-2 rounded-full"
                    :class="
                      mode === 'mean' || hoveredPoint.isLiveHeader
                        ? 'bg-[color:var(--sf-bid)]'
                        : 'bg-[color:var(--sf-cobalt)]'
                    "
                  />
                  <span>{{ mode === "mean" ? `${span}-ep mean` : "Difficulty" }}</span>
                </span>
                <strong class="font-bold text-[color:var(--sf-ink)]">
                  {{ formatDifficulty(hoveredPoint.difficulty, 2) }}
                </strong>
              </div>
              <div
                v-if="hoveredMove !== null"
                class="sf-mono mt-1 flex items-center justify-between gap-3"
              >
                <span class="text-[color:var(--sf-muted)]">vs prior epoch</span>
                <span
                  class="font-semibold"
                  :class="
                    hoveredMove >= 0
                      ? 'text-[color:var(--sf-bid)]'
                      : 'text-[color:var(--sf-ask)]'
                  "
                >
                  {{ formatMove(hoveredMove, 2) }}
                </span>
              </div>
              <div
                v-if="hoveredPoint.isLiveHeader"
                class="mt-1 text-[10px] text-[color:var(--sf-dim)]"
              >
                From live tip header (not yet recorded)
              </div>
            </template>

            <template v-else-if="isHoveringTradableFuture">
              <div class="mt-1.5 font-medium text-[color:var(--sf-bid)]">
                Tradable window start
              </div>
              <div class="mt-0.5 text-[10.5px] text-[color:var(--sf-muted)]">
                Click to create an offer starting here
              </div>
            </template>

            <template v-else>
              <div class="mt-1 text-[10.5px] text-[color:var(--sf-muted)]">
                {{
                  hoveredEpoch > chartModel.tipEpoch
                    ? "Lead buffer — too soon for a window"
                    : mode === "mean"
                      ? `Needs ${span} recorded epochs before it`
                      : "Not recorded in the accumulator yet"
                }}
              </div>
            </template>
          </div>
        </transition>
      </div>

    </div>

    <div v-else class="px-4 py-7 text-center text-[12.5px] text-[color:var(--sf-muted)]">
      {{
        !accumulator
          ? unavailable
            ? "Difficulty history unavailable."
            : "Syncing the difficulty accumulator…"
          : `No complete ${span}-epoch moving average window in the selected range.`
      }}
    </div>
  </section>
</template>

<style scoped>
.bar-rect {
  transition:
    opacity 0.16s var(--sf-ease),
    height 0.42s var(--sf-ease),
    y 0.42s var(--sf-ease);
}
</style>
