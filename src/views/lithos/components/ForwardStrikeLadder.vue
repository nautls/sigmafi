<script setup lang="ts">
import { computed, ref } from "vue";
import { formatDifficulty, formatInteger, formatLitCompact } from "../forwardFormat";

export interface StrikeLadderBin {
  from: number;
  to: number;
  label: string;
  range: string;
  longMargin: bigint;
  shortMargin: bigint;
  longCount: number;
  shortCount: number;
}

const props = defineProps<{
  bins: readonly StrikeLadderBin[];
  showLong: boolean;
  showShort: boolean;
  selected: number | null;
  referenceDifficulty: bigint | null;
}>();

const emit = defineEmits<{
  (e: "select", index: number | null): void;
}>();

const SVG_W = 860;
const SVG_H = 186;
const PAD = { t: 18, r: 16, b: 28, l: 56 };

const svgRef = ref<SVGSVGElement | null>(null);
const hovered = ref<number | null>(null);

const model = computed(() => {
  let top = 0n;
  for (const b of props.bins) {
    const l = props.showLong ? b.longMargin : 0n;
    const sh = props.showShort ? b.shortMargin : 0n;
    if (l > top) top = l;
    if (sh > top) top = sh;
  }
  if (top === 0n) return null;

  const innerW = SVG_W - PAD.l - PAD.r;
  const innerH = SVG_H - PAD.t - PAD.b;
  const mid = PAD.t + innerH / 2;
  const half = innerH / 2 - 4;
  const bw = innerW / props.bins.length;

  const scale = (v: bigint) => (Number((v * 1_000_000n) / top) / 1_000_000) * half;
  const zeroIndex = props.bins.findIndex((b) => b.from <= 0 && b.to > 0);

  return {
    top,
    topLabel: `${formatLitCompact(top, 0)}`,
    innerW,
    mid,
    half,
    bw,
    scale,
    zeroIndex
  };
});

function onSvgMove(ev: PointerEvent) {
  const m = model.value;
  const svg = svgRef.value;
  if (!m || !svg) return;
  const rect = svg.getBoundingClientRect();
  if (rect.width <= 0) return;
  const vx = ((ev.clientX - rect.left) / rect.width) * SVG_W;
  const idx = Math.floor((vx - PAD.l) / m.bw);
  hovered.value = idx >= 0 && idx < props.bins.length ? idx : null;
}

function onSvgClick() {
  if (hovered.value === null) return;
  emit("select", props.selected === hovered.value ? null : hovered.value);
}

const tooltipLeftPct = computed(() => {
  const m = model.value;
  if (!m || hovered.value === null) return "50%";
  const cx = PAD.l + (hovered.value + 0.5) * m.bw;
  const pct = (cx / SVG_W) * 100;
  return `${Math.min(72, Math.max(4, pct - 11))}%`;
});
</script>

<template>
  <div v-if="model" class="space-y-2">
    <div
      class="sf-dock-well relative overflow-hidden rounded-[14px] border border-[color:var(--sf-line)] p-2.5"
      @pointerleave="hovered = null"
    >
      <svg
        ref="svgRef"
        :viewBox="`0 0 ${SVG_W} ${SVG_H}`"
        class="block h-auto w-full cursor-pointer select-none"
        role="img"
        aria-label="Margin on offer by strike relative to current difficulty"
        @pointermove="onSvgMove"
        @click="onSvgClick"
      >
        <defs>
          <linearGradient id="dfLadderLong" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="var(--sf-bid)" stop-opacity="0.95" />
            <stop offset="100%" stop-color="var(--sf-bid)" stop-opacity="0.48" />
          </linearGradient>
          <linearGradient id="dfLadderShort" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="var(--sf-ask)" stop-opacity="0.48" />
            <stop offset="100%" stop-color="var(--sf-ask)" stop-opacity="0.95" />
          </linearGradient>
        </defs>

        <!-- Y-Axis Gridlines -->
        <g
          v-for="(t, i) in [
            { y: model.mid - model.half, label: model.topLabel },
            { y: model.mid, label: '0' },
            { y: model.mid + model.half, label: model.topLabel }
          ]"
          :key="i"
        >
          <line
            :x1="PAD.l"
            :x2="SVG_W - PAD.r"
            :y1="t.y"
            :y2="t.y"
            :stroke="i === 1 ? 'var(--sf-line-strong)' : 'var(--sf-line)'"
            :stroke-dasharray="i === 1 ? undefined : '2 3'"
          />
          <text
            :x="PAD.l - 8"
            :y="t.y + 3.2"
            text-anchor="end"
            fill="var(--sf-muted)"
            font-size="9.5"
            class="sf-mono"
          >
            {{ t.label }}
          </text>
        </g>

        <!-- Quadrant Labels -->
        <text
          :x="PAD.l + 6"
          :y="PAD.t + 10"
          fill="var(--sf-bid)"
          font-size="9.5"
          font-weight="600"
          class="sf-mono"
        >
          ▲ YOU GO LONG (LIT)
        </text>
        <text
          :x="PAD.l + 6"
          :y="SVG_H - PAD.b - 5"
          fill="var(--sf-ask)"
          font-size="9.5"
          font-weight="600"
          class="sf-mono"
        >
          ▼ YOU GO SHORT (LIT)
        </text>

        <!-- Current Difficulty Reference Line -->
        <g v-if="model.zeroIndex >= 0">
          <line
            :x1="PAD.l + (model.zeroIndex + 0.5) * model.bw"
            :x2="PAD.l + (model.zeroIndex + 0.5) * model.bw"
            :y1="PAD.t"
            :y2="SVG_H - PAD.b"
            stroke="var(--sf-cobalt)"
            stroke-opacity="0.6"
            stroke-width="1.1"
            stroke-dasharray="3 3"
          />
          <text
            :x="PAD.l + (model.zeroIndex + 0.5) * model.bw + 4"
            :y="PAD.t + 10"
            fill="var(--sf-cobalt)"
            font-size="9"
            font-weight="600"
            class="sf-mono"
          >
            now
          </text>
        </g>

        <!-- Diverging Strike Bars -->
        <g
          v-for="(b, i) in bins"
          :key="i"
          :opacity="
            selected !== null && selected !== i
              ? 0.28
              : hovered === null || hovered === i
                ? 1
                : 0.68
          "
          class="ladder-col"
        >
          <rect
            v-if="showLong && b.longMargin > 0n"
            :x="PAD.l + i * model.bw + 2"
            :y="model.mid - model.scale(b.longMargin)"
            :width="Math.max(2, model.bw - 4)"
            :height="Math.max(2, model.scale(b.longMargin))"
            rx="2.5"
            fill="url(#dfLadderLong)"
            class="ladder-bar"
          />
          <rect
            v-if="showShort && b.shortMargin > 0n"
            :x="PAD.l + i * model.bw + 2"
            :y="model.mid"
            :width="Math.max(2, model.bw - 4)"
            :height="Math.max(2, model.scale(b.shortMargin))"
            rx="2.5"
            fill="url(#dfLadderShort)"
            class="ladder-bar"
          />
          <rect
            v-if="selected === i"
            :x="PAD.l + i * model.bw"
            :y="PAD.t"
            :width="model.bw"
            :height="SVG_H - PAD.t - PAD.b"
            rx="4"
            fill="rgba(var(--sf-cobalt-rgb), 0.08)"
            stroke="var(--sf-cobalt)"
            stroke-opacity="0.7"
            stroke-width="1.2"
          />
        </g>

        <!-- X-Axis Strike Move Labels -->
        <template v-for="(b, i) in bins" :key="`lbl-${i}`">
          <text
            v-if="i % 2 === 0"
            :x="PAD.l + (i + 0.5) * model.bw"
            :y="SVG_H - 9"
            text-anchor="middle"
            fill="var(--sf-muted)"
            font-size="9.5"
            class="sf-mono"
          >
            {{ b.label }}
          </text>
        </template>
      </svg>

      <!-- Floating Popover Tooltip -->
      <transition name="sf-pop">
        <div
          v-if="hovered !== null"
          class="sf-popover pointer-events-none absolute top-2.5 z-20 min-w-[194px] rounded-xl px-3 py-2 text-[11px]"
          :style="{ left: tooltipLeftPct }"
        >
          <div class="sf-mono font-semibold text-[color:var(--sf-ink)]">
            Strike {{ bins[hovered].range }} vs now
          </div>
          <div class="sf-mono mt-1.5 flex items-center justify-between gap-3">
            <span class="flex items-center gap-1.5 text-[color:var(--sf-muted)]">
              <span class="h-2 w-2 rounded-full bg-[color:var(--sf-bid)]" />
              <span>Go long</span>
            </span>
            <span class="font-semibold text-[color:var(--sf-ink)]">
              {{ formatLitCompact(bins[hovered].longMargin, 0) }} LIT ·
              {{ formatInteger(bins[hovered].longCount) }}
            </span>
          </div>
          <div class="sf-mono mt-1 flex items-center justify-between gap-3">
            <span class="flex items-center gap-1.5 text-[color:var(--sf-muted)]">
              <span class="h-2 w-2 rounded-full bg-[color:var(--sf-ask)]" />
              <span>Go short</span>
            </span>
            <span class="font-semibold text-[color:var(--sf-ink)]">
              {{ formatLitCompact(bins[hovered].shortMargin, 0) }} LIT ·
              {{ formatInteger(bins[hovered].shortCount) }}
            </span>
          </div>
          <div class="mt-1.5 text-[10px] text-[color:var(--sf-cobalt)]">
            {{ selected === hovered ? "Click to clear strike filter" : "Click to filter order book" }}
          </div>
        </div>
      </transition>
    </div>

    <p class="text-[11.5px] leading-relaxed text-[color:var(--sf-muted)]">
      Margin on offer by strike relative to current difficulty{{
        referenceDifficulty ? ` (${formatDifficulty(referenceDifficulty, 2)})` : ""
      }}. Going long below spot or short above spot starts you in profit. Click any column to filter
      the book.
    </p>
  </div>
</template>

<style scoped>
.ladder-col {
  transition: opacity 0.16s var(--sf-ease);
}

.ladder-bar {
  transition:
    height 0.36s var(--sf-ease),
    y 0.36s var(--sf-ease);
}
</style>
