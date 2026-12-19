<script setup lang="ts">
import { ChevronDownIcon } from "@zhuowenli/vue-feather-icons";
import { computed, onMounted, onUnmounted, ref, useId, watch } from "vue";
import {
  difficultyMove,
  epochStart,
  formatDifficulty,
  formatEpochsCount,
  formatInteger,
  formatMove,
  formatSpanBlocks,
  formatWindow,
  nextEstimateConfidence
} from "../forwardFormat";
import {
  type DifficultyPoint,
  EPOCH_LENGTH,
  epochOf,
  type ForwardWindow,
  MAX_WINDOW,
  trailingDifficultyAverages,
  windowEnd
} from "@/services/lithos/forwards";
import type { NextDifficulty } from "@/services/lithos/nextDifficulty";

const props = withDefaults(
  defineProps<{
    history: DifficultyPoint[];
    averages: DifficultyPoint[];
    span: number;
    window?: ForwardWindow;
    long?: boolean;
    height?: number;
    next: NextDifficulty | null;
    estimating: boolean;
    unavailable: boolean;
    strike: bigint | null;
  }>(),
  {
    window: undefined,
    long: true,
    height: undefined
  }
);
const blocks = defineModel<boolean>("blocks", { required: true });
const range = ref(64);
const showAverage = ref(true);
const chart = ref<HTMLElement>();
const width = ref(760);
const cursor = ref<number | "window" | null>(null);
const id = useId();
const drawKey = computed(() => `${range.value}-${props.span}-${props.window?.start ?? 0}`);
const drawMs = computed(() => {
  const len = Math.max(1, Math.min(MAX_WINDOW, Number.isFinite(props.span) ? props.span : 1));
  return Math.round(680 + Math.min(620, Math.sqrt(len - 1) * 56));
});
const epoch = computed(() => (props.height ? epochOf(props.height) : null));
const mined = computed(() =>
  props.height && epoch.value !== null ? props.height - epoch.value * EPOCH_LENGTH : 0
);
const left = computed(() => EPOCH_LENGTH - mined.value);
const confidence = computed(() => (props.next ? nextEstimateConfidence(props.next) : null));
const current = computed(() => props.history.at(-1)?.difficulty ?? null);
const change = computed(() => {
  const prev = props.history.at(-2)?.difficulty;
  return prev && current.value ? difficultyMove(current.value, prev) : null;
});
const nextMove = computed(() =>
  props.next && current.value ? difficultyMove(props.next.difficulty, current.value) : null
);
const mean = computed(() => props.averages.at(-1)?.difficulty);
const nextMean = computed<bigint | null>(() => {
  const projected = props.next;
  if (!projected || !Number.isInteger(props.span) || props.span <= 1 || props.span > MAX_WINDOW) {
    return null;
  }
  const need = props.span - 1;
  if (props.history.length < need) return null;
  const tail = props.history.slice(-need);
  if (tail.at(-1)?.epoch !== projected.epoch - 1) return null;
  return (
    trailingDifficultyAverages(
      [...tail, { epoch: projected.epoch, difficulty: projected.difficulty }],
      props.span
    ).at(-1)?.difficulty ?? null
  );
});
const data = computed(() =>
  props.history
    .map((p, i) => ({ ...p, mean: props.averages[i]?.difficulty ?? null }))
    .slice(-range.value)
);
watch([range, epoch, () => !!props.next, () => props.window?.start, () => props.window?.length], () => {
  cursor.value = null;
});
let observer: ResizeObserver;
onMounted(() => {
  observer = new ResizeObserver(([entry]) => {
    if (entry.contentRect.width) width.value = entry.contentRect.width;
  });
  observer.observe(chart.value!);
});
onUnmounted(() => observer.disconnect());

function coordLabel(ep: number) {
  return formatInteger(blocks.value ? epochStart(ep) : ep);
}

const plot = computed(() => {
  const rows = data.value;
  const values = rows
    .flatMap((p) => [p.difficulty, showAverage.value ? p.mean : null])
    .filter((v): v is bigint => v !== null)
    .map(Number);
  if (values.length < 2 || rows.length < 2) return null;
  if (props.next) {
    values.push(Number(props.next.difficulty));
    if (showAverage.value && nextMean.value !== null) {
      values.push(Number(nextMean.value));
    }
  }
  const hi = Math.max(...values),
    lo = Math.min(...values);
  const h = width.value < 500 ? 164 : width.value < 720 ? 184 : 204;
  const base = h - 26;
  const min = Math.max(0, lo - Math.max((hi - lo) * 0.1, hi * 0.006));
  const max = hi + Math.max((hi - lo) * 0.1, hi * 0.006);
  const end = width.value - 55;
  const start = 6;
  const plotW = Math.max(1, end - start);
  const histSteps = Math.max(1, rows.length - 1);
  const lastEpoch = rows[rows.length - 1].epoch;
  const w = props.window;
  const validWindow =
    w != null &&
    Number.isInteger(w.start) &&
    Number.isInteger(w.length) &&
    w.length >= 1 &&
    w.length <= MAX_WINDOW &&
    w.start > lastEpoch;
  const futureSpan = validWindow ? w.start + w.length - lastEpoch : props.next ? 1 : 0;
  let dxHist: number;
  let dxFuture: number;
  let histW: number;
  if (futureSpan === 0) {
    histW = plotW;
    dxHist = histW / histSteps;
    dxFuture = dxHist;
  } else if (futureSpan <= histSteps * 0.75) {
    dxHist = plotW / (histSteps + futureSpan);
    dxFuture = dxHist;
    histW = histSteps * dxHist;
  } else {
    histW = plotW * 0.58;
    dxHist = histW / histSteps;
    dxFuture = (plotW - histW) / futureSpan;
  }
  const lastX = start + histW;
  const x = (i: number) => start + i * dxHist;
  const xEpoch = (ep: number) =>
    ep <= lastEpoch ? lastX - (lastEpoch - ep) * dxHist : lastX + (ep - lastEpoch) * dxFuture;
  const nextX = xEpoch(lastEpoch + 1);
  const y = (d: bigint) => 9 + ((base - 9) * (max - Number(d))) / (max - min);
  const ticks = Array.from({ length: 5 }, (_, i) => ({
    y: 9 + ((base - 9) * i) / 4,
    value: formatDifficulty(max - ((max - min) * i) / 4, 2)
  }));
  const contractBand = validWindow
    ? (() => {
        const rawX1 = xEpoch(w.start);
        const rawX2 = xEpoch(w.start + w.length);
        const bandW = Math.max(6, rawX2 - rawX1);
        const x1 = Math.min(rawX1, end - bandW);
        const x2 = x1 + bandW;
        return {
          start: w.start,
          end: windowEnd(w),
          length: w.length,
          x1,
          x2,
          width: bandW,
          mid: (x1 + x2) / 2
        };
      })()
    : null;
  const minGap = blocks.value ? 102 : 76;
  const histCount = Math.max(2, Math.min(6, Math.floor(histW / minGap) + 1));
  const labels: { x: number; label: string; align: "start" | "middle" | "end"; future?: boolean }[] =
    Array.from({ length: histCount }, (_, i) => {
      const at = Math.round(((rows.length - 1) * i) / (histCount - 1));
      const align = i === 0 ? "start" : i === histCount - 1 && !contractBand ? "end" : "middle";
      return { x: x(at), label: coordLabel(rows[at].epoch), align };
    });
  if (contractBand) {
    while (labels.length > 1 && contractBand.x1 - labels[labels.length - 1].x < minGap * 0.65) {
      labels.pop();
    }
    const showEndTick = contractBand.x2 - contractBand.x1 >= minGap * 0.85;
    labels.push({
      x: showEndTick ? contractBand.x1 : contractBand.x2,
      label: coordLabel(contractBand.start),
      align: showEndTick ? "start" : "end",
      future: true
    });
    if (showEndTick) {
      labels.push({
        x: contractBand.x2,
        label: coordLabel(contractBand.end),
        align: "end",
        future: true
      });
    }
  }
  // Never join a line or shade an area across missing epoch records.
  function paths(key: "difficulty" | "mean") {
    const segments: { line: string; area: string }[] = [];
    let line = "",
      first = 0;
    for (let i = 0; i < rows.length; i++) {
      const d = rows[i][key];
      if (d === null) continue;
      if (!line) first = i;
      line += (line ? " L" : "M") + x(i).toFixed(2) + "," + y(d).toFixed(2);
      if (rows[i + 1]?.[key] == null) {
        segments.push({ line, area: line + ` L${x(i)},${base} L${x(first)},${base} Z` });
        line = "";
      }
    }
    return segments;
  }
  const strike = props.strike;
  const strikeY = strike && Number(strike) >= min && Number(strike) <= max ? y(strike) : null;
  const bandAnchorY = strike ? Math.max(9, Math.min(base, y(strike))) : null;
  return {
    h,
    base,
    start,
    end,
    dxHist,
    dxFuture,
    x,
    nextX,
    y,
    ticks,
    labels,
    last: lastX,
    window: contractBand,
    difficulty: paths("difficulty"),
    averages: paths("mean"),
    strikeY,
    bandAnchorY
  };
});

const lastIndex = computed(() => data.value.length - (props.next ? 0 : 1));
const focus = computed(() => {
  if (cursor.value === null || !plot.value) return;
  if (cursor.value === "window") {
    const band = plot.value.window;
    if (!band) return;
    const cardWidth = 186;
    return {
      isWindow: true as const,
      isNext: false as const,
      window: band,
      x: band.mid,
      left: Math.max(
        0,
        Math.min(
          width.value - cardWidth,
          band.mid > width.value / 2 ? band.x1 - cardWidth - 10 : band.x2 + 10
        )
      )
    };
  }
  const isNext = cursor.value === data.value.length;
  const row =
    isNext && props.next
      ? { ...props.next, mean: nextMean.value }
      : data.value[cursor.value];
  if (!row) return;
  const x = isNext ? plot.value.nextX : plot.value.x(cursor.value);
  const cardWidth = isNext ? 196 : 168;
  return {
    ...row,
    isWindow: false as const,
    isNext,
    x,
    left: Math.max(
      0,
      Math.min(width.value - cardWidth, x > width.value / 2 ? x - cardWidth - 10 : x + 12)
    )
  };
});
function inspect(e: PointerEvent) {
  if (!plot.value || !chart.value) return;
  const px = e.clientX - chart.value.getBoundingClientRect().left;
  const p = plot.value;
  if (p.window && px >= p.window.x1 - 4) {
    if (props.next && Math.abs(px - p.nextX) < Math.abs(px - p.window.x1)) {
      cursor.value = data.value.length;
    } else {
      cursor.value = "window";
    }
    return;
  }
  if (px > p.last + p.dxHist * 0.5) {
    if (props.next) {
      cursor.value = data.value.length;
    } else if (p.window) {
      cursor.value = "window";
    } else {
      cursor.value = data.value.length - 1;
    }
    return;
  }
  cursor.value = Math.max(
    0,
    Math.min(data.value.length - 1, Math.round((px - p.start) / p.dxHist))
  );
}
function step(direction: number) {
  const hasWin = !!plot.value?.window;
  if (cursor.value === "window") {
    cursor.value = direction < 0 ? lastIndex.value : "window";
    return;
  }
  const currentIdx = cursor.value ?? data.value.length - 1;
  const nextIdx = currentIdx + direction;
  if (hasWin && nextIdx > lastIndex.value) {
    cursor.value = "window";
    return;
  }
  cursor.value = Math.max(0, Math.min(lastIndex.value, nextIdx));
}
</script>

<template>
  <section class="df-surface chart-card" aria-label="Ergo mining difficulty">
    <div class="quotes">
      <div>
        <h2 class="label-sm">Current difficulty</h2>
        <div class="price">
          <strong class="sf-serif">{{ current ? formatDifficulty(current, 3) : "—" }}</strong>
          <span
            v-if="change !== null"
            :class="change >= 0 ? 'up' : 'down'"
            title="Change from the last epoch"
            >{{ formatMove(change, 2) }}</span
          >
        </div>
      </div>
      <div class="forecast">
        <div class="label-sm">
          <i class="diamond" /> Next epoch {{ next?.exact ? "· final" : "est." }}
        </div>
        <div v-if="next" class="price">
          <strong class="sf-serif">{{ formatDifficulty(next.difficulty, 3) }}</strong>
          <span
            v-if="nextMove !== null"
            :class="nextMove >= 0 ? 'up' : 'down'"
            title="Change from current difficulty"
            >{{ formatMove(nextMove, 2) }}</span
          >
        </div>
        <div v-else class="pending">
          {{ !unavailable && (estimating || !height) ? "Estimating…" : "Unavailable" }}
        </div>
      </div>
      <div class="clock">
        <svg viewBox="0 0 46 46" aria-hidden="true">
          <circle cx="23" cy="23" r="19" stroke="var(--sf-well)" stroke-width="4" />
          <circle
            class="arc"
            cx="23"
            cy="23"
            r="19"
            pathLength="128"
            :stroke-dasharray="`${mined} 128`"
            stroke="var(--sf-cobalt)"
            stroke-width="4"
            stroke-linecap="round"
            transform="rotate(-90 23 23)"
          />
          <path
            d="M23 13v10l7 4"
            stroke="var(--sf-muted)"
            stroke-width="1.8"
            stroke-linecap="round"
          />
        </svg>
        <div>
          <strong>Epoch {{ epoch === null ? "—" : formatInteger(epoch) }}</strong>
          <span v-if="height">{{
            left
              ? `${left} block${left === 1 ? "" : "s"} left · ~${formatSpanBlocks(left)}`
              : "Retarget on next block"
          }}</span>
          <span v-else>Awaiting chain</span>
        </div>
      </div>
    </div>

    <div class="tools">
      <div class="legend">
        <span><i /> Difficulty</span>
        <button
          v-if="span > 1 && averages.length"
          type="button"
          :aria-pressed="showAverage"
          :title="`Trailing ${span}-epoch moving average. Change the contract length to adjust it.`"
          @click="showAverage = !showAverage"
        >
          <i /> MA {{ span }}
          <b v-if="showAverage">{{ mean ? formatDifficulty(mean, 2) : "—" }}</b>
          <span
            v-if="showAverage && nextMean !== null"
            class="ma-next"
            :title="
              next?.exact
                ? `Next epoch final MA ${span}`
                : `Estimated next epoch MA ${span} incorporating next difficulty estimate`
            "
            >→ {{ formatDifficulty(nextMean, 2) }}</span
          >
        </button>
        <span v-if="plot?.strikeY != null" class="strike-key"><i /> Strike</span>
        <span
          v-if="plot?.window"
          class="window-key"
          :class="long ? 'is-long' : 'is-short'"
        ><i /> Contract</span>
      </div>
      <div class="ranges" role="group" aria-label="History in epochs">
        <button
          v-for="n in [16, 32, 64, 128]"
          :key="n"
          type="button"
          :aria-pressed="range === n"
          :aria-label="`Last ${n} epochs`"
          @click="range = n"
        >
          {{ n }}
        </button>
      </div>
    </div>
    <div
      ref="chart"
      class="chart"
      :tabindex="plot ? 0 : undefined"
      role="group"
      aria-label="Difficulty history. Use the arrow keys to inspect epochs."
      @pointermove="inspect"
      @pointerdown="inspect"
      @pointerleave="cursor = null"
      @blur="cursor = null"
      @keydown.left.prevent="step(-1)"
      @keydown.right.prevent="step(1)"
      @keydown.esc="cursor = null"
    >
      <svg v-if="plot" :viewBox="`0 0 ${width} ${plot.h}`" class="series" aria-hidden="true">
        <defs>
          <linearGradient :id="id + '-fill'" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stop-color="var(--sf-cobalt)" stop-opacity=".33" />
            <stop offset="1" stop-color="var(--sf-cobalt)" stop-opacity=".012" />
          </linearGradient>
          <linearGradient :id="id + '-win-long'" x1="0" y1="1" x2="0" y2="0">
            <stop offset="0%" stop-color="var(--sf-bid)" stop-opacity=".34" />
            <stop offset="45%" stop-color="var(--sf-bid)" stop-opacity=".11" />
            <stop offset="100%" stop-color="var(--sf-bid)" stop-opacity="0" />
          </linearGradient>
          <linearGradient :id="id + '-win-short'" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="var(--sf-ask)" stop-opacity=".34" />
            <stop offset="45%" stop-color="var(--sf-ask)" stop-opacity=".11" />
            <stop offset="100%" stop-color="var(--sf-ask)" stop-opacity="0" />
          </linearGradient>
        </defs>
        <g v-for="tick in plot.ticks" :key="tick.y">
          <line
            :x1="plot.start"
            :x2="plot.end"
            :y1="tick.y"
            :y2="tick.y"
            stroke="var(--sf-line)"
            stroke-dasharray="3 4"
          />
          <text :x="width - 1" :y="tick.y + 4" text-anchor="end">{{ tick.value }}</text>
        </g>
        <g v-for="(tick, i) in plot.labels" :key="`${tick.label}-${i}`">
          <line :x1="tick.x" :x2="tick.x" y1="9" :y2="plot.base" stroke="var(--sf-grid)" />
          <text
            :x="tick.x"
            :y="plot.h - 5"
            :text-anchor="tick.align"
            :class="{ 'future-tick': tick.future }"
          >
            {{ tick.label }}
          </text>
        </g>
        <g :key="drawKey" class="draw" :style="{ '--draw-ms': `${drawMs}ms` }">
          <g v-if="plot.window" class="future-window" :class="long ? 'is-long' : 'is-short'">
            <line
              :x1="plot.last"
              :x2="plot.last"
              y1="9"
              :y2="plot.base"
              stroke="var(--sf-line-strong)"
              stroke-dasharray="2 3"
              opacity="0.65"
            />
            <template v-if="plot.bandAnchorY !== null">
              <rect
                class="window-fill window-fill-long"
                :x="plot.window.x1"
                y="9"
                :width="plot.window.width"
                :height="Math.max(0, plot.bandAnchorY - 9)"
                :fill="`url(#${id}-win-long)`"
              />
              <rect
                class="window-fill window-fill-short"
                :x="plot.window.x1"
                :y="plot.bandAnchorY"
                :width="plot.window.width"
                :height="Math.max(0, plot.base - plot.bandAnchorY)"
                :fill="`url(#${id}-win-short)`"
              />
            </template>
            <line
              class="window-edge"
              :x1="plot.window.x1"
              :x2="plot.window.x1"
              y1="9"
              :y2="plot.base"
              stroke-dasharray="2 3"
            />
            <line
              class="window-edge"
              :x1="plot.window.x2"
              :x2="plot.window.x2"
              y1="9"
              :y2="plot.base"
              stroke-dasharray="2 3"
            />
            <text
              v-if="plot.window.width >= 60"
              class="window-tag"
              :x="plot.window.mid"
              :y="plot.strikeY !== null && plot.strikeY < 48 ? plot.base - 8 : 20"
              text-anchor="middle"
            >
              {{ long ? "Long" : "Short" }} · {{ formatEpochsCount(plot.window.length, blocks, true) }}
            </text>
          </g>
          <g v-for="(segment, i) in plot.difficulty" :key="i">
            <path :d="segment.area" :fill="`url(#${id}-fill)`" />
            <path :d="segment.line" stroke="var(--sf-cobalt)" stroke-width="2.2" />
          </g>
          <g v-if="showAverage && span > 1">
            <path
              v-for="(segment, i) in plot.averages"
              :key="i"
              :d="segment.line"
              stroke="var(--violet)"
              stroke-width="1.9"
            />
          </g>
          <line
            v-if="plot.strikeY !== null"
            class="strike-line"
            :x1="plot.start"
            :x2="plot.end"
            y1="0"
            y2="0"
            :style="{ transform: `translateY(${plot.strikeY}px)` }"
            stroke="var(--sf-muted)"
            stroke-dasharray="5 4"
          />
          <g
            v-if="plot.strikeY !== null && plot.window"
            class="window-strike"
            :class="long ? 'is-long' : 'is-short'"
            :style="{ transform: `translateY(${plot.strikeY}px)` }"
          >
            <line :x1="plot.window.x1" :x2="plot.window.x2" y1="0" y2="0" stroke-width="2" />
            <g class="zone-labels zone-labels-long">
              <text
                v-if="plot.strikeY >= 24"
                class="zone-label is-profit"
                :x="plot.window.width >= 44 ? plot.window.mid : plot.window.x2 - 2"
                y="-7"
                :text-anchor="plot.window.width >= 44 ? 'middle' : 'end'"
              >
                profit
              </text>
              <text
                v-if="plot.base - plot.strikeY >= 20"
                class="zone-label is-loss"
                :x="plot.window.width >= 44 ? plot.window.mid : plot.window.x2 - 2"
                y="13"
                :text-anchor="plot.window.width >= 44 ? 'middle' : 'end'"
              >
                loss
              </text>
            </g>
            <g class="zone-labels zone-labels-short">
              <text
                v-if="plot.strikeY >= 24"
                class="zone-label is-loss"
                :x="plot.window.width >= 44 ? plot.window.mid : plot.window.x2 - 2"
                y="-7"
                :text-anchor="plot.window.width >= 44 ? 'middle' : 'end'"
              >
                loss
              </text>
              <text
                v-if="plot.base - plot.strikeY >= 20"
                class="zone-label is-profit"
                :x="plot.window.width >= 44 ? plot.window.mid : plot.window.x2 - 2"
                y="13"
                :text-anchor="plot.window.width >= 44 ? 'middle' : 'end'"
              >
                profit
              </text>
            </g>
            <circle :cx="plot.window.x1" cy="0" r="2.5" />
            <path
              class="window-diamond"
              d="M0 -3.5L3.5 0L0 3.5L-3.5 0Z"
              :transform="`translate(${plot.window.x2} 0)`"
              :stroke="plot.window.length === 1 ? 'var(--sf-cobalt)' : 'var(--violet)'"
              stroke-width="1.5"
              fill="var(--sf-card)"
            />
          </g>
          <g v-if="current">
            <g
              v-if="showAverage && span > 1 && nextMean !== null"
              stroke="var(--violet)"
              stroke-width="1.6"
            >
              <line
                v-if="mean"
                class="forecast-link"
                :x1="plot.last"
                :y1="plot.y(mean)"
                :x2="plot.nextX"
                :y2="plot.y(nextMean)"
                stroke-dasharray="3 3"
              />
              <path
                d="M0 -4L4 0L0 4L-4 0Z"
                :transform="`translate(${plot.nextX} ${plot.y(nextMean)})`"
                fill="var(--sf-card)"
              />
            </g>
            <g v-if="next" stroke="var(--sf-cobalt)" stroke-width="1.7">
              <line
                class="forecast-link"
                :x1="plot.last"
                :y1="plot.y(current)"
                :x2="plot.nextX"
                :y2="plot.y(next.difficulty)"
                stroke-dasharray="3 3"
              />
              <path
                d="M0 -5L5 0L0 5L-5 0Z"
                :transform="`translate(${plot.nextX} ${plot.y(next.difficulty)})`"
                fill="var(--sf-card)"
              />
            </g>
            <circle
              :cx="plot.last"
              :cy="plot.y(current)"
              r="8"
              fill="var(--sf-cobalt-glow)"
              class="halo"
            />
            <circle
              :cx="plot.last"
              :cy="plot.y(current)"
              r="4"
              fill="var(--sf-cobalt)"
              stroke="var(--sf-card)"
              stroke-width="1.5"
            />
          </g>
        </g>
        <g v-if="focus && !focus.isWindow">
          <line
            :x1="focus.x"
            :x2="focus.x"
            y1="7"
            :y2="plot.base"
            stroke="var(--sf-muted)"
            stroke-dasharray="2 3"
          />
          <circle
            v-if="focus.difficulty"
            :cx="focus.x"
            :cy="plot.y(focus.difficulty)"
            r="4"
            fill="var(--sf-cobalt)"
            stroke="var(--sf-card)"
            stroke-width="2"
          />
          <circle
            v-if="showAverage && focus.mean && span > 1"
            :cx="focus.x"
            :cy="plot.y(focus.mean)"
            r="3.2"
            fill="var(--violet)"
            stroke="var(--sf-card)"
            stroke-width="1.4"
          />
        </g>
      </svg>
      <div v-else class="placeholder">
        {{ unavailable ? "Difficulty history unavailable" : "Waiting for difficulty history…" }}
      </div>
      <transition name="sf-pop">
        <div
          v-if="focus"
          role="status"
          class="cursor-card"
          :class="{ 'is-next': focus.isNext || focus.isWindow }"
          :style="{ left: focus.left + 'px' }"
        >
          <template v-if="focus.isWindow">
            <strong>{{ long ? "Long" : "Short" }} contract window</strong>
            <div>
              {{ blocks ? "Blocks" : "Epochs" }}
              <b>{{ formatWindow(focus.window, blocks) }}</b>
            </div>
            <div>
              Length
              <b>{{ formatEpochsCount(focus.window.length, blocks, true) }}</b>
            </div>
            <div v-if="strike">
              Strike
              <b>{{ formatDifficulty(strike, 3) }}</b>
            </div>
          </template>
          <template v-else>
            <strong>{{ blocks ? "Block" : "Epoch" }} {{ coordLabel(focus.epoch) }}</strong>
            <div>
              {{ focus.isNext ? (next?.exact ? "Final" : "Estimate") : "Difficulty" }}
              <b>{{ focus.difficulty ? formatDifficulty(focus.difficulty, 3) : "—" }}</b>
            </div>
            <div v-if="showAverage && span > 1 && (!focus.isNext || focus.mean !== null)">
              {{ focus.isNext ? `MA ${span} ${next?.exact ? "final" : "est."}` : `MA ${span}` }}
              <b>{{ focus.mean ? formatDifficulty(focus.mean, 3) : "—" }}</b>
            </div>
            <div v-if="focus.isNext && confidence" class="confidence-row">
              <span>Confidence</span>
              <span class="conf-pill" :class="`conf-${confidence.level}`">
                <i />{{ confidence.label }} · {{ confidence.pct }}%
              </span>
            </div>
          </template>
        </div>
      </transition>
    </div>
    <footer>
      <label>
        <select v-model="blocks" aria-label="Display units">
          <option :value="false">Epochs</option>
          <option :value="true">Blocks</option></select
        ><chevron-down-icon size="13" />
      </label>
      <span v-if="next && !next.exact">
        {{ mined < EPOCH_LENGTH * 0.9 ? "Early estimate" : "Estimated" }} · {{ mined }} of
        {{ EPOCH_LENGTH }} blocks mined
      </span>
      <span v-else-if="next"
        >Next difficulty fixed at block {{ formatInteger(next.fromHeight) }}</span
      >
      <span v-else-if="height && !estimating">Waiting for complete header data</span>
    </footer>
  </section>
</template>

<style scoped>
.chart-card {
  position: relative;
  isolation: isolate;
  overflow: hidden;
  border-radius: 8px 26px 26px 26px;
  padding: var(--inset) var(--inset) 10px;
}
.chart-card::before {
  content: "";
  position: absolute;
  inset: 0;
  z-index: -1;
  background:
    radial-gradient(ellipse at 8% -30%, var(--sf-cobalt-soft), transparent 60%),
    radial-gradient(
      ellipse at 92% 125%,
      color-mix(in srgb, var(--violet) 10%, transparent),
      transparent 60%
    );
}
.quotes,
.clock,
.tools,
.legend,
.ranges,
.price,
footer,
footer label,
.forecast .label-sm,
.legend > * {
  display: flex;
  align-items: center;
}
.quotes {
  gap: clamp(20px, 3vw, 48px);
}
.price {
  gap: 10px;
  margin-top: 5px;
  flex-wrap: wrap;
}
.price strong {
  font-size: clamp(30px, 2.65vw, 40px);
  font-weight: 560;
  line-height: 1.06;
  letter-spacing: -0.04em;
}
.forecast .label-sm {
  gap: 6px;
}
.diamond {
  width: 8px;
  height: 8px;
  border: 1.5px solid var(--sf-cobalt);
  transform: rotate(45deg);
}
.forecast .price strong {
  color: var(--sf-ink-2);
}
.price span {
  font-size: 11.5px;
  padding: 3px 6px;
  border-radius: 7px;
  font-weight: 600;
}
.up {
  color: var(--sf-bid);
  background: var(--sf-bid-soft);
}
.down {
  color: var(--sf-ask);
  background: var(--sf-ask-soft);
}
.pending {
  font-size: 14px;
  padding: 8px 0;
  color: var(--sf-muted);
}
.clock {
  gap: 10px;
  margin-left: auto;
  color: var(--sf-ink-2);
}
.clock svg {
  width: 42px;
  fill: none;
}
.clock span {
  display: block;
  font-size: 11.5px;
  color: var(--sf-muted);
}
.arc {
  transition: stroke-dasharray 0.6s var(--sf-ease);
}
.tools,
footer {
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px;
}
.tools {
  margin: 14px 0 10px;
}
.legend {
  gap: 16px;
  color: var(--sf-ink-2);
  font-size: 12px;
  font-weight: 500;
}
.legend > * {
  gap: 6px;
}
.legend i {
  height: 2.5px;
  width: 16px;
  border-radius: 4px;
  background: var(--sf-cobalt);
}
.legend button {
  min-height: 32px;
}
.legend button i {
  background: var(--violet);
}
.legend button[aria-pressed="false"] {
  opacity: 0.6;
  text-decoration: line-through;
}
.legend b {
  font-weight: 600;
  color: var(--violet);
}
.legend .ma-next {
  font-size: 11px;
  font-weight: 550;
  color: color-mix(in srgb, var(--violet) 78%, var(--sf-muted));
}
.legend .strike-key i {
  height: 0;
  border-top: 1.5px dashed var(--sf-muted);
  background: none;
}
.legend .window-key i {
  height: 10px;
  width: 12px;
  border-radius: 2px;
  transition:
    background 0.36s var(--sf-ease),
    border-color 0.36s var(--sf-ease);
}
.legend .window-key.is-long i {
  background: linear-gradient(0deg, var(--sf-bid), transparent);
  border-bottom: 1.5px solid var(--sf-bid);
}
.legend .window-key.is-short i {
  background: linear-gradient(180deg, var(--sf-ask), transparent);
  border-top: 1.5px solid var(--sf-ask);
}
.ranges {
  gap: 2px;
}
.ranges button {
  border-radius: 8px;
  font-weight: 600;
  font-size: 12px;
  color: var(--sf-muted);
  padding: 6px 10px;
}
.ranges button:hover,
.ranges button[aria-pressed="true"] {
  background: var(--sf-cobalt-soft);
  color: var(--sf-cobalt);
}
.chart {
  position: relative;
  touch-action: pan-y;
  user-select: none;
}
.series {
  display: block;
  width: 100%;
  fill: none;
  cursor: crosshair;
  stroke-linejoin: round;
  stroke-linecap: round;
  overflow: visible;
}
.series text {
  font: 11px var(--sf-font-mono);
  fill: var(--sf-muted);
}
.series text.future-tick {
  fill: var(--sf-ink-2);
}
.future-window.is-long,
.window-strike.is-long {
  --win-tone: var(--sf-bid);
}
.future-window.is-short,
.window-strike.is-short {
  --win-tone: var(--sf-ask);
}
.window-fill {
  transform-box: fill-box;
  transition:
    opacity 0.36s var(--sf-ease),
    transform 0.36s var(--sf-ease);
}
.window-fill-long {
  transform-origin: 50% 100%;
}
.window-fill-short {
  transform-origin: 50% 0%;
}
.future-window.is-long .window-fill-short,
.future-window.is-short .window-fill-long {
  opacity: 0;
  transform: scaleY(0.72);
}
.window-edge {
  stroke: var(--win-tone);
  opacity: 0.42;
  transition: stroke 0.36s var(--sf-ease);
}
.series text.window-tag {
  font: 600 10px var(--sf-font-mono);
  fill: var(--win-tone);
  opacity: 0.9;
  transition: fill 0.36s var(--sf-ease);
}
.window-strike {
  transition: transform 0.3s var(--sf-ease);
}
.window-strike line {
  stroke: var(--win-tone);
  transition: stroke 0.36s var(--sf-ease);
}
.window-strike circle {
  fill: var(--win-tone);
  transition: fill 0.36s var(--sf-ease);
}
.window-diamond {
  transition: stroke 0.28s var(--sf-ease);
}
.zone-labels {
  transition: opacity 0.36s var(--sf-ease);
}
.window-strike.is-long .zone-labels-short,
.window-strike.is-short .zone-labels-long {
  opacity: 0;
}
.series text.zone-label {
  font: 550 9.5px var(--sf-font-mono);
  letter-spacing: 0.03em;
  pointer-events: none;
}
.series text.zone-label.is-profit {
  fill: var(--win-tone);
  opacity: 0.9;
  transition: fill 0.36s var(--sf-ease);
}
.series text.zone-label.is-loss {
  fill: var(--sf-muted);
  opacity: 0.72;
}
.draw {
  animation: reveal var(--draw-ms, 700ms) var(--sf-ease) both;
}
@keyframes reveal {
  from {
    clip-path: inset(0 100% 0 0);
  }
  to {
    clip-path: inset(0);
  }
}
.halo {
  animation: pulse 2.6s ease-in-out infinite;
}
.strike-line {
  transition: transform 0.3s var(--sf-ease);
}
.forecast-link {
  animation: forecast-flow 1.8s linear infinite;
}
@keyframes forecast-flow {
  to {
    stroke-dashoffset: -12;
  }
}
@keyframes pulse {
  50% {
    opacity: 0.3;
  }
}
.cursor-card {
  position: absolute;
  top: 8%;
  pointer-events: none;
  width: 168px;
  padding: 10px 12px;
  background: var(--sf-card-glass);
  backdrop-filter: blur(14px);
  border-radius: 12px;
  border: 1px solid var(--sf-line-strong);
  font-size: 12px;
  box-shadow: var(--sf-shadow-popover);
}
.cursor-card.is-next {
  width: 196px;
}
.cursor-card div {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 6px;
  margin-top: 4px;
  color: var(--sf-muted);
}
.cursor-card b {
  color: var(--sf-ink);
}
.confidence-row {
  margin-top: 7px !important;
  padding-top: 6px;
  border-top: 1px solid var(--sf-line);
}
.conf-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 1.5px 6.5px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 650;
  line-height: 1.35;
  white-space: nowrap;
  color: var(--conf);
  background: color-mix(in srgb, var(--conf) 14%, transparent);
  border: 1px solid color-mix(in srgb, var(--conf) 36%, transparent);
}
.conf-pill i {
  width: 5.5px;
  height: 5.5px;
  border-radius: 999px;
  background: var(--conf);
  flex-shrink: 0;
}
.conf-weak {
  --conf: var(--sf-danger);
}
.conf-medium {
  --conf: #a16207;
}
:global(:root[data-theme="dark"] .conf-medium) {
  --conf: #facc15;
}
.conf-strong,
.conf-final {
  --conf: var(--sf-bid);
}
.placeholder {
  min-height: 185px;
  display: grid;
  place-items: center;
  color: var(--sf-muted);
}
footer {
  margin-top: 6px;
  font-size: 11.5px;
  color: var(--sf-muted);
}
footer label {
  position: relative;
  border: 1px solid var(--sf-line);
  border-radius: 9px;
  background: var(--sf-well-soft);
  transition:
    border-color 0.18s,
    box-shadow 0.18s,
    background-color 0.18s;
}
footer label:hover {
  border-color: var(--sf-line-strong);
}
footer label:focus-within {
  border-color: var(--sf-line-cobalt);
  box-shadow: 0 0 0 3px var(--sf-cobalt-soft);
}
footer select {
  appearance: none;
  padding: 4px 24px 4px 10px;
  background: transparent;
  color: var(--sf-ink-2);
  cursor: pointer;
  font-weight: 600;
}
footer select:focus,
footer select:focus-visible {
  outline: none;
}
footer option {
  background: var(--sf-card);
}
footer label svg {
  position: absolute;
  right: 7px;
  pointer-events: none;
  color: var(--sf-muted);
}
@media (max-width: 1150px) and (min-width: 981px), (max-width: 690px) {
  .quotes {
    gap: 16px;
  }
  .clock svg {
    display: none;
  }
  .price {
    gap: 5px;
  }
  .price strong {
    font-size: 27px;
  }
}
@media (max-width: 620px) {
  .chart-card {
    padding: 15px 13px 7px;
    border-radius: 7px 21px 21px 21px;
  }
  .quotes {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 10px;
  }
  .clock {
    grid-column: span 2;
    justify-content: space-between;
    margin: 0;
  }
  .clock div {
    display: flex;
    width: 100%;
    align-items: center;
    justify-content: space-between;
    font-size: 11.5px;
  }
  .price {
    gap: 4px;
    margin-top: 4px;
  }
  .price strong {
    font-size: clamp(21px, 6.5vw, 29px);
  }
  .price span {
    font-size: 10.5px;
    padding: 2px 4px;
  }
  .tools {
    margin: 5px 0 8px;
  }
  .legend {
    font-size: 11px;
    gap: 9px;
  }
  .legend > * {
    gap: 4px;
  }
  .legend i {
    width: 10px;
  }
  .legend .strike-key,
  .legend .window-key,
  .legend .ma-next {
    display: none;
  }
  .ranges button {
    padding: 8px 6px;
    font-size: 11px;
  }
  footer {
    font-size: 11px;
  }
}
@media (max-width: 395px) {
  .legend > span:first-child {
    display: none;
  }
  .price span {
    background: none;
    padding: 0;
  }
}
</style>
