<script setup lang="ts">
import {
  ChevronDownIcon,
  ExternalLinkIcon,
  RotateCcwIcon
} from "@zhuowenli/vue-feather-icons";
import { computed, ref, watch } from "vue";
import {
  difficultyMove,
  epochEnd,
  epochStart,
  estimateHeightDate,
  formatAmount,
  formatAmountSigned,
  formatDifficulty,
  formatEpochsCount,
  formatInteger,
  formatLitCompact,
  formatMove,
  formatShortDate,
  formatSpanBlocks,
  formatStartsIn,
  formatWindow,
  parseLit,
  perPercentLit
} from "../forwardFormat";
import ForwardPayoutPreview from "./ForwardPayoutPreview.vue";
import ForwardStrikeLadder, { StrikeLadderBin } from "./ForwardStrikeLadder.vue";
import {
  EPOCH_LENGTH,
  lastFillHeight,
  margin,
  payout,
  POSITION_ERG,
  SIDE_FEE,
  sideLit,
  TX_FEE,
  windowEnd
} from "@/services/lithos/forwards";
import type { ForwardOffer } from "@/services/lithos/forwards";
import { boxUrlFor } from "@/utils";
import ZcSelect, { ZcSelectOption } from "@/views/zc/components/ZcSelect.vue";

export interface OfferBookRow {
  offer: ForwardOffer;
  pending: boolean;
  mine: boolean;
  issue?: string;
}

const props = defineProps<{
  rows: readonly OfferBookRow[];
  live: boolean;
  connected: boolean;
  canFill: boolean;
  canCancel: boolean;
  blocks: boolean;
  height?: number;
  currentEpoch: number | null;
  referenceDifficulty: bigint | null;
}>();

const emit = defineEmits<{
  fill: [offer: ForwardOffer];
  cancel: [offer: ForwardOffer];
  "open-create": [];
}>();

// ─── Strike Ladder Bins (-20% to +20% in 2% steps + open ends) ───────────────
const BIN_STEP = 0.02;
const BIN_EDGE = 0.2;

const BASE_BINS = (() => {
  const list: { from: number; to: number; label: string; range: string }[] = [
    { from: -Infinity, to: -BIN_EDGE, label: "<-20%", range: "below −20%" }
  ];
  for (let lo = -BIN_EDGE; lo < BIN_EDGE - 1e-9; lo += BIN_STEP) {
    const a = Math.round(lo * 100);
    const b = Math.round((lo + BIN_STEP) * 100);
    list.push({
      from: lo,
      to: lo + BIN_STEP,
      label: `${a > 0 ? "+" : ""}${a}%`,
      range: `${a > 0 ? "+" : ""}${a}% to ${b > 0 ? "+" : ""}${b}%`
    });
  }
  list.push({ from: BIN_EDGE, to: Infinity, label: ">+20%", range: "above +20%" });
  return list;
})();

function binOf(move: number): number {
  return BASE_BINS.findIndex((b) => move >= b.from && move < b.to);
}

// ─── Filter & Sort Presets (matches customWebDocs) ───────────────────────────
const LENGTH_FILTERS = [
  { id: "any", label: "Any", hint: "All window lengths", test: () => true },
  { id: "short", label: "< 1.5d", hint: "1–7 epochs (128–896 blocks)", test: (l: number) => l < 8 },
  {
    id: "mid",
    label: "1.5–7d",
    hint: "8–39 epochs (1,024–4,992 blocks)",
    test: (l: number) => l >= 8 && l < 40
  },
  { id: "long", label: "> 7d", hint: "40+ epochs (5,120+ blocks)", test: (l: number) => l >= 40 }
] as const;

const START_FILTERS = [
  { id: "any", label: "Any", hint: "Any start time", test: () => true },
  {
    id: "soon",
    label: "< 1.5d",
    hint: "Within 8 epochs (~1,024 blocks)",
    test: (e: number) => e <= 8
  },
  {
    id: "mid",
    label: "< 1 wk",
    hint: "Within 40 epochs (~5,120 blocks)",
    test: (e: number) => e <= 40
  },
  { id: "far", label: "> 1 wk", hint: "More than 40 epochs away", test: (e: number) => e > 40 }
] as const;

type SortKey = "window" | "implied" | "margin" | "expiry";

const SORT_OPTIONS: readonly ZcSelectOption[] = [
  { value: "window", label: "Window start", shortLabel: "Window" },
  { value: "implied", label: "Strike vs now", shortLabel: "Strike" },
  { value: "margin", label: "Margin size", shortLabel: "Margin" },
  { value: "expiry", label: "Fill deadline", shortLabel: "Fill by" }
];

const PAGE_SIZE_OPTIONS: readonly ZcSelectOption[] = [
  { value: 3, label: "3 rows" },
  { value: 5, label: "5 rows" },
  { value: 10, label: "10 rows" },
  { value: 25, label: "25 rows" },
  { value: 50, label: "50 rows" }
];

const side = ref<"all" | "long" | "short">("all");
const duration = ref<(typeof LENGTH_FILTERS)[number]["id"]>("any");
const starts = ref<(typeof START_FILTERS)[number]["id"]>("any");
const minMargin = ref("");
const maxMargin = ref("");
const hideMine = ref(false);
const fillableOnly = ref(true);
const selectedBin = ref<number | null>(null);
const sort = ref<SortKey>("window");
const descending = ref(false);
const pageSize = ref(3);
const showFilters = ref(false);
const showLadder = ref(false);
const page = ref(0);
const expandedId = ref<string | null>(null);

function fillBy(offer: ForwardOffer) {
  return Math.min(offer.expiry, lastFillHeight(offer.terms.start));
}

const enrichedRows = computed(() =>
  props.rows.map((row) => {
    const implied = props.referenceDifficulty
      ? difficultyMove(row.offer.terms.strike, props.referenceDifficulty)
      : null;
    const takerLong = !row.offer.makerLong;
    const startsIn =
      props.currentEpoch === null ? null : row.offer.terms.start - props.currentEpoch;
    const stake = margin(row.offer.terms);
    const deadline = fillBy(row.offer);
    const takerLitNeeded = (() => {
      const net = 2n * sideLit(row.offer.terms) - row.offer.lit;
      return net > 0n ? net : 0n;
    })();
    const takerErgNeeded = (() => {
      const net = POSITION_ERG + TX_FEE - row.offer.box.value;
      return net > 0n ? net : 0n;
    })();
    const pnlAtNow = (() => {
      if (!props.referenceDifficulty) return null;
      const sum = props.referenceDifficulty * BigInt(row.offer.terms.length);
      const longShift = payout(row.offer.terms, sum);
      return takerLong ? longShift : -longShift;
    })();
    return {
      ...row,
      takerLong,
      implied,
      startsIn,
      stake,
      deadline,
      takerLitNeeded,
      takerErgNeeded,
      pnlAtNow,
      binIndex: implied === null ? -1 : binOf(implied)
    };
  })
);

// Prefiltered (everything except strike bin and side, so ladder visualizes the filtered depth)
const prefilteredForLadder = computed(() => {
  const floor = parseLit(minMargin.value);
  const cap = parseLit(maxMargin.value);
  const lenTest = LENGTH_FILTERS.find((l) => l.id === duration.value)!.test;
  const startTest = START_FILTERS.find((s) => s.id === starts.value)!.test;

  return enrichedRows.value.filter((r) => {
    if (fillableOnly.value && (r.issue || r.pending)) return false;
    if (hideMine.value && r.mine) return false;
    if (!lenTest(r.offer.terms.length)) return false;
    if (starts.value !== "any" && (r.startsIn === null || !startTest(r.startsIn))) return false;
    if (floor !== null && r.stake < floor) return false;
    if (cap !== null && r.stake > cap) return false;
    return true;
  });
});

const ladderBins = computed<StrikeLadderBin[]>(() =>
  BASE_BINS.map((b, idx) => {
    let longMargin = 0n;
    let shortMargin = 0n;
    let longCount = 0;
    let shortCount = 0;
    for (const r of prefilteredForLadder.value) {
      if (r.binIndex !== idx) continue;
      if (r.takerLong) {
        longMargin += r.stake;
        longCount++;
      } else {
        shortMargin += r.stake;
        shortCount++;
      }
    }
    return {
      ...b,
      longMargin,
      shortMargin,
      longCount,
      shortCount
    };
  })
);

const filtered = computed(() => {
  const list = prefilteredForLadder.value.filter((r) => {
    if (side.value === "long" && !r.takerLong) return false;
    if (side.value === "short" && r.takerLong) return false;
    if (selectedBin.value !== null && r.binIndex !== selectedBin.value) return false;
    return true;
  });

  return [...list].sort((a, b) => {
    let cmp = 0;
    if (sort.value === "window") {
      cmp =
        a.offer.terms.start * 1000 +
        a.offer.terms.length -
        (b.offer.terms.start * 1000 + b.offer.terms.length);
    } else if (sort.value === "implied") {
      cmp = (a.implied ?? 0) - (b.implied ?? 0);
    } else if (sort.value === "margin") {
      cmp = a.stake < b.stake ? -1 : a.stake > b.stake ? 1 : 0;
    } else {
      cmp = a.deadline - b.deadline;
    }
    return descending.value ? -cmp : cmp;
  });
});

const pages = computed(() => Math.max(1, Math.ceil(filtered.value.length / pageSize.value)));
const visible = computed(() =>
  filtered.value.slice(page.value * pageSize.value, (page.value + 1) * pageSize.value)
);

const hasActiveFilters = computed(
  () =>
    side.value !== "all" ||
    duration.value !== "any" ||
    starts.value !== "any" ||
    minMargin.value !== "" ||
    maxMargin.value !== "" ||
    hideMine.value ||
    !fillableOnly.value ||
    selectedBin.value !== null
);

function resetFilters() {
  side.value = "all";
  duration.value = "any";
  starts.value = "any";
  minMargin.value = "";
  maxMargin.value = "";
  hideMine.value = false;
  fillableOnly.value = true;
  selectedBin.value = null;
}

watch(
  [side, duration, starts, minMargin, maxMargin, hideMine, fillableOnly, selectedBin, sort, descending, pageSize],
  () => {
    page.value = 0;
  }
);
watch(pages, (count) => {
  page.value = Math.min(page.value, count - 1);
});

function toggleSide(next: "long" | "short") {
  side.value = side.value === next ? "all" : next;
}

function toggleExpand(boxId: string) {
  expandedId.value = expandedId.value === boxId ? null : boxId;
}

function windowStripLeadPct(offer: ForwardOffer): number {
  const lead = props.currentEpoch === null ? 2 : Math.max(1, offer.terms.start - props.currentEpoch);
  const total = lead + offer.terms.length;
  return Math.max(6, Math.min(92, (lead / total) * 100));
}

function isFavorable(implied: number | null, takerLong: boolean): boolean {
  if (implied === null) return false;
  return takerLong ? implied < 0 : implied > 0;
}

function windowDatesText(offer: ForwardOffer): string {
  if (!props.height) return formatWindow(offer.terms, props.blocks);
  const startDate = estimateHeightDate(epochStart(offer.terms.start), props.height);
  const endDate = estimateHeightDate(epochEnd(windowEnd(offer.terms)), props.height);
  return `${formatShortDate(startDate)} → ${formatShortDate(endDate)}`;
}
</script>

<template>
  <section
    class="offer-book sf-terminal-plate overflow-hidden rounded-[22px] rounded-tl-[6px]"
    aria-label="Order book"
  >
    <!-- Panel Header + Interactive Side Legend Pills -->
    <div class="sf-panel-head flex flex-wrap items-center justify-between gap-x-2.5 gap-y-1.5 px-3.5 py-1.5">
      <div>
        <div class="flex items-baseline gap-2.5">
          <h2 class="sf-display text-[17px] font-bold text-[color:var(--sf-ink)]">Order Book</h2>
          <span v-if="live" class="sf-mono text-[11px] text-[color:var(--sf-muted)]">
            {{ formatInteger(filtered.length) }} of {{ formatInteger(rows.length) }}
            {{ rows.length === 1 ? "offer" : "offers" }}
          </span>
        </div>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <div class="sf-seg" role="group" aria-label="Filter by taker side">
          <button
            type="button"
            class="sf-seg-btn px-2.5 py-1 text-[11px]"
            :class="side === 'long' ? 'is-active tone-bid' : side === 'all' ? '' : 'opacity-60'"
            :aria-pressed="side === 'long'"
            @click="toggleSide('long')"
          >
            <span class="h-2 w-2 rounded-full bg-[color:var(--sf-bid)]" aria-hidden="true" />
            <span>You go long</span>
          </button>
          <button
            type="button"
            class="sf-seg-btn px-2.5 py-1 text-[11px]"
            :class="side === 'short' ? 'is-active tone-ask' : side === 'all' ? '' : 'opacity-60'"
            :aria-pressed="side === 'short'"
            @click="toggleSide('short')"
          >
            <span class="h-2 w-2 rounded-full bg-[color:var(--sf-ask)]" aria-hidden="true" />
            <span>You go short</span>
          </button>
        </div>

        <button
          v-if="prefilteredForLadder.length && referenceDifficulty"
          type="button"
          class="sf-btn-outline inline-flex h-8 items-center gap-1.5 rounded-[10px] px-2.5 text-[11px]"
          :aria-expanded="showLadder"
          @click="showLadder = !showLadder"
        >
          Strike ladder
          <chevron-down-icon class="h-3.5 w-3.5" :class="{ 'rotate-180': showLadder }" />
        </button>
        <button
          type="button"
          class="sf-btn-outline inline-flex h-8 items-center gap-1.5 rounded-[10px] px-2.5 text-[11px]"
          :aria-expanded="showFilters"
          aria-controls="forward-book-filters"
          @click="showFilters = !showFilters"
        >
          Filters & sort
          <chevron-down-icon class="h-3.5 w-3.5" :class="{ 'rotate-180': showFilters }" />
        </button>

        <button
          v-if="hasActiveFilters"
          type="button"
          class="sf-mono inline-flex h-8 items-center gap-1 rounded-[10px] border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] px-2.5 text-[11px] font-semibold text-[color:var(--sf-muted)] transition-colors hover:border-[color:var(--sf-line-cobalt)] hover:text-[color:var(--sf-cobalt)]"
          @click="resetFilters"
        >
          <rotate-ccw-icon class="h-3 w-3" />
          <span>Reset</span>
        </button>
      </div>
    </div>

    <slot />

    <div
      v-if="showLadder && prefilteredForLadder.length && referenceDifficulty"
      class="border-b border-[color:var(--sf-line)] px-4 py-3"
    >
      <forward-strike-ladder
        :bins="ladderBins"
        :show-long="side !== 'short'"
        :show-short="side !== 'long'"
        :selected="selectedBin"
        :reference-difficulty="referenceDifficulty"
        @select="selectedBin = $event"
      />
    </div>

    <!-- Filter Toolbar -->
    <div
      v-show="showFilters"
      id="forward-book-filters"
      class="flex flex-wrap items-end gap-x-3 gap-y-2.5 border-b border-[color:var(--sf-line)] bg-[color:var(--sf-well-soft)]/35 px-4 py-3"
    >
      <!-- Window Length -->
      <div class="space-y-1">
        <div class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.09em] text-[color:var(--sf-muted)]">
          Window length
        </div>
        <div class="sf-seg" role="group" aria-label="Filter by window length">
          <button
            v-for="item in LENGTH_FILTERS"
            :key="item.id"
            type="button"
            :title="item.hint"
            class="sf-seg-btn sf-mono px-2 py-1 text-[11px]"
            :class="duration === item.id ? 'is-active tone-cobalt' : ''"
            :aria-pressed="duration === item.id"
            @click="duration = item.id"
          >
            {{ item.label }}
          </button>
        </div>
      </div>

      <!-- Starts Within -->
      <div class="space-y-1">
        <div class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.09em] text-[color:var(--sf-muted)]">
          Starts within
        </div>
        <div class="sf-seg" role="group" aria-label="Filter by window start">
          <button
            v-for="item in START_FILTERS"
            :key="item.id"
            type="button"
            :title="item.hint"
            class="sf-seg-btn sf-mono px-2 py-1 text-[11px]"
            :class="starts === item.id ? 'is-active tone-cobalt' : ''"
            :aria-pressed="starts === item.id"
            @click="starts = item.id"
          >
            {{ item.label }}
          </button>
        </div>
      </div>

      <!-- Min / Max Margin LIT -->
      <div class="flex items-end gap-2">
        <label class="space-y-1">
          <span class="sf-mono block text-[9.5px] font-semibold uppercase tracking-[0.09em] text-[color:var(--sf-muted)]">
            Min margin
          </span>
          <span
            class="sf-input-well flex h-8 w-28 items-center gap-1 rounded-[10px] px-2.5"
            :data-tone="minMargin && parseLit(minMargin) === null ? 'ask' : 'cobalt'"
          >
            <input
              v-model.trim="minMargin"
              inputmode="decimal"
              placeholder="Any"
              aria-label="Minimum margin in LIT"
              class="sf-mono w-full min-w-0 bg-transparent text-[11.5px] font-medium text-[color:var(--sf-ink)] placeholder-[color:var(--sf-dim)] outline-none"
            />
            <span class="sf-mono text-[10px] font-semibold text-[color:var(--sf-dim)]">LIT</span>
          </span>
        </label>

        <label class="space-y-1">
          <span class="sf-mono block text-[9.5px] font-semibold uppercase tracking-[0.09em] text-[color:var(--sf-muted)]">
            Max margin
          </span>
          <span
            class="sf-input-well flex h-8 w-28 items-center gap-1 rounded-[10px] px-2.5"
            :data-tone="maxMargin && parseLit(maxMargin) === null ? 'ask' : 'cobalt'"
          >
            <input
              v-model.trim="maxMargin"
              inputmode="decimal"
              placeholder="Any"
              aria-label="Maximum margin in LIT"
              class="sf-mono w-full min-w-0 bg-transparent text-[11.5px] font-medium text-[color:var(--sf-ink)] placeholder-[color:var(--sf-dim)] outline-none"
            />
            <span class="sf-mono text-[10px] font-semibold text-[color:var(--sf-dim)]">LIT</span>
          </span>
        </label>
      </div>

      <!-- Tactile Switches + Sort Controls -->
      <div class="ml-auto flex flex-wrap items-center gap-2">
        <button
          type="button"
          :aria-pressed="fillableOnly"
          class="inline-flex h-8 items-center gap-1.5 rounded-[10px] border px-2.5 text-[11px] font-semibold transition-all"
          :class="
            fillableOnly
              ? 'border-[color:var(--sf-line-bid)] bg-[color:var(--sf-bid-soft)] text-[color:var(--sf-bid)]'
              : 'border-[color:var(--sf-line)] bg-[color:var(--sf-seg-bg)] text-[color:var(--sf-muted)] hover:text-[color:var(--sf-ink)]'
          "
          @click="fillableOnly = !fillableOnly"
        >
          <span class="sf-switch-track scale-[0.82]" :class="fillableOnly ? 'is-on' : ''">
            <span class="sf-switch-thumb" />
          </span>
          <span>Fillable</span>
        </button>

        <button
          v-if="connected"
          type="button"
          :aria-pressed="hideMine"
          class="inline-flex h-8 items-center gap-1.5 rounded-[10px] border px-2.5 text-[11px] font-semibold transition-all"
          :class="
            hideMine
              ? 'border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt-soft)] text-[color:var(--sf-cobalt)]'
              : 'border-[color:var(--sf-line)] bg-[color:var(--sf-seg-bg)] text-[color:var(--sf-muted)] hover:text-[color:var(--sf-ink)]'
          "
          @click="hideMine = !hideMine"
        >
          <span class="sf-switch-track scale-[0.82]" :class="hideMine ? 'is-on' : ''">
            <span class="sf-switch-thumb" />
          </span>
          <span>Hide mine</span>
        </button>

        <zc-select
          :model-value="sort"
          :options="SORT_OPTIONS"
          prefix="Sort"
          aria-label="Sort offers"
          align="right"
          @update:model-value="sort = $event as SortKey"
        />

        <button
          type="button"
          class="sf-mono inline-flex h-8 items-center rounded-[10px] border border-[color:var(--sf-line)] bg-[color:var(--sf-seg-bg)] px-2.5 text-[11px] font-semibold text-[color:var(--sf-ink-2)] transition-colors hover:border-[color:var(--sf-line-strong)] hover:text-[color:var(--sf-ink)]"
          :aria-label="descending ? 'Sort descending' : 'Sort ascending'"
          @click="descending = !descending"
        >
          {{ descending ? "↓ Desc" : "↑ Asc" }}
        </button>

        <zc-select
          :model-value="pageSize"
          :options="PAGE_SIZE_OPTIONS"
          mono
          aria-label="Rows per page"
          align="right"
          @update:model-value="pageSize = Number($event)"
        />
      </div>
    </div>

    <!-- Active Strike Bin Pill -->
    <div
      v-if="selectedBin !== null"
      class="flex items-center justify-between gap-2 border-b border-[color:var(--sf-line)] bg-[color:var(--sf-cobalt-soft)]/35 px-4 py-2 text-[11.5px]"
    >
      <span class="sf-mono text-[color:var(--sf-cobalt)]">
        Filtered to strike column: <strong>{{ BASE_BINS[selectedBin].range }}</strong> vs now
      </span>
      <button
        type="button"
        class="sf-mono text-[11px] font-semibold text-[color:var(--sf-cobalt)] hover:underline"
        @click="selectedBin = null"
      >
        Clear strike filter
      </button>
    </div>

    <!-- Order Book List & Expandable Fill Drawers -->
    <div v-if="visible.length" class="divide-y divide-[color:var(--sf-line)]">
      <!-- Desktop Column Header -->
      <div
        class="book-grid sf-mono hidden items-center gap-2 bg-[color:var(--sf-well-inset)] px-3.5 py-1.5 text-[10px] font-semibold uppercase tracking-[0.09em] text-[color:var(--sf-muted)]"
      >
        <span>You take</span>
        <span>Window</span>
        <span class="text-right">Strike</span>
        <span class="text-right" title="Each side's stake: the most either can win or lose">
          Margin
        </span>
        <span class="text-right">Fill by</span>
        <span class="text-right">Action</span>
      </div>

      <!-- Rows -->
      <div v-for="row in visible" :key="row.offer.box.boxId" class="book-entry">
        <div
          class="book-grid book-row grid cursor-pointer grid-cols-2 items-center gap-x-2 gap-y-1.5 px-3.5 py-1 text-[12px] transition-colors"
          :class="[
            expandedId === row.offer.box.boxId ? 'is-expanded' : '',
            row.issue || row.pending ? 'opacity-70' : ''
          ]"
          role="button"
          tabindex="0"
          :aria-expanded="expandedId === row.offer.box.boxId"
          @click="toggleExpand(row.offer.box.boxId)"
          @keydown.enter.self.prevent="toggleExpand(row.offer.box.boxId)"
          @keydown.space.self.prevent="toggleExpand(row.offer.box.boxId)"
        >
          <!-- 1. Taker Side -->
          <div class="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <span
              class="sf-mono inline-flex items-center gap-1 rounded-[6px] border px-2 py-0.5 text-[11px] font-bold"
              :class="
                row.takerLong
                  ? 'border-[color:var(--sf-line-bid)] bg-[color:var(--sf-bid-soft)] text-[color:var(--sf-bid)]'
                  : 'border-[color:var(--sf-line-ask)] bg-[color:var(--sf-ask-soft)] text-[color:var(--sf-ask)]'
              "
            >
              <span aria-hidden="true">{{ row.takerLong ? "▲" : "▼" }}</span>
              <span>{{ row.takerLong ? "Long" : "Short" }}</span>
            </span>
            <span
              v-if="row.mine"
              class="sf-mono rounded-[5px] border border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt-soft)] px-1.5 py-[1px] text-[9.5px] font-semibold uppercase text-[color:var(--sf-cobalt)]"
            >
              Yours
            </span>
            <span
              v-else-if="row.pending"
              class="sf-mono rounded-[5px] bg-[color:var(--sf-cobalt-soft)] px-1.5 py-[1px] text-[9.5px] font-semibold uppercase text-[color:var(--sf-cobalt)]"
            >
              Pending
            </span>
          </div>

          <!-- 2. Window + Visual WindowStrip -->
          <div class="min-w-0">
            <div class="sf-mono flex flex-wrap items-baseline gap-1.5 font-semibold text-[color:var(--sf-ink)]">
              <span>{{ formatWindow(row.offer.terms, blocks) }}</span>
              <span class="text-[10.5px] font-normal text-[color:var(--sf-muted)]">
                {{ formatEpochsCount(row.offer.terms.length, blocks, true) }}
              </span>
            </div>
            <div class="flex items-center gap-2">
              <div
                class="flex h-1 min-w-4 max-w-16 flex-1 overflow-hidden rounded-full bg-[color:var(--sf-well-inset)]"
                :title="`Window runs ~${formatSpanBlocks(row.offer.terms.length * EPOCH_LENGTH)}`"
              >
                <span
                  class="bg-[color:var(--sf-line-strong)]"
                  :style="{ width: `${windowStripLeadPct(row.offer)}%` }"
                />
                <span
                  class="flex-1"
                  :class="row.takerLong ? 'bg-[color:var(--sf-bid)]' : 'bg-[color:var(--sf-ask)]'"
                />
              </div>
              <span class="sf-mono text-[10.5px] text-[color:var(--sf-muted)]">
                <span class="sr-only">Starts in</span>
                {{ formatStartsIn(row.offer.terms.start, currentEpoch, height, blocks) }}
              </span>
            </div>
          </div>

          <!-- Strike and relative difficulty -->
          <div class="sf-mono font-bold text-[color:var(--sf-ink)] book-number">
            <span class="mobile-label">Strike</span>
            {{ formatDifficulty(row.offer.terms.strike, 2) }}
            <div
              class="sf-mono text-[10.5px] font-semibold leading-tight"
              :class="
                row.implied === null
                  ? 'text-[color:var(--sf-muted)]'
                  : isFavorable(row.implied, row.takerLong)
                    ? 'text-[color:var(--sf-bid)]'
                    : 'text-[color:var(--sf-muted)]'
              "
              :title="
                isFavorable(row.implied, row.takerLong)
                  ? 'This strike starts favorable for the taker at current difficulty'
                  : 'Strike relative to current difficulty'
              "
            >
              {{ formatMove(row.implied, 1) }} <span v-if="row.implied !== null">vs now</span>
            </div>
          </div>

          <!-- 6. Margin -->
          <div
            class="sf-mono font-semibold text-[color:var(--sf-ink)] book-number"
            :title="`Taker locks ${formatAmount(row.takerLitNeeded, 2)} LIT (margin + ${formatAmount(SIDE_FEE, 2)} LIT fees)`"
          >
            <span class="mobile-label">Margin</span>
            {{ formatLitCompact(row.stake, 1) }}
            <span class="text-[10.5px] font-normal text-[color:var(--sf-muted)]">LIT</span>
          </div>

          <!-- 7. Fill By -->
          <div
            class="sf-mono text-[11.5px] text-[color:var(--sf-muted)] book-number"
            :title="`Fill deadline: block ${formatInteger(row.deadline)}`"
          >
            <span class="mobile-label">Fill by</span>
            <template v-if="row.issue">
              <span class="text-[color:var(--sf-warn)]">
                {{ row.issue === "Offer expired." ? "Expired" : "Closed" }}
              </span>
            </template>
            <template v-else-if="blocks || !height">
              #{{ formatInteger(row.deadline) }}
            </template>
            <template v-else>
              ~{{ formatSpanBlocks(Math.max(0, row.deadline - height)) }}
            </template>
          </div>

          <!-- 8. Quick Action / Expand Chevron -->
          <div class="flex items-center justify-end gap-1.5">
            <button
              v-if="row.mine && !row.pending"
              type="button"
              class="sf-btn-outline rounded-lg px-2.5 py-1 text-[11.5px]"
              :disabled="!canCancel"
              @click.stop="emit('cancel', row.offer)"
            >
              Cancel
            </button>
            <button
              v-else-if="!row.pending && !row.issue"
              type="button"
              class="rounded-lg px-2.5 py-1 text-[11.5px] font-semibold"
              :class="row.takerLong ? 'sf-btn-bid' : 'sf-btn-ask'"
              :disabled="!canFill"
              @click.stop="emit('fill', row.offer)"
            >
              {{ connected ? "Fill" : "Preview" }}
            </button>
            <span
              class="grid h-7 w-7 place-items-center rounded-lg text-[color:var(--sf-muted)] transition-transform duration-200"
              :class="expandedId === row.offer.box.boxId ? 'rotate-180 text-[color:var(--sf-cobalt)]' : ''"
              aria-hidden="true"
            >
              <chevron-down-icon class="h-4 w-4" />
            </span>
          </div>
        </div>

        <!-- Expandable Inline Fill & Payoff Drawer (matches customWebDocs FillDrawer) -->
        <transition name="sf-drawer">
          <div
            v-if="expandedId === row.offer.box.boxId"
            class="border-t border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)]/65 px-4 py-4"
          >
            <div class="grid gap-4 min-[1250px]:grid-cols-[1fr_1.15fr]">
              <!-- Left: Complete Quote Telemetry -->
              <div class="flex flex-col justify-between gap-3">
                <div class="space-y-3">
                  <div class="flex flex-wrap items-center gap-2">
                    <span
                      class="sf-mono inline-flex items-center gap-1 rounded-[6px] border px-2 py-0.5 text-[11px] font-bold"
                      :class="
                        row.takerLong
                          ? 'border-[color:var(--sf-line-bid)] bg-[color:var(--sf-bid-soft)] text-[color:var(--sf-bid)]'
                          : 'border-[color:var(--sf-line-ask)] bg-[color:var(--sf-ask-soft)] text-[color:var(--sf-ask)]'
                      "
                    >
                      {{ row.takerLong ? "▲ You go long" : "▼ You go short" }}
                    </span>
                    <span class="text-[12px] text-[color:var(--sf-muted)]">
                      {{
                        row.takerLong
                          ? "Profits when window average finishes above strike."
                          : "Profits when window average finishes below strike."
                      }}
                    </span>
                  </div>

                  <dl
                    class="grid grid-cols-2 gap-x-4 gap-y-2 rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-card)] p-3.5 text-[12px]"
                  >
                    <div>
                      <dt class="text-[10.5px] text-[color:var(--sf-muted)]">Your margin</dt>
                      <dd class="sf-mono font-semibold text-[color:var(--sf-ink)]">
                        {{ formatAmount(row.stake, 2) }} LIT
                      </dd>
                    </div>
                    <div>
                      <dt class="text-[10.5px] text-[color:var(--sf-muted)]">Each 1% move</dt>
                      <dd class="sf-mono font-semibold text-[color:var(--sf-ink)]">
                        ±{{ formatAmount(perPercentLit(row.stake), 2) }} LIT
                      </dd>
                    </div>
                    <div>
                      <dt class="text-[10.5px] text-[color:var(--sf-muted)]">Most you can win</dt>
                      <dd class="sf-mono font-semibold text-[color:var(--sf-bid)]">
                        +{{ formatAmount(row.stake, 2) }} LIT
                      </dd>
                    </div>
                    <div>
                      <dt class="text-[10.5px] text-[color:var(--sf-muted)]">Most you can lose</dt>
                      <dd class="sf-mono font-semibold text-[color:var(--sf-ask)]">
                        −{{ formatAmount(row.takerLitNeeded, 2) }} LIT
                      </dd>
                    </div>
                    <div>
                      <dt class="text-[10.5px] text-[color:var(--sf-muted)]">You lock now</dt>
                      <dd class="sf-mono font-semibold text-[color:var(--sf-ink)]">
                        {{ formatAmount(row.takerLitNeeded, 2) }} LIT
                        <span class="text-[10.5px] font-normal text-[color:var(--sf-muted)]">
                          · {{ formatAmount(row.takerErgNeeded, 4) }} ERG
                        </span>
                      </dd>
                    </div>
                    <div>
                      <dt class="text-[10.5px] text-[color:var(--sf-muted)]">
                        At today’s difficulty
                      </dt>
                      <dd
                        class="sf-mono font-semibold"
                        :class="
                          row.pnlAtNow === null
                            ? 'text-[color:var(--sf-muted)]'
                            : row.pnlAtNow >= 0n
                              ? 'text-[color:var(--sf-bid)]'
                              : 'text-[color:var(--sf-ask)]'
                        "
                      >
                        {{
                          row.pnlAtNow === null
                            ? "—"
                            : `${formatAmountSigned(row.pnlAtNow, 2)} LIT`
                        }}
                      </dd>
                    </div>
                    <div class="col-span-2 border-t border-[color:var(--sf-line)] pt-2">
                      <dt class="text-[10.5px] text-[color:var(--sf-muted)]">Estimated window</dt>
                      <dd class="sf-mono font-semibold text-[color:var(--sf-ink)]">
                        {{ windowDatesText(row.offer) }}
                        <span class="font-normal text-[color:var(--sf-muted)]">
                          · {{ formatEpochsCount(row.offer.terms.length, blocks) }}
                        </span>
                      </dd>
                    </div>
                  </dl>

                  <p class="text-[11.5px] leading-relaxed text-[color:var(--sf-muted)]">
                    On-chain notional is
                    <span class="sf-mono font-semibold text-[color:var(--sf-ink-2)]">
                      {{ formatAmount(row.offer.terms.notional, 0) }} LIT
                    </span>
                    (5× margin). A {{ formatAmount(SIDE_FEE, 2) }} LIT protocol fee funds difficulty
                    recording and settlement and is not returned.
                  </p>
                </div>

                <div class="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    v-if="row.mine && !row.pending"
                    type="button"
                    class="sf-btn-ask rounded-xl px-4 py-2 text-[12.5px]"
                    :disabled="!canCancel"
                    @click="emit('cancel', row.offer)"
                  >
                    Cancel &amp; return {{ formatAmount(row.offer.lit, 2) }} LIT
                  </button>
                  <button
                    v-else-if="!row.pending && !row.issue"
                    type="button"
                    class="rounded-xl px-4 py-2 text-[12.5px]"
                    :class="row.takerLong ? 'sf-btn-bid' : 'sf-btn-ask'"
                    :disabled="!canFill"
                    @click="emit('fill', row.offer)"
                  >
                    {{
                      connected
                        ? `Review & fill · lock ${formatAmount(row.takerLitNeeded, 2)} LIT`
                        : "Preview fill"
                    }}
                  </button>
                  <a
                    class="sf-btn-outline inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-[12px]"
                    :href="boxUrlFor(row.offer.box.boxId, row.offer.box.transactionId, 'lithos')"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <span>Explorer</span>
                    <external-link-icon class="h-3.5 w-3.5" />
                  </a>
                  <button
                    type="button"
                    class="ml-auto text-[12px] font-medium text-[color:var(--sf-muted)] hover:text-[color:var(--sf-ink)]"
                    @click="expandedId = null"
                  >
                    Close
                  </button>
                </div>
              </div>

              <!-- Right: Interactive Payout Curve -->
              <div
                class="rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-card)] p-3.5"
              >
                <forward-payout-preview
                  :terms="row.offer.terms"
                  :long="row.takerLong"
                  :fee="row.takerLitNeeded > row.stake ? row.takerLitNeeded - row.stake : SIDE_FEE"
                  :reference-difficulty="referenceDifficulty"
                  compact
                />
              </div>
            </div>
          </div>
        </transition>
      </div>
    </div>

    <!-- Empty State -->
    <div v-else class="px-4 py-5 text-center">
      <p class="text-[13px] text-[color:var(--sf-muted)]">
        {{
          !live
            ? "Syncing live difficulty forward offers from Hergmes…"
            : rows.length === 0
              ? "No open offers on the book yet."
              : "No offers match these filters."
        }}
      </p>
      <div class="mt-3 flex flex-wrap items-center justify-center gap-2">
        <button
          v-if="hasActiveFilters"
          type="button"
          class="sf-btn-outline rounded-xl px-3.5 py-1.5 text-[12px]"
          @click="resetFilters"
        >
          Clear filters
        </button>
        <button
          type="button"
          class="sf-btn-cobalt rounded-xl px-3.5 py-1.5 text-[12px]"
          @click="emit('open-create')"
        >
          Create an offer
        </button>
      </div>
    </div>

    <!-- Footer & Pager -->
    <div
      v-if="visible.length"
      class="flex flex-wrap items-center justify-between gap-2 border-t border-[color:var(--sf-line)] bg-[color:var(--sf-well-soft)]/30 px-3.5 py-1.5 text-[11.5px] text-[color:var(--sf-muted)]"
    >
      <span>
        <template v-if="filtered.length > 0">
          Showing {{ formatInteger(page * pageSize + 1) }}–{{
            formatInteger(Math.min(filtered.length, (page + 1) * pageSize))
          }}
          of {{ formatInteger(filtered.length) }}
        </template>
      </span>

      <div v-if="pages > 1" class="sf-mono flex items-center gap-1">
        <button
          type="button"
          class="sf-btn-outline grid h-6 w-6 place-items-center rounded-lg text-[12px] disabled:opacity-40"
          :disabled="page === 0"
          aria-label="First page"
          @click="page = 0"
        >
          «
        </button>
        <button
          type="button"
          class="sf-btn-outline grid h-6 w-6 place-items-center rounded-lg text-[12px] disabled:opacity-40"
          :disabled="page === 0"
          aria-label="Previous page"
          @click="page--"
        >
          ‹
        </button>
        <span class="px-2 text-[11px] font-semibold text-[color:var(--sf-ink-2)]">
          {{ page + 1 }} / {{ pages }}
        </span>
        <button
          type="button"
          class="sf-btn-outline grid h-6 w-6 place-items-center rounded-lg text-[12px] disabled:opacity-40"
          :disabled="page + 1 >= pages"
          aria-label="Next page"
          @click="page++"
        >
          ›
        </button>
        <button
          type="button"
          class="sf-btn-outline grid h-6 w-6 place-items-center rounded-lg text-[12px] disabled:opacity-40"
          :disabled="page + 1 >= pages"
          aria-label="Last page"
          @click="page = pages - 1"
        >
          »
        </button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.book-row:hover {
  background: var(--sf-well-soft);
}

.book-row.is-expanded {
  background: rgba(var(--sf-cobalt-rgb), 0.06);
}

.mobile-label {
  display: block;
  font-size: 9.5px;
  font-weight: 600;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--sf-dim);
}

.offer-book {
  container-type: inline-size;
}

@container (min-width: 570px) {
  .mobile-label {
    display: none;
  }
  .book-grid {
    display: grid;
    grid-template-columns: minmax(86px, 0.7fr) minmax(123px, 2fr) minmax(72px, 0.65fr) minmax(60px, 0.65fr) minmax(65px, 0.7fr) minmax(90px, 0.8fr);
  }
  .book-number {
    text-align: right;
  }
}

.sf-drawer-enter-active {
  transition:
    opacity 0.22s var(--sf-ease),
    transform 0.24s var(--sf-ease);
}
.sf-drawer-leave-active {
  transition:
    opacity 0.14s ease,
    transform 0.14s ease;
}
.sf-drawer-enter-from,
.sf-drawer-leave-to {
  opacity: 0;
  transform: translateY(-6px);
}
</style>
