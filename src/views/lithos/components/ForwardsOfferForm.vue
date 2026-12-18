<script setup lang="ts">
import { AlertTriangleIcon, ChevronDownIcon, LockIcon, RotateCcwIcon } from "@zhuowenli/vue-feather-icons";
import { computed, ref, watch } from "vue";
import {
  difficultyMove,
  epochEnd,
  epochStart,
  estimateHeightDate,
  formatAmount,
  formatDifficulty,
  formatDifficultyInput,
  formatEpochAt,
  formatEpochsCount,
  formatInteger,
  formatLitCompact,
  formatMove,
  formatShortDate,
  formatSpanBlocks,
  formatWindow,
  parseDifficulty,
  parseLit,
  perPercentLit,
  scaleDifficulty,
  SHORT_WINDOW_EPOCHS,
  SHORT_WINDOW_MAX_MARGIN
} from "../forwardFormat";
import ForwardPayoutPreview from "./ForwardPayoutPreview.vue";
import { DISABLE_LITHOS_TX_SIGNING } from "@/constants";
import type { ForwardAction } from "@/services/lithos/forwardWallet";
import {
  createIssue,
  EPOCH_LENGTH,
  lastFillHeight,
  margin,
  MAX_LEAD,
  MAX_WINDOW,
  MIN_LEAD,
  POSITION_ERG,
  SIDE_FEE,
  sideLit,
  TX_FEE,
  windowEnd
} from "@/services/lithos/forwards";
import type { ForwardOffer, ForwardTerms } from "@/services/lithos/forwards";
import { useWalletStore } from "@/stories";

const props = defineProps<{
  currentEpoch: number | null;
  creationEpoch: number | null;
  height?: number;
  referenceDifficulty: bigint | null;
  activeOffers: readonly { offer: ForwardOffer; mine: boolean }[];
  offerLive: boolean;
  createReady: boolean;
  busy: boolean;
  showBlocks: boolean;
}>();

const emit = defineEmits<{
  review: [action: Extract<ForwardAction, { kind: "create" }>];
}>();

const wallet = useWalletStore();

const LENGTH_PRESETS = [1, 4, 8, 40, 80, 120] as const;
const STRIKE_STEPS = [-0.05, -0.02, 0, 0.02, 0.05] as const;
const MARGIN_PRESETS = ["100", "200", "1000", "2000"] as const;

const makerLong = ref(true);
const strikeInput = ref("");
const strikeEdited = ref(false);
const marginInput = ref("200");
const start = ref<number | undefined>(undefined);
const length = ref(8);
const customExpiry = ref<number | undefined>(undefined);

const minStart = computed(() =>
  props.creationEpoch === null ? null : props.creationEpoch + MIN_LEAD
);
const maxStart = computed(() =>
  props.creationEpoch === null ? null : props.creationEpoch + MAX_LEAD
);

// Initialize strike in clean compact SI notation (e.g. "6.427T", never a raw 14-digit integer)
watch(
  () => props.referenceDifficulty,
  (val) => {
    if (val && !strikeEdited.value) {
      strikeInput.value = formatDifficultyInput(val, 3);
    }
  },
  { immediate: true }
);

// Initialize and clamp start epoch as chain advances
watch(
  [minStart, maxStart],
  ([minS, maxS]) => {
    if (minS === null || maxS === null) return;
    if (start.value === undefined) {
      start.value = minS;
    } else if (start.value < minS) {
      start.value = minS;
    } else if (start.value > maxS) {
      start.value = maxS;
    }
  },
  { immediate: true }
);

const minExpiry = computed(() => (props.height ? props.height + 2 : null));
const maxExpiry = computed(() =>
  start.value !== undefined && Number.isInteger(start.value)
    ? lastFillHeight(start.value)
    : null
);

const expiry = computed<number | undefined>({
  get: () => {
    if (minExpiry.value === null || maxExpiry.value === null || !props.height) return undefined;
    const raw = customExpiry.value ?? props.height + 1 + EPOCH_LENGTH;
    return Math.min(maxExpiry.value, Math.max(minExpiry.value, raw));
  },
  set: (val) => {
    customExpiry.value = val;
  }
});

const parsedStrike = computed(() => parseDifficulty(strikeInput.value));
const parsedMargin = computed(() => parseLit(marginInput.value));

const terms = computed<ForwardTerms>(() => ({
  strike: parsedStrike.value ?? 0n,
  notional: (parsedMargin.value ?? 0n) * 5n,
  start: Number(start.value ?? 0),
  length: Number(length.value)
}));

const stake = computed(() => margin(terms.value));
const totalLockLit = computed(() => (stake.value > 0n ? sideLit(terms.value) : 0n));
const offerErg = POSITION_ERG / 2n;
const strikeMove = computed(() =>
  props.referenceDifficulty && parsedStrike.value
    ? difficultyMove(parsedStrike.value, props.referenceDifficulty)
    : null
);

const shortWindowCapped = computed(() => length.value < SHORT_WINDOW_EPOCHS);
const overShortCap = computed(
  () => shortWindowCapped.value && stake.value > SHORT_WINDOW_MAX_MARGIN
);

const createError = computed(() => {
  if (!props.height) return "Waiting for chain height.";
  if (strikeInput.value && parsedStrike.value === null) {
    return "Enter a valid difficulty like 6T, 6.42T, or 500G.";
  }
  if (marginInput.value && parsedMargin.value === null) {
    return "Enter a valid LIT margin amount.";
  }
  return createIssue(terms.value, Number(expiry.value), props.height);
});

// Timeline percentages (now | lead | window) matching customWebDocs Timeline
const timeline = computed(() => {
  if (props.currentEpoch === null || start.value === undefined || !props.height) return null;
  const lead = Math.max(1, start.value - props.currentEpoch);
  const total = lead + length.value;
  const nowPct = Math.max(3, (1 / total) * 100);
  const leadPct = Math.max(3, ((lead - 1) / total) * 100);
  const winPct = Math.max(8, 100 - nowPct - leadPct);
  const startDate = estimateHeightDate(epochStart(start.value), props.height);
  const endDate = estimateHeightDate(epochEnd(windowEnd(terms.value)), props.height);
  return {
    nowPct,
    leadPct,
    winPct,
    startDate: formatShortDate(startDate),
    endDate: formatShortDate(endDate),
    startsInBlocks: Math.max(0, epochStart(start.value) - props.height - 1)
  };
});

// Similar offers in the book (matching customWebDocs Similar component)
const similarOffers = computed(() => {
  if (start.value === undefined) return [];
  const targetStart = start.value;
  return props.activeOffers
    .filter(
      ({ offer, mine }) =>
        !mine &&
        offer.terms.length === length.value &&
        Math.abs(offer.terms.start - targetStart) <= 3
    )
    .sort(
      (a, b) =>
        Math.abs(a.offer.terms.start - targetStart) - Math.abs(b.offer.terms.start - targetStart) ||
        (a.offer.terms.strike < b.offer.terms.strike ? -1 : 1)
    )
    .slice(0, 6);
});

function isMoreCompetitive(other: ForwardOffer): boolean {
  if (!parsedStrike.value || other.makerLong !== makerLong.value) return false;
  if (other.terms.strike === parsedStrike.value) return false;
  return makerLong.value
    ? other.terms.strike > parsedStrike.value
    : other.terms.strike < parsedStrike.value;
}

function applyStrikeOffset(frac: number) {
  if (!props.referenceDifficulty) return;
  strikeEdited.value = true;
  const target = frac === 0 ? props.referenceDifficulty : scaleDifficulty(props.referenceDifficulty, frac);
  strikeInput.value = formatDifficultyInput(target, 3);
}

function nudgeStart(delta: number) {
  if (start.value === undefined || minStart.value === null || maxStart.value === null) return;
  start.value = Math.min(maxStart.value, Math.max(minStart.value, start.value + delta));
}

function submit() {
  if (!props.createReady || createError.value || props.busy || expiry.value === undefined) return;
  emit("review", {
    kind: "create",
    makerLong: makerLong.value,
    terms: terms.value,
    expiry: expiry.value
  });
}

function clearMargin() {
  marginInput.value = "";
}

function onDockPointerMove(e: MouseEvent) {
  const el = e.currentTarget as HTMLElement;
  const r = el.getBoundingClientRect();
  el.style.setProperty("--spot-x", `${e.clientX - r.left}px`);
  el.style.setProperty("--spot-y", `${e.clientY - r.top}px`);
}

function setStartEpoch(epoch: number) {
  if (minStart.value === null || maxStart.value === null) return;
  start.value = Math.min(maxStart.value, Math.max(minStart.value, epoch));
  customExpiry.value = undefined;
}

defineExpose({ clearMargin, setStartEpoch });
</script>

<template>
  <div class="space-y-2.5">
    <form
      class="sf-action-dock rounded-[22px] rounded-tr-[8px]"
      :data-tone="makerLong ? 'bid' : 'ask'"
      @mousemove="onDockPointerMove"
      @submit.prevent="submit"
    >
      <div class="sf-panel-head flex items-center justify-between gap-2 px-3 py-1.5">
        <h2 class="sf-display text-[17px] font-bold text-[color:var(--sf-ink)]">Create Offer</h2>
        <span
          v-if="referenceDifficulty"
          class="sf-mono rounded-[7px] border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] px-2 py-0.5 text-[11px] text-[color:var(--sf-muted)]"
        >
          Spot {{ formatDifficulty(referenceDifficulty, 2) }}
        </span>
      </div>

      <div class="space-y-2 px-3 py-2.5">
        <div class="grid grid-cols-2 gap-2" role="group" aria-label="Offer side">
          <button
            type="button"
            class="side-tile sf-bento rounded-xl rounded-tl-[6px] px-2.5 py-1 text-center"
            :class="makerLong ? 'is-selected tone-bid' : ''"
            :aria-pressed="makerLong"
            title="Wins when average difficulty is above the strike"
            @mousemove="onDockPointerMove"
            @click="makerLong = true"
          >
            <span class="sf-display text-[13.5px] font-bold text-[color:var(--sf-bid)]">
              ▲ Long Difficulty
            </span>
          </button>

          <button
            type="button"
            class="side-tile sf-bento rounded-xl rounded-tr-[6px] px-2.5 py-1 text-center"
            :class="!makerLong ? 'is-selected tone-ask' : ''"
            :aria-pressed="!makerLong"
            title="Wins when average difficulty is below the strike"
            @mousemove="onDockPointerMove"
            @click="makerLong = false"
          >
            <span class="sf-display text-[13.5px] font-bold text-[color:var(--sf-ask)]">
              ▼ Short Difficulty
            </span>
          </button>
        </div>

        <!-- Strike and margin -->
        <div class="grid grid-cols-2 gap-2.5">
          <!-- Strike Difficulty -->
          <div class="min-w-0 space-y-1">
            <div class="flex flex-wrap items-center justify-between gap-x-1">
              <label
                for="df-strike-input"
                class="sf-mono text-[10px] font-semibold uppercase tracking-[0.1em] text-[color:var(--sf-muted)]"
              >
                Strike
              </label>
              <span
                v-if="strikeMove !== null"
                class="sf-mono text-[10px] font-semibold"
                :class="
                  strikeMove === 0
                    ? 'text-[color:var(--sf-muted)]'
                    : strikeMove > 0
                      ? 'text-[color:var(--sf-bid)]'
                      : 'text-[color:var(--sf-ask)]'
                "
              >
                {{ formatMove(strikeMove, 2) }} vs now
              </span>
            </div>

            <div
              class="sf-input-well flex h-8 items-center justify-between rounded-lg px-2.5"
              :data-tone="strikeInput && parsedStrike === null ? 'ask' : makerLong ? 'bid' : 'ask'"
            >
              <input
                id="df-strike-input"
                v-model.trim="strikeInput"
                type="text"
                spellcheck="false"
                placeholder="e.g. 6.43T"
                title="Use compact difficulty units, such as 6.43T or 500G"
                class="sf-mono w-full min-w-0 bg-transparent text-[14px] font-bold text-[color:var(--sf-ink)] placeholder-[color:var(--sf-dim)] outline-none"
                required
                @input="strikeEdited = true"
              />
            </div>

            <div class="grid grid-cols-5 gap-1">
              <button
                v-for="st in STRIKE_STEPS"
                :key="st"
                type="button"
                class="sf-mono min-w-0 rounded-md border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] py-0.5 text-[10px] font-semibold text-[color:var(--sf-muted)] transition-colors hover:border-[color:var(--sf-line-cobalt)] hover:text-[color:var(--sf-cobalt)] disabled:opacity-40"
                :disabled="!referenceDifficulty"
                @click="applyStrikeOffset(st)"
              >
                {{ st === 0 ? "Now" : formatMove(st, 0) }}
              </button>
            </div>
          </div>

          <!-- Margin (Your Stake) -->
          <div class="min-w-0 space-y-1">
            <div class="flex flex-wrap items-center justify-between gap-x-1">
              <label
                for="df-margin-input"
                class="sf-mono text-[10px] font-semibold uppercase tracking-[0.1em] text-[color:var(--sf-muted)]"
              >
                Margin
              </label>
              <span v-if="stake > 0n" class="sf-mono text-[10px] text-[color:var(--sf-muted)]" title="LIT transferred per 1% move">
                ±{{ formatLitCompact(perPercentLit(stake), 2) }} / 1%
              </span>
            </div>

            <div
              class="sf-input-well flex h-8 items-center justify-between rounded-lg px-2.5"
              :data-tone="overShortCap || (marginInput && parsedMargin === null) ? 'ask' : 'cobalt'"
            >
              <input
                id="df-margin-input"
                v-model.trim="marginInput"
                inputmode="decimal"
                placeholder="200"
                class="sf-mono w-full min-w-0 bg-transparent text-[14px] font-bold text-[color:var(--sf-ink)] placeholder-[color:var(--sf-dim)] outline-none"
                required
              />
              <span class="sf-mono ml-2 text-[11.5px] font-semibold text-[color:var(--sf-muted)]">
                LIT
              </span>
            </div>

            <div class="grid grid-cols-4 gap-1">
              <button
                v-for="preset in MARGIN_PRESETS"
                :key="preset"
                type="button"
                class="sf-mono min-w-0 rounded-md border py-0.5 text-[10px] font-semibold transition-colors"
                :class="
                  marginInput === preset
                    ? 'border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt-soft)] text-[color:var(--sf-cobalt)]'
                    : 'border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] text-[color:var(--sf-muted)] hover:border-[color:var(--sf-line-strong)] hover:text-[color:var(--sf-ink)]'
                "
                @click="marginInput = preset"
              >
                {{ formatInteger(Number(preset)) }}
              </button>
            </div>
          </div>
        </div>

        <div class="rounded-xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)]/60 px-2.5 py-2">
          <!-- Window start -->
          <div class="space-y-1.5">
            <div class="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
              <span
                class="sf-mono text-[10px] font-semibold uppercase tracking-[0.1em] text-[color:var(--sf-muted)]"
              >
                Window starts
              </span>
              <div class="flex items-center gap-1.5">
                <span class="sf-mono text-[11.5px] font-semibold text-[color:var(--sf-ink)]">
                  <template v-if="start !== undefined">
                    {{ formatEpochAt(start, showBlocks) }}
                    <span v-if="timeline" class="font-normal text-[color:var(--sf-muted)]">
                      · in ~{{ formatSpanBlocks(timeline.startsInBlocks) }}
                    </span>
                  </template>
                  <template v-else>—</template>
                </span>
                <button
                  type="button"
                  class="sf-btn-outline grid h-5 w-5 place-items-center rounded-md text-[12px] font-bold"
                  :disabled="start === undefined || minStart === null || start <= minStart"
                  aria-label="Earlier start epoch"
                  @click="nudgeStart(-1)"
                >
                  −
                </button>
                <button
                  type="button"
                  class="sf-btn-outline grid h-5 w-5 place-items-center rounded-md text-[12px] font-bold"
                  :disabled="start === undefined || maxStart === null || start >= maxStart"
                  aria-label="Later start epoch"
                  @click="nudgeStart(1)"
                >
                  +
                </button>
              </div>
            </div>

            <input
              v-if="minStart !== null && maxStart !== null && start !== undefined"
              v-model.number="start"
              type="range"
              :min="minStart"
              :max="maxStart"
              step="1"
              class="sf-range block"
              aria-label="Window start epoch"
              title="Windows open at least 2 epochs ahead"
            />
          </div>

          <!-- Window length -->
          <div class="mt-2 space-y-1.5 border-t border-[color:var(--sf-line)] pt-1">
            <div class="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
              <span
                class="sf-mono text-[10px] font-semibold uppercase tracking-[0.1em] text-[color:var(--sf-muted)]"
              >
                Window length
              </span>
              <span class="sf-mono text-[11.5px] font-semibold text-[color:var(--sf-ink)]">
                {{ formatEpochsCount(length, showBlocks) }}
                <span class="font-normal text-[color:var(--sf-muted)]">
                  · ~{{ formatSpanBlocks(length * EPOCH_LENGTH) }}
                </span>
              </span>
            </div>

            <input
              v-model.number="length"
              type="range"
              min="1"
              :max="MAX_WINDOW"
              step="1"
              class="sf-range block"
              aria-label="Window length in epochs"
            />

            <div class="flex flex-wrap items-center gap-1 pt-0.5">
              <button
                v-for="n in LENGTH_PRESETS"
                :key="n"
                type="button"
                :title="`${formatEpochsCount(n, false)} (~${formatSpanBlocks(n * EPOCH_LENGTH)})`"
                class="sf-mono rounded-[7px] border px-1.5 py-0.5 text-[10px] font-semibold transition-all"
                :class="
                  length === n
                    ? 'border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt-soft)] text-[color:var(--sf-cobalt)]'
                    : 'border-[color:var(--sf-line)] bg-[color:var(--sf-card)] text-[color:var(--sf-muted)] hover:border-[color:var(--sf-line-strong)] hover:text-[color:var(--sf-ink)]'
                "
                @click="length = n"
              >
                {{ showBlocks ? `${formatInteger(n * EPOCH_LENGTH)} blk` : `${n} ep` }}
              </button>
            </div>
          </div>
        </div>

        <div
          v-if="shortWindowCapped"
          class="flex items-start gap-2 rounded-xl border px-2.5 py-1.5 text-[11.5px] leading-relaxed"
          :class="
            overShortCap
              ? 'border-[color:var(--sf-line-ask)] bg-[color:var(--sf-ask-soft)]/55 text-[color:var(--sf-ask)]'
              : 'border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] text-[color:var(--sf-muted)]'
          "
        >
          <alert-triangle-icon class="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            Windows shorter than {{ formatEpochsCount(SHORT_WINDOW_EPOCHS, showBlocks) }} are capped
            at <strong class="sf-mono">{{ formatAmount(SHORT_WINDOW_MAX_MARGIN, 0) }} LIT</strong>
            margin per side.
          </span>
        </div>

        <details class="group self-start rounded-xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)]/60">
          <summary class="offer-details-summary flex-wrap gap-x-2 gap-y-1 px-2.5 py-1.5">
            <span class="sf-mono text-[10px] font-semibold uppercase tracking-[0.1em] text-[color:var(--sf-muted)]">
              Offer expiry
            </span>
            <span class="flex items-center gap-1.5">
              <span class="sf-mono text-[11px] font-semibold text-[color:var(--sf-ink)]">
                <template v-if="expiry !== undefined && height">
                  #{{ formatInteger(expiry) }}
                  <span class="font-normal text-[color:var(--sf-muted)]">
                    · in ~{{ formatSpanBlocks(Math.max(0, expiry - height - 1)) }}
                  </span>
                </template>
                <template v-else>—</template>
              </span>
              <chevron-down-icon class="h-3.5 w-3.5 shrink-0 text-[color:var(--sf-muted)] group-open:rotate-180" />
            </span>
          </summary>
          <div class="space-y-2 px-3 pb-3">
            <input
              v-if="minExpiry !== null && maxExpiry !== null && expiry !== undefined"
              v-model.number="expiry"
              type="range"
              :min="minExpiry"
              :max="maxExpiry"
              step="1"
              class="sf-range"
              aria-label="Offer expiry block height"
            />

            <div
              v-if="minExpiry !== null && maxExpiry !== null"
              class="sf-mono flex justify-between text-[10.5px] text-[color:var(--sf-dim)]"
            >
              <span>#{{ formatInteger(minExpiry) }} · soonest</span>
              <span>#{{ formatInteger(maxExpiry) }} · last fill</span>
            </div>
            <p class="text-[11px] leading-relaxed text-[color:var(--sf-muted)]">
              Defaults to 1 epoch (~4.3 h). You can cancel any unfilled offer.
            </p>
            <button
              v-if="customExpiry !== undefined"
              type="button"
              class="sf-mono inline-flex items-center gap-1 rounded-md border border-[color:var(--sf-line)] bg-[color:var(--sf-card)] px-1.5 py-0.5 text-[10px] text-[color:var(--sf-muted)] hover:text-[color:var(--sf-cobalt)]"
              @click="customExpiry = undefined"
            >
              <rotate-ccw-icon class="h-2.5 w-2.5" />
              Reset
            </button>
          </div>
          <div class="px-2.5 pb-2.5">
            <div
              v-if="timeline && start !== undefined"
              class="flex flex-col justify-center gap-1.5 rounded-lg border border-[color:var(--sf-line)] bg-[color:var(--sf-card)] p-2"
            >
              <div class="flex h-1.5 w-full overflow-hidden rounded-full bg-[color:var(--sf-well-inset)]">
                <span
                  class="bg-[color:var(--sf-cobalt)] transition-all duration-300"
                  :style="{ width: `${timeline.nowPct}%` }"
                  title="Current epoch"
                />
                <span
                  class="bg-[color:var(--sf-line-strong)] transition-all duration-300"
                  :style="{ width: `${timeline.leadPct}%` }"
                  title="Lead buffer before window opens"
                />
                <span
                  class="transition-all duration-300"
                  :class="makerLong ? 'bg-[color:var(--sf-bid)]' : 'bg-[color:var(--sf-ask)]'"
                  :style="{ width: `${timeline.winPct}%` }"
                  title="Settlement averaging window"
                />
              </div>
              <div class="sf-mono flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[11px]">
                <span class="text-[color:var(--sf-muted)]">
                  Now · {{ showBlocks && height ? `#${formatInteger(height)}` : `Ep ${formatInteger(currentEpoch ?? 0)}` }}
                </span>
                <span
                  class="font-semibold"
                  :class="makerLong ? 'text-[color:var(--sf-bid)]' : 'text-[color:var(--sf-ask)]'"
                >
                  {{ formatWindow(terms, showBlocks) }} · {{ timeline.startDate }} → {{ timeline.endDate }}
                </span>
              </div>
            </div>
          </div>
        </details>

        <div class="rounded-xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] px-2.5 py-1.5">
          <div class="flex flex-wrap items-baseline justify-between gap-x-2">
            <span class="sf-mono text-[10px] font-semibold uppercase tracking-[0.1em] text-[color:var(--sf-muted)]">
              You lock to post
            </span>
            <div class="flex items-baseline gap-1.5">
              <span class="sf-serif text-[25px] font-semibold leading-none tracking-[-0.03em] text-[color:var(--sf-ink)]">
                {{ totalLockLit > 0n ? formatAmount(totalLockLit, 2) : "—" }}
              </span>
              <span class="sf-mono text-[11px] font-semibold text-[color:var(--sf-muted)]">LIT</span>
            </div>
          </div>
          <div class="sf-mono text-[10.5px] text-[color:var(--sf-muted)]">
            Includes {{ formatAmount(SIDE_FEE, 2) }} LIT fee · {{ formatAmount(offerErg + TX_FEE, 4) }} ERG separately
          </div>
        </div>

        <div
          v-if="marginInput && createError"
          class="flex items-start gap-2 rounded-xl border border-[color:var(--sf-line-ask)] bg-[color:var(--sf-ask-soft)]/60 px-3 py-2 text-[11.5px] text-[color:var(--sf-ask)]"
          role="status"
        >
          <alert-triangle-icon class="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{{ createError }}</span>
        </div>

        <button
          v-if="!wallet.connected"
          type="button"
          class="sf-btn-cobalt flex h-9 w-full items-center justify-center gap-2 rounded-lg text-[12.5px]"
          @click="wallet.connect('nautilus')"
        >
          Connect Nautilus to Post Offer
        </button>

        <button
          v-else
          type="submit"
          class="flex h-9 w-full items-center justify-center gap-2 rounded-lg text-[12.5px] disabled:cursor-not-allowed disabled:opacity-45"
          :class="makerLong ? 'sf-btn-bid' : 'sf-btn-ask'"
          :disabled="!createReady || !!createError || busy"
        >
          <lock-icon v-if="DISABLE_LITHOS_TX_SIGNING" class="h-4 w-4" />
          <span>
            <template v-if="DISABLE_LITHOS_TX_SIGNING">Transaction Signing Disabled</template>
            <template v-else-if="totalLockLit > 0n">
              Review Offer · Lock {{ formatAmount(totalLockLit, 2) }} LIT
            </template>
            <template v-else>Review Offer</template>
          </span>
        </button>

        <details
          v-if="stake > 0n && parsedStrike"
          class="group rounded-xl border border-[color:var(--sf-line)] bg-[color:var(--sf-card)]"
        >
          <summary class="offer-details-summary px-2.5 py-1.5 text-[11.5px] font-semibold text-[color:var(--sf-ink-2)]">
            Payout preview
            <chevron-down-icon class="h-4 w-4 group-open:rotate-180" />
          </summary>
          <div class="space-y-2 px-2.5 pb-2.5">
            <dl class="grid grid-cols-2 gap-x-3 gap-y-2 rounded-xl border border-[color:var(--sf-line)] bg-[color:var(--sf-card)] p-2.5 text-[12px]">
              <div class="min-w-0">
                <dt class="text-[color:var(--sf-muted)]">Margin (your stake)</dt>
                <dd class="sf-mono font-semibold text-[color:var(--sf-ink)]">
                  {{ stake > 0n ? `${formatAmount(stake, 2)} LIT` : "—" }}
                </dd>
              </div>
              <div class="min-w-0">
                <dt class="text-[color:var(--sf-muted)]">Fees (not returned)</dt>
                <dd class="sf-mono font-semibold text-[color:var(--sf-ink-2)]">
                  {{ formatAmount(SIDE_FEE, 2) }} LIT
                </dd>
              </div>
              <div class="min-w-0">
                <dt class="text-[color:var(--sf-muted)]">Most you can win</dt>
                <dd class="sf-mono font-semibold text-[color:var(--sf-bid)]">
                  {{ stake > 0n ? `+${formatAmount(stake, 2)} LIT` : "—" }}
                </dd>
              </div>
              <div class="min-w-0">
                <dt class="text-[color:var(--sf-muted)]">Most you can lose</dt>
                <dd class="sf-mono font-semibold text-[color:var(--sf-ask)]">
                  {{ totalLockLit > 0n ? `−${formatAmount(totalLockLit, 2)} LIT` : "—" }}
                </dd>
              </div>
            </dl>
            <forward-payout-preview
              :terms="terms"
              :long="makerLong"
              :reference-difficulty="referenceDifficulty"
              compact
            />
          </div>
        </details>
      </div>
    </form>

    <details class="group sf-terminal-plate overflow-hidden rounded-[20px] rounded-br-[6px]">
      <summary class="offer-details-summary sf-panel-head gap-2 px-3.5 py-1.5">
        <span class="sf-display text-[14px] font-bold text-[color:var(--sf-ink)]">
          Similar offers
        </span>
        <span class="flex items-center gap-2 text-[color:var(--sf-muted)]">
          <span v-if="offerLive" class="sf-mono text-[10.5px]">
            {{ similarOffers.length }} shown
          </span>
          <chevron-down-icon class="h-4 w-4 shrink-0 group-open:rotate-180" />
        </span>
      </summary>

      <div v-if="similarOffers.length" class="divide-y divide-[color:var(--sf-line)] text-[12px]">
        <div
          class="sf-mono grid grid-cols-[minmax(50px,0.8fr)_minmax(0,1.6fr)_minmax(48px,0.8fr)_minmax(52px,0.8fr)] gap-2 bg-[color:var(--sf-well-inset)] px-4 py-1.5 text-[9.5px] font-semibold uppercase tracking-[0.08em] text-[color:var(--sf-muted)]"
        >
          <span>Maker</span>
          <span>Window</span>
          <span class="text-right">Strike</span>
          <span class="text-right">Margin</span>
        </div>
        <div
          v-for="{ offer } in similarOffers"
          :key="offer.box.boxId"
          class="grid grid-cols-[minmax(50px,0.8fr)_minmax(0,1.6fr)_minmax(48px,0.8fr)_minmax(52px,0.8fr)] items-center gap-2 px-4 py-2 transition-colors hover:bg-[color:var(--sf-well-soft)]"
        >
          <span
            class="sf-mono text-[11px] font-bold"
            :class="offer.makerLong ? 'text-[color:var(--sf-bid)]' : 'text-[color:var(--sf-ask)]'"
          >
            {{ offer.makerLong ? "▲ Long" : "▼ Short" }}
          </span>
          <span class="sf-mono truncate text-[11.5px] text-[color:var(--sf-ink-2)]">
            {{ formatWindow(offer.terms, showBlocks) }}
          </span>
          <span
            class="sf-mono text-right font-semibold"
            :class="
              isMoreCompetitive(offer)
                ? 'text-[color:var(--sf-cobalt)]'
                : 'text-[color:var(--sf-ink)]'
            "
            :title="
              isMoreCompetitive(offer)
                ? 'More attractive strike for takers on your side — fills ahead of yours'
                : undefined
            "
          >
            {{ formatDifficulty(offer.terms.strike, 2) }}
          </span>
          <span class="sf-mono text-right text-[11.5px] text-[color:var(--sf-muted)]">
            {{ formatLitCompact(margin(offer.terms), 0) }} LIT
          </span>
        </div>
      </div>
      <p v-else class="px-4 py-4 text-[12px] text-[color:var(--sf-muted)]">
        {{
          offerLive
            ? "No fillable offers with this length starting within 3 epochs — yours would lead this window."
            : "Waiting for live offers from Hergmes."
        }}
      </p>

      <p
        v-if="similarOffers.length"
        class="border-t border-[color:var(--sf-line)] bg-[color:var(--sf-well-soft)]/30 px-4 py-2 text-[11px] text-[color:var(--sf-muted)]"
      >
        Same-side strikes highlighted in blue suit takers better than yours and fill first.
      </p>
    </details>
  </div>
</template>

<style scoped>
.offer-details-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  cursor: pointer;
  list-style: none;
}

.offer-details-summary::-webkit-details-marker {
  display: none;
}

.side-tile {
  border: 1px solid var(--sf-line);
  background: var(--sf-well-inset);
  box-shadow: var(--sf-well-shadow);
  transition:
    border-color 0.22s var(--sf-ease),
    background-color 0.22s var(--sf-ease),
    box-shadow 0.24s var(--sf-ease),
    transform 0.22s var(--sf-ease);
}

.side-tile:hover {
  transform: translateY(-1px);
  border-color: var(--sf-line-strong);
}

.side-tile.is-selected.tone-bid {
  background: var(--sf-card);
  border-color: var(--sf-line-bid);
  box-shadow:
    var(--sf-rim-top),
    0 10px 26px -14px var(--sf-bid-glow);
}

.side-tile.is-selected.tone-ask {
  background: var(--sf-card);
  border-color: var(--sf-line-ask);
  box-shadow:
    var(--sf-rim-top),
    0 10px 26px -14px var(--sf-ask-glow);
}
</style>
