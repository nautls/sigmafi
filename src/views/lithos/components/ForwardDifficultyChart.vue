<script setup lang="ts">
import { ChevronDownIcon } from "@zhuowenli/vue-feather-icons";
import { computed, onMounted, onUnmounted, ref, useId, watch } from "vue";
import {
  difficultyMove,
  epochStart,
  formatDifficulty,
  formatInteger,
  formatMove,
  formatSpanBlocks,
  nextEstimateConfidence
} from "../forwardFormat";
import {
  type DifficultyPoint,
  EPOCH_LENGTH,
  epochOf,
  MAX_WINDOW,
  trailingDifficultyAverages
} from "@/services/lithos/forwards";
import type { NextDifficulty } from "@/services/lithos/nextDifficulty";

const props = defineProps<{
  history: DifficultyPoint[];
  averages: DifficultyPoint[];
  span: number;
  height?: number;
  next: NextDifficulty | null;
  estimating: boolean;
  unavailable: boolean;
  strike: bigint | null;
}>();
const blocks = defineModel<boolean>("blocks", { required: true });
const range = ref(64);
const showAverage = ref(true);
const chart = ref<HTMLElement>();
const width = ref(760);
const cursor = ref<number | null>(null);
const id = useId();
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
watch([range, epoch, () => !!props.next], () => (cursor.value = null));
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
  const steps = Math.max(1, rows.length - (props.next ? 0 : 1));
  const dx = (end - start) / steps;
  const x = (i: number) => start + i * dx;
  const y = (d: bigint) => 9 + ((base - 9) * (max - Number(d))) / (max - min);
  const ticks = Array.from({ length: 5 }, (_, i) => ({
    y: 9 + ((base - 9) * i) / 4,
    value: formatDifficulty(max - ((max - min) * i) / 4, 2)
  }));
  const count = Math.max(2, Math.min(7, Math.floor((end - start) / (blocks.value ? 100 : 76))));
  const labels = Array.from({ length: count }, (_, i) => {
    const at = Math.round(((rows.length - 1) * i) / (count - 1));
    return { x: x(at), label: coordLabel(rows[at].epoch) };
  });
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
  return {
    h,
    base,
    start,
    end,
    dx,
    x,
    y,
    ticks,
    labels,
    last: x(rows.length - 1),
    difficulty: paths("difficulty"),
    averages: paths("mean"),
    strikeY:
      strike && Number(strike) >= min && Number(strike) <= max && strike !== current.value
        ? y(strike)
        : null
  };
});

const lastIndex = computed(() => data.value.length - (props.next ? 0 : 1));
const focus = computed(() => {
  if (cursor.value === null || !plot.value) return;
  const isNext = cursor.value === data.value.length;
  const row =
    isNext && props.next
      ? { ...props.next, mean: nextMean.value }
      : data.value[cursor.value];
  if (!row) return;
  const x = plot.value.x(cursor.value);
  const cardWidth = isNext ? 196 : 168;
  return {
    ...row,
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
  const x = e.clientX - chart.value.getBoundingClientRect().left;
  cursor.value = Math.max(
    0,
    Math.min(lastIndex.value, Math.round((x - plot.value.start) / plot.value.dx))
  );
}
function step(direction: number) {
  cursor.value = Math.max(
    0,
    Math.min(lastIndex.value, (cursor.value ?? data.value.length - 1) + direction)
  );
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
        <g v-for="(tick, i) in plot.labels" :key="tick.x">
          <line :x1="tick.x" :x2="tick.x" y1="9" :y2="plot.base" stroke="var(--sf-grid)" />
          <text
            :x="tick.x"
            :y="plot.h - 5"
            :text-anchor="i === 0 ? 'start' : i === plot.labels.length - 1 ? 'end' : 'middle'"
          >
            {{ tick.label }}
          </text>
        </g>
        <g :key="range" class="draw">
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
              :x2="plot.end"
              :y2="plot.y(nextMean)"
              stroke-dasharray="3 3"
            />
            <path
              d="M0 -4L4 0L0 4L-4 0Z"
              :transform="`translate(${plot.end} ${plot.y(nextMean)})`"
              fill="var(--sf-card)"
            />
          </g>
          <g v-if="next" stroke="var(--sf-cobalt)" stroke-width="1.7">
            <line
              class="forecast-link"
              :x1="plot.last"
              :y1="plot.y(current)"
              :x2="plot.end"
              :y2="plot.y(next.difficulty)"
              stroke-dasharray="3 3"
            />
            <path
              d="M0 -5L5 0L0 5L-5 0Z"
              :transform="`translate(${plot.end} ${plot.y(next.difficulty)})`"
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
        <g v-if="focus">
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
          :class="{ 'is-next': focus.isNext }"
          :style="{ left: focus.left + 'px' }"
        >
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
.draw {
  animation: reveal 0.7s var(--sf-ease) both;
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
}
footer select {
  appearance: none;
  padding: 6px 18px 6px 0;
  background: transparent;
  cursor: pointer;
  font-weight: 600;
}
footer option {
  background: var(--sf-card);
}
footer label svg {
  position: absolute;
  right: 0;
  pointer-events: none;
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
