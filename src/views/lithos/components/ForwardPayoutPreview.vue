<script setup lang="ts">
import { computed, ref, watch } from "vue";
import {
  difficultyMove,
  formatAmount,
  formatAmountSigned,
  formatDifficulty,
  formatLitCompact,
  formatMove,
  scaleDifficulty
} from "../forwardFormat";
import { margin, payout, SIDE_FEE } from "@/services/lithos/forwards";
import type { ForwardTerms } from "@/services/lithos/forwards";

export interface PayoutMarker {
  move: number;
  label: string;
  tone: "cobalt" | "bid" | "ask" | "warn";
  dashed?: boolean;
}

const props = withDefaults(
  defineProps<{
    terms: ForwardTerms;
    long: boolean;
    fee?: bigint;
    referenceDifficulty?: bigint | null;
    marks?: readonly PayoutMarker[];
    showScrubber?: boolean;
    showScenarios?: boolean;
    compact?: boolean;
    initialMove?: number;
  }>(),
  {
    fee: undefined,
    referenceDifficulty: null,
    marks: undefined,
    showScrubber: true,
    showScenarios: true,
    compact: false,
    initialMove: 0
  }
);

const move = ref(props.initialMove);
watch(
  () => props.initialMove,
  (val) => {
    move.value = val;
  }
);

const SCENARIOS = [-20, -10, -5, 5, 10, 20] as const;
const SPAN = 0.3;
const SVG_W = ref(480);
const SVG_H = computed(() => (SVG_W.value < 350 ? 144 : props.compact ? 168 : 196));
const PAD = { t: 18, r: 16, b: 26, l: 54 };

const svgRef = ref<SVGSVGElement | null>(null);
watch(svgRef, (svg, _, cleanup) => {
  if (!svg) return;
  const observer = new ResizeObserver(([entry]) => {
    if (entry.contentRect.width > 0) SVG_W.value = entry.contentRect.width;
  });
  observer.observe(svg);
  cleanup(() => observer.disconnect());
});
const hoveredMove = ref<number | null>(null);
const uid = Math.random().toString(36).slice(2, 8);

const stake = computed(() => margin(props.terms));
const fee = computed(() => props.fee ?? SIDE_FEE);
const scenarioTerms = computed(() => ({ ...props.terms, strike: 100_000n, length: 1 }));

function shiftAtPct(pct: number): bigint {
  const meanScaled = BigInt(Math.round((1 + pct / 100) * 100_000));
  const raw = payout(scenarioTerms.value, meanScaled > 0n ? meanScaled : 1n);
  return props.long ? raw : -raw;
}

function netAtPct(pct: number): bigint {
  return shiftAtPct(pct) - fee.value;
}

const activeMovePct = computed(() =>
  hoveredMove.value !== null ? hoveredMove.value * 100 : move.value
);
const activeShift = computed(() => shiftAtPct(activeMovePct.value));
const activeNet = computed(() => activeShift.value - fee.value);
const activeReturn = computed(() => stake.value + activeShift.value);

const activeDifficulty = computed(() =>
  props.terms.strike > 0n ? scaleDifficulty(props.terms.strike, activeMovePct.value / 100) : null
);

const resolvedMarks = computed<PayoutMarker[]>(() => {
  if (props.marks) return [...props.marks];
  const out: PayoutMarker[] = [];
  if (props.referenceDifficulty && props.terms.strike > 0n) {
    const mv = difficultyMove(props.referenceDifficulty, props.terms.strike);
    if (mv !== null) {
      out.push({ move: mv, label: "now", tone: "cobalt" });
    }
  }
  return out;
});

const inRangeMarks = computed(() => resolvedMarks.value.filter((m) => Math.abs(m.move) <= SPAN));
const offRangeMarks = computed(() => resolvedMarks.value.filter((m) => Math.abs(m.move) > SPAN));

const chart = computed(() => {
  const cap = stake.value;
  if (cap <= 0n) return null;
  const H = SVG_H.value;
  const innerW = SVG_W.value - PAD.l - PAD.r;
  const innerH = H - PAD.t - PAD.b;
  const top = Number(cap) * 1.16;
  const x = (mv: number) => PAD.l + ((mv + SPAN) / (2 * SPAN)) * innerW;
  const y = (v: number) => PAD.t + innerH / 2 - (v / top) * (innerH / 2);

  // Exact piecewise vertices (-30%, -20%, 0%, +20%, +30%)
  const knots = [-SPAN, -0.2, 0, 0.2, SPAN].map((mv) => {
    const sh = shiftAtPct(mv * 100);
    return { mv, px: x(mv), py: y(Number(sh)) };
  });
  const line = knots.map((k, i) => `${i === 0 ? "M" : "L"}${k.px.toFixed(1)},${k.py.toFixed(1)}`).join(" ");
  const zeroY = y(0);
  const area = `${line} L${x(SPAN).toFixed(1)},${zeroY.toFixed(1)} L${x(-SPAN).toFixed(1)},${zeroY.toFixed(1)} Z`;

  const capLabel = formatLitCompact(cap, 0);
  return {
    H,
    innerW,
    innerH,
    x,
    y,
    line,
    area,
    zeroY,
    capYTop: y(Number(cap)),
    capYBot: y(-Number(cap)),
    capLabel
  };
});

function onSvgMove(ev: PointerEvent) {
  const c = chart.value;
  const svg = svgRef.value;
  if (!c || !svg) return;
  const rect = svg.getBoundingClientRect();
  if (rect.width <= 0) return;
  const vx = ((ev.clientX - rect.left) / rect.width) * SVG_W.value;
  const frac = ((vx - PAD.l) / c.innerW) * 2 * SPAN - SPAN;
  if (frac >= -SPAN && frac <= SPAN) {
    hoveredMove.value = frac;
  } else {
    hoveredMove.value = null;
  }
}

function onSvgClick() {
  if (hoveredMove.value !== null && props.showScrubber) {
    move.value = Math.round(hoveredMove.value * 100);
  }
}

const cursorMoveFrac = computed(() =>
  hoveredMove.value !== null ? hoveredMove.value : move.value / 100
);

const cursorPoint = computed(() => {
  const c = chart.value;
  if (!c) return null;
  const mv = Math.max(-SPAN, Math.min(SPAN, cursorMoveFrac.value));
  const sh = shiftAtPct(mv * 100);
  return {
    x: c.x(mv),
    y: c.y(Number(sh)),
    positive: sh >= 0n
  };
});

const tooltipLeft = computed(() => {
  const pt = cursorPoint.value;
  if (!pt) return "50%";
  return `${Math.max(4, Math.min(SVG_W.value - 172, pt.x - 86))}px`;
});

function markerColor(tone: PayoutMarker["tone"]) {
  if (tone === "bid") return "var(--sf-bid)";
  if (tone === "ask") return "var(--sf-ask)";
  if (tone === "warn") return "var(--sf-warn)";
  return "var(--sf-cobalt)";
}
</script>

<template>
  <div class="space-y-3">
    <!-- Top Live Readout -->
    <div class="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-x-3 gap-y-0.5 text-[12px]">
      <span class="truncate text-[11px] text-[color:var(--sf-muted)]">
        Window average vs strike
      </span>
      <span class="text-right text-[11px] text-[color:var(--sf-muted)]">Returned</span>
      <div class="sf-mono flex items-baseline gap-1.5 whitespace-nowrap">
        <strong class="font-semibold text-[color:var(--sf-ink)]">
          {{ formatMove(activeMovePct / 100, 1) }}
        </strong>
        <span v-if="activeDifficulty" class="text-[11px] text-[color:var(--sf-dim)]">
          ({{ formatDifficulty(activeDifficulty, 2) }})
        </span>
      </div>
      <span class="sf-mono whitespace-nowrap text-right font-semibold text-[color:var(--sf-ink)]">
        {{ formatAmount(activeReturn, 2) }} LIT
      </span>
    </div>

    <!-- SVG Payout Curve -->
    <div
      v-if="chart"
      class="sf-dock-well relative overflow-hidden rounded-[14px] border border-[color:var(--sf-line)] p-2"
      @pointerleave="hoveredMove = null"
    >
      <svg
        ref="svgRef"
        :viewBox="`0 0 ${SVG_W} ${chart.H}`"
        class="block h-auto w-full cursor-crosshair select-none"
        role="img"
        :aria-label="`Payout curve for ${long ? 'long' : 'short'} position`"
        @pointermove="onSvgMove"
        @click="onSvgClick"
      >
        <defs>
          <clipPath :id="`dfPayUp-${uid}`">
            <rect x="0" y="0" :width="SVG_W" :height="chart.zeroY" />
          </clipPath>
          <clipPath :id="`dfPayDn-${uid}`">
            <rect x="0" :y="chart.zeroY" :width="SVG_W" :height="chart.H - chart.zeroY" />
          </clipPath>
          <linearGradient :id="`dfPayGain-${uid}`" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="var(--sf-bid)" stop-opacity="0.34" />
            <stop offset="100%" stop-color="var(--sf-bid)" stop-opacity="0.04" />
          </linearGradient>
          <linearGradient :id="`dfPayLoss-${uid}`" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="var(--sf-ask)" stop-opacity="0.04" />
            <stop offset="100%" stop-color="var(--sf-ask)" stop-opacity="0.32" />
          </linearGradient>
        </defs>

        <!-- Horizontal Gridlines (+cap, 0, -cap) -->
        <g
          v-for="(tick, idx) in [
            { y: chart.capYTop, label: `+${chart.capLabel}`, zero: false },
            { y: chart.zeroY, label: '0', zero: true },
            { y: chart.capYBot, label: `−${chart.capLabel}`, zero: false }
          ]"
          :key="idx"
        >
          <line
            :x1="PAD.l"
            :x2="SVG_W - PAD.r"
            :y1="tick.y"
            :y2="tick.y"
            :stroke="tick.zero ? 'var(--sf-line-strong)' : 'var(--sf-line)'"
            :stroke-dasharray="tick.zero ? undefined : '3 3'"
          />
          <text
            :x="PAD.l - 7"
            :y="tick.y + 3.2"
            text-anchor="end"
            fill="var(--sf-muted)"
            font-size="10.5"
            class="sf-mono"
          >
            {{ tick.label }}
          </text>
        </g>

        <!-- Strike Center Line -->
        <line
          :x1="chart.x(0)"
          :x2="chart.x(0)"
          :y1="PAD.t"
          :y2="chart.H - PAD.b"
          stroke="var(--sf-line)"
          stroke-dasharray="2 3"
        />

        <!-- Shaded Gain / Loss Areas -->
        <path
          :d="chart.area"
          :fill="`url(#dfPayGain-${uid})`"
          :clip-path="`url(#dfPayUp-${uid})`"
          class="curve-path"
        />
        <path
          :d="chart.area"
          :fill="`url(#dfPayLoss-${uid})`"
          :clip-path="`url(#dfPayDn-${uid})`"
          class="curve-path"
        />

        <!-- Payoff Line -->
        <path
          :d="chart.line"
          fill="none"
          :stroke="long ? 'var(--sf-bid)' : 'var(--sf-ask)'"
          stroke-width="2.4"
          stroke-linejoin="round"
          stroke-linecap="round"
          class="curve-path"
        />

        <!-- Reference Markers (e.g. 'now') -->
        <g
          v-for="(mk, idx) in inRangeMarks"
          :key="`${mk.label}-${idx}`"
        >
          <line
            :x1="chart.x(mk.move)"
            :x2="chart.x(mk.move)"
            :y1="PAD.t"
            :y2="chart.H - PAD.b"
            :stroke="markerColor(mk.tone)"
            stroke-width="1.3"
            :stroke-dasharray="mk.dashed ? '3 3' : undefined"
            stroke-opacity="0.85"
          />
          <text
            :x="chart.x(mk.move) + (mk.move > 0.18 ? -4 : 4)"
            :y="PAD.t + 10 + idx * 12"
            :text-anchor="mk.move > 0.18 ? 'end' : 'start'"
            :fill="markerColor(mk.tone)"
            font-size="9.5"
            font-weight="600"
            class="sf-mono"
          >
            {{ mk.label }}
          </text>
        </g>

        <!-- Off-range Reference Markers pinned to chart edge -->
        <g
          v-for="(mk, idx) in offRangeMarks"
          :key="`off-${mk.label}-${idx}`"
        >
          <text
            :x="mk.move < 0 ? PAD.l + 4 : SVG_W - PAD.r - 4"
            :y="PAD.t + 10 + (inRangeMarks.length + idx) * 12"
            :text-anchor="mk.move < 0 ? 'start' : 'end'"
            :fill="markerColor(mk.tone)"
            font-size="9.5"
            font-weight="600"
            class="sf-mono"
          >
            {{
              mk.move < 0
                ? `← ${mk.label} (${formatMove(mk.move, 0)})`
                : `${mk.label} (${formatMove(mk.move, 0)}) →`
            }}
          </text>
        </g>

        <!-- Active / Hover Crosshair & Dot -->
        <g v-if="cursorPoint">
          <line
            :x1="cursorPoint.x"
            :x2="cursorPoint.x"
            :y1="PAD.t"
            :y2="chart.H - PAD.b"
            stroke="var(--sf-cobalt)"
            stroke-width="1.2"
            stroke-opacity="0.7"
            stroke-dasharray="2 2"
          />
          <circle
            :cx="cursorPoint.x"
            :cy="cursorPoint.y"
            r="7"
            :fill="cursorPoint.positive ? 'var(--sf-bid)' : 'var(--sf-ask)'"
            fill-opacity="0.22"
          />
          <circle
            :cx="cursorPoint.x"
            :cy="cursorPoint.y"
            r="3.8"
            :fill="cursorPoint.positive ? 'var(--sf-bid)' : 'var(--sf-ask)'"
            stroke="var(--sf-card)"
            stroke-width="1.6"
          />
        </g>

        <!-- X-Axis Ticks -->
        <text
          v-for="mv in SVG_W < 360 ? [-0.2, 0, 0.2] : [-0.3, -0.2, -0.1, 0, 0.1, 0.2, 0.3]"
          :key="mv"
          :x="chart.x(mv)"
          :y="chart.H - 8"
          text-anchor="middle"
          fill="var(--sf-muted)"
          font-size="10.5"
          class="sf-mono"
        >
          {{ mv === 0 ? "strike" : formatMove(mv, 0) }}
        </text>
      </svg>

      <!-- Hover Tooltip -->
      <transition name="sf-pop">
        <div
          v-if="hoveredMove !== null"
          class="sf-popover pointer-events-none absolute top-2 z-20 min-w-[172px] rounded-xl px-2.5 py-1.5 text-[10.5px]"
          :style="{ left: tooltipLeft }"
        >
          <div class="sf-mono font-semibold text-[color:var(--sf-ink)]">
            Mean {{ formatMove(hoveredMove, 1) }} vs strike
          </div>
          <div v-if="activeDifficulty" class="sf-mono mt-0.5 flex justify-between gap-2 text-[color:var(--sf-muted)]">
            <span>Avg diff</span>
            <span class="font-semibold text-[color:var(--sf-ink-2)]">
              {{ formatDifficulty(activeDifficulty, 2) }}
            </span>
          </div>
          <div class="sf-mono mt-0.5 flex justify-between gap-2">
            <span class="text-[color:var(--sf-muted)]">P&amp;L (gross)</span>
            <span
              class="font-semibold"
              :class="
                activeShift >= 0n ? 'text-[color:var(--sf-bid)]' : 'text-[color:var(--sf-ask)]'
              "
            >
              {{ formatAmountSigned(activeShift, 2) }} LIT
            </span>
          </div>
        </div>
      </transition>
    </div>

    <!-- Interactive Scrubber -->
    <div v-if="showScrubber" class="space-y-1">
      <input
        v-model.number="move"
        type="range"
        min="-30"
        max="30"
        step="1"
        class="sf-range"
        aria-label="Simulated average difficulty change from strike"
        :aria-valuetext="formatMove(move / 100, 0)"
      />
      <div class="sf-mono flex justify-between text-[10px] text-[color:var(--sf-dim)]">
        <span>−30%</span>
        <span>Strike (0%)</span>
        <span>+30%</span>
      </div>
    </div>

    <!-- 6-Scenario Outcomes Grid (matches customWebDocs Outcomes) -->
    <div
      v-if="showScenarios"
      class="grid grid-cols-3 overflow-hidden rounded-xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] text-center sm:grid-cols-6"
    >
      <button
        v-for="sc in SCENARIOS"
        :key="sc"
        type="button"
        class="scenario-cell sf-mono px-1.5 py-2 text-[11px] transition-colors"
        :class="move === sc ? 'is-selected' : ''"
        :aria-pressed="move === sc"
        @click="move = sc"
      >
        <span class="block text-[10px] text-[color:var(--sf-muted)]">
          {{ formatMove(sc / 100, 0) }}
        </span>
        <span
          class="mt-0.5 block font-semibold"
          :class="
            netAtPct(sc) >= 0n ? 'text-[color:var(--sf-bid)]' : 'text-[color:var(--sf-ask)]'
          "
        >
          {{ formatAmountSigned(netAtPct(sc), 1) }}
        </span>
      </button>
    </div>

    <p class="text-[11.5px] leading-relaxed text-[color:var(--sf-muted)]">
      Net
      <strong
        class="sf-mono font-semibold"
        :class="activeNet >= 0n ? 'text-[color:var(--sf-bid)]' : 'text-[color:var(--sf-ask)]'"
      >
        {{ formatAmountSigned(activeNet, 2) }} LIT
      </strong>
      after {{ formatAmount(fee, 2) }} LIT fees. Each 1% move transfers 5% of margin, capped at ±20%.
    </p>
  </div>
</template>

<style scoped>
.curve-path {
  transition:
    d 0.28s var(--sf-ease),
    stroke 0.22s var(--sf-ease);
}

.scenario-cell {
  border-right: 1px solid var(--sf-line);
  border-bottom: 1px solid var(--sf-line);
}

.scenario-cell:nth-child(3n) {
  border-right: 0;
}

.scenario-cell:nth-child(n + 4) {
  border-bottom: 0;
}

@media (min-width: 640px) {
  .scenario-cell {
    border-bottom: 0;
    border-right: 1px solid var(--sf-line);
  }
  .scenario-cell:nth-child(3n) {
    border-right: 1px solid var(--sf-line);
  }
  .scenario-cell:last-child {
    border-right: 0;
  }
}

.scenario-cell:hover {
  background: var(--sf-card);
}

.scenario-cell.is-selected {
  background: var(--sf-card);
  box-shadow: inset 0 -2px 0 var(--sf-cobalt);
}
</style>
