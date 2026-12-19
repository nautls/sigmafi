<script setup lang="ts">
import {
  ArrowDownRightIcon,
  ArrowRightIcon,
  ArrowUpRightIcon,
  CalendarIcon,
  ChevronDownIcon,
  RotateCcwIcon
} from "@zhuowenli/vue-feather-icons";
import { computed, onUnmounted, ref, watch } from "vue";
import {
  difficultyMove,
  epochEnd,
  epochStart,
  estimateHeightDate,
  formatAmount,
  formatAmountSigned,
  formatDifficulty,
  formatInteger,
  formatMove,
  formatShortDate,
  formatSpanBlocks,
  formatWindow,
  nextEstimateConfidence,
  parseDifficulty,
  parseLit
} from "../forwardFormat";
import ForwardPayoutPreview from "./ForwardPayoutPreview.vue";
import { DISABLE_LITHOS_TX_SIGNING } from "@/constants";
import type { ForwardAction } from "@/services/lithos/forwardWallet";
import {
  createIssue,
  EPOCH_LENGTH,
  epochOf,
  type ForwardTerms,
  type ForwardWindow,
  lastFillHeight,
  MAX_LEAD,
  MAX_WINDOW,
  MIN_LEAD,
  payout,
  POSITION_ERG,
  SIDE_FEE,
  sideLit,
  STANDARD_WINDOWS,
  standardStarts,
  TX_FEE
} from "@/services/lithos/forwards";
import type { NextDifficulty } from "@/services/lithos/nextDifficulty";
import { useWalletStore } from "@/stories";

const props = defineProps<{
  height?: number;
  referenceDifficulty: bigint | null;
  average: bigint | null;
  next: NextDifficulty | null;
  showBlocks: boolean;
  ready: boolean;
}>();
const emit = defineEmits<{
  review: [action: Extract<ForwardAction, { kind: "create" }>];
  window: [value: ForwardWindow];
  strike: [value: bigint | null];
  side: [long: boolean];
}>();
const wallet = useWalletStore();
const long = ref(true);
watch(long, (value) => emit("side", value), { immediate: true });
const preset = ref<(typeof STANDARD_WINDOWS)[number] | "custom">(16);
const start = ref(0);
const customLength = ref(16);
const customExpiry = ref<number | "">();
const marginInput = ref("200");
const strikeField = ref<HTMLInputElement>();
const strikeInput = ref("");
const edited = ref(false);
const nextTipFlash = ref(false);
let nextTipTimer: number | undefined;
onUnmounted(() => window.clearTimeout(nextTipTimer));

const nextConfidence = computed(() => (props.next ? nextEstimateConfidence(props.next) : null));

function useNextStrike() {
  if (!props.next) return;
  setStrike(props.next.difficulty);
  nextTipFlash.value = true;
  window.clearTimeout(nextTipTimer);
  nextTipTimer = window.setTimeout(() => {
    nextTipFlash.value = false;
  }, 2200);
}

const posting = computed(() => (props.height ? epochOf(props.height + 1) : null));
const earliest = computed(() => (posting.value === null ? 0 : posting.value + MIN_LEAD));
const latest = computed(() => (posting.value === null ? 0 : posting.value + MAX_LEAD));
const starts = computed(() =>
  props.height && preset.value !== "custom" ? standardStarts(props.height, preset.value) : []
);
const length = computed(() =>
  preset.value === "custom" ? Number(customLength.value) : preset.value
);

watch(
  [posting, preset],
  ([ep, series], [, old]) => {
    if (ep === null) return;
    if (series === "custom") {
      if (old !== undefined && old !== "custom") customLength.value = old;
      if (!start.value) start.value = earliest.value;
    } else if (series !== old || !starts.value.includes(start.value)) {
      start.value = starts.value[0];
    }
  },
  { immediate: true }
);
watch(start, () => (customExpiry.value = undefined));
watch([start, length], ([s, l]) => emit("window", { start: Number(s), length: l }), {
  immediate: true
});

function setStrike(d: bigint | null) {
  if (!d) return;
  edited.value = true;
  strikeInput.value = formatDifficulty(d, 4).replace(/T$/, "");
}
watch(
  () => props.referenceDifficulty,
  (d) => {
    if (!edited.value && d) strikeInput.value = formatDifficulty(d, 4).replace(/T$/, "");
  },
  { immediate: true }
);
const explicitUnit = computed(() => /[kmgtpe]$/i.test(strikeInput.value));
const strike = computed(() => parseDifficulty(strikeInput.value + (explicitUnit.value ? "" : "T")));
watch(strike, (value) => emit("strike", value), { immediate: true });
const stake = computed(() => parseLit(marginInput.value));
const terms = computed<ForwardTerms>(() => ({
  start: Number(start.value),
  length: length.value,
  notional: (stake.value ?? 0n) * 5n,
  strike: strike.value ?? 0n
}));
const cutoff = computed(() => lastFillHeight(Number(start.value)));
const expiry = computed(() =>
  typeof customExpiry.value === "number" && Number.isFinite(customExpiry.value)
    ? customExpiry.value
    : Math.min(cutoff.value, (props.height ?? 0) + EPOCH_LENGTH + 1)
);
const strikeVsNow = computed(() =>
  strike.value && props.referenceDifficulty
    ? difficultyMove(strike.value, props.referenceDifficulty)
    : null
);
const strikeWarning = computed(() => {
  if (strikeVsNow.value === null) return "";
  const adverse = long.value ? strikeVsNow.value : -strikeVsNow.value;
  if (adverse < 0.1) return "";
  const moveLabel = formatMove(strikeVsNow.value, 1);
  return adverse >= 0.2
    ? `Strike is ${moveLabel} vs current difficulty — ${
        long.value ? "Long" : "Short"
      } starts at max loss at current difficulty.`
    : `Strike is ${moveLabel} vs current difficulty — ${
        long.value ? "Long" : "Short"
      } starts ${Math.round(adverse * 100)}% out of the money before fees.`;
});
const error = computed(() => {
  if (!props.height) return "";
  if (length.value < 1 || length.value > MAX_WINDOW || !Number.isInteger(length.value))
    return "Choose a length of 1–120 whole epochs.";
  if (!Number.isInteger(start.value) || start.value < earliest.value || start.value > latest.value)
    return `Choose a start from epoch ${formatInteger(earliest.value)} to ${formatInteger(latest.value)}.`;
  if (strikeInput.value && !strike.value)
    return "Enter a positive strike in trillions, for example 62.5.";
  if (marginInput.value && !stake.value)
    return "Enter a positive LIT margin with up to 9 decimals.";
  if (
    !Number.isInteger(expiry.value) ||
    expiry.value <= props.height + 1 ||
    expiry.value > cutoff.value
  )
    return `Expiry must be between blocks ${props.height + 2} and ${cutoff.value}.`;
  if (!strike.value || !stake.value) return "";
  return createIssue(terms.value, expiry.value, props.height);
});
const example = computed(() => {
  if (!props.height || error.value || !stake.value || !strike.value) return null;
  const sum = (strike.value * BigInt(length.value) * 105n) / 100n;
  const shift = payout(terms.value, sum);
  return (long.value ? shift : -shift) - SIDE_FEE;
});

const clock = computed(() => props.height && { height: props.height, now: Date.now() });
function dates(s: number) {
  if (
    !clock.value ||
    !Number.isInteger(s) ||
    s < earliest.value ||
    s > latest.value ||
    !Number.isInteger(length.value) ||
    length.value < 1 ||
    length.value > MAX_WINDOW
  )
    return "—";
  const { height, now } = clock.value;
  const at = (h: number) => formatShortDate(estimateHeightDate(h, height, now));
  return `${at(epochStart(s))} – ${at(epochEnd(s + length.value - 1))}`;
}

function submit() {
  if (!wallet.connected) {
    void wallet.connect("nautilus");
    return;
  }
  if (
    !props.ready ||
    !props.height ||
    !strike.value ||
    !stake.value ||
    error.value ||
    DISABLE_LITHOS_TX_SIGNING
  )
    return;
  emit("review", {
    kind: "create",
    makerLong: long.value,
    terms: terms.value,
    expiry: expiry.value
  });
}

function reset() {
  long.value = true;
  preset.value = 16;
  start.value = props.height ? standardStarts(props.height, 16)[0] : 0;
  customExpiry.value = undefined;
  marginInput.value = "200";
  edited.value = false;
  strikeInput.value = props.referenceDifficulty
    ? formatDifficulty(props.referenceDifficulty, 4).replace(/T$/, "")
    : "";
}
defineExpose({
  clearMargin: () => (marginInput.value = ""),
  focusStrike: () => {
    strikeField.value?.focus();
    strikeField.value?.select();
  }
});
</script>

<template>
  <form
    class="df-surface offer-form"
    :class="long ? 'long' : 'short'"
    aria-labelledby="ticket-heading"
    novalidate
    @submit.prevent="submit"
  >
    <span class="tone-wash" aria-hidden="true" />
    <div class="ticket-head flex items-center justify-between">
      <h2 id="ticket-heading" class="sf-display">New offer</h2>
      <button
        type="button"
        class="reset"
        aria-label="Reset offer"
        title="Reset offer"
        @click="reset"
      >
        <rotate-ccw-icon size="16" />
      </button>
    </div>
    <div class="sides" role="group" aria-label="Your side">
      <button type="button" :aria-pressed="long" @click="long = true">
        <arrow-up-right-icon size="19" /> Long
      </button>
      <button type="button" :aria-pressed="!long" @click="long = false">
        <arrow-down-right-icon size="19" /> Short
      </button>
    </div>
    <p class="side-hint">
      {{ long ? "Long" : "Short" }} gains <b>{{ long ? "above" : "below" }}</b> the strike, before
      fees.
    </p>

    <fieldset>
      <div class="field-title">
        <span>Contract length</span>
        <span class="label-sm">{{
          length >= 1 && length <= MAX_WINDOW
            ? "~" + formatSpanBlocks(length * EPOCH_LENGTH)
            : "1–120 epochs"
        }}</span>
      </div>
      <div class="presets" role="group" aria-label="Contract length in epochs">
        <button
          v-for="n in STANDARD_WINDOWS"
          :key="n"
          type="button"
          :aria-pressed="preset === n"
          :aria-label="`${n} ${n === 1 ? 'epoch' : 'epochs'}`"
          @click="preset = n"
        >
          {{ n }} ep
        </button>
        <button type="button" :aria-pressed="preset === 'custom'" @click="preset = 'custom'">
          Custom
        </button>
      </div>
    </fieldset>
    <div v-if="preset === 'custom'" class="field-pair">
      <label
        >Start epoch
        <input
          v-model.number="start"
          type="number"
          inputmode="numeric"
          :min="earliest"
          :max="latest"
          step="1"
        />
      </label>
      <label
        >Epochs
        <input
          v-model.number="customLength"
          type="number"
          inputmode="numeric"
          min="1"
          :max="MAX_WINDOW"
          step="1"
        />
      </label>
    </div>

    <div class="schedule">
      <div class="field-title">
        <span>Est. dates</span>
        <span v-if="start && dates(start) !== '—'" class="label-sm"
          >{{ showBlocks ? "Blocks" : length === 1 ? "Epoch" : "Epochs" }}
          {{ formatWindow(terms, showBlocks) }}</span
        >
      </div>
      <label v-if="preset !== 'custom'" class="well">
        <calendar-icon size="16" />
        <select
          v-model.number="start"
          aria-label="Estimated contract dates"
          :disabled="!starts.length"
        >
          <option v-if="!starts.length" :value="0">Waiting for chain…</option>
          <option v-for="s in starts" :key="s" :value="s">{{ dates(s) }}</option>
        </select>
        <chevron-down-icon size="16" />
      </label>
      <div v-else class="custom-dates">{{ dates(start) }}</div>
    </div>

    <div class="field-pair">
      <div>
        <div class="field-title">
          <label for="df-strike-input">Strike difficulty</label>
          <span v-if="strikeVsNow !== null" class="label-sm">{{ formatMove(strikeVsNow, 1) }}</span>
        </div>
        <div class="well">
          <input
            id="df-strike-input"
            ref="strikeField"
            v-model.trim="strikeInput"
            placeholder="62.5"
            type="text"
            inputmode="decimal"
            spellcheck="false"
            maxlength="25"
            autocomplete="off"
            @input="edited = true"
          />
          <span v-if="!explicitUnit" title="Trillions">T</span>
        </div>
        <div class="quick">
          <button
            type="button"
            :disabled="!referenceDifficulty"
            @click="setStrike(referenceDifficulty)"
          >
            Now
          </button>
          <button
            type="button"
            :disabled="!average"
            :title="`Trailing ${length}-epoch average`"
            @click="setStrike(average)"
          >
            MA {{ length }}
          </button>
          <div class="next-wrap" :class="{ flashed: nextTipFlash }">
            <button
              type="button"
              :disabled="!next"
              :aria-label="
                next && nextConfidence
                  ? `Use next epoch’s difficulty as the strike (${nextConfidence.label} confidence, ${nextConfidence.pct}% of epoch complete)`
                  : 'Use next epoch’s difficulty as the strike'
              "
              @click="useNextStrike"
            >
              Next
            </button>
            <div v-if="next && nextConfidence" class="next-tip sf-popover" role="tooltip">
              <span class="tip-title">Next epoch {{ next.exact ? "final" : "estimate" }}</span>
              <span class="conf-pill" :class="`conf-${nextConfidence.level}`">
                <i />{{ nextConfidence.label }} · {{ nextConfidence.pct }}%
              </span>
            </div>
          </div>
        </div>
      </div>
      <div>
        <label for="df-margin-input">Your margin</label>
        <div class="well">
          <input
            id="df-margin-input"
            v-model.trim="marginInput"
            type="text"
            inputmode="decimal"
            placeholder="0"
            autocomplete="off"
            maxlength="24"
          />
          <span>LIT</span>
        </div>
        <div class="quick">
          <button
            v-for="amount in ['100', '500', '1000']"
            :key="amount"
            type="button"
            @click="marginInput = amount"
          >
            {{ formatInteger(Number(amount)) }}
          </button>
        </div>
      </div>
    </div>

    <details v-if="height && cutoff >= height + 2 && start <= latest" class="deadline">
      <summary>
        Offer expires
        <span>~{{ formatSpanBlocks(expiry - height) }} <chevron-down-icon size="14" /></span>
      </summary>
      <label
        >Last fill block
        <input
          v-model.number="customExpiry"
          type="number"
          inputmode="numeric"
          :placeholder="String(expiry)"
          :min="height + 2"
          :max="cutoff"
        />
      </label>
      <p>
        Block {{ formatInteger(height + 2) }} to {{ formatInteger(cutoff) }}. Cancel an unfilled
        offer in your portfolio to unlock the funds.
      </p>
      <button type="button" class="default-expiry" @click="customExpiry = undefined">
        Use default expiry
      </button>
    </details>
    <div v-if="height && error" class="error" role="alert">{{ error }}</div>
    <template v-else>
      <div v-if="strikeWarning" class="warning" role="status">{{ strikeWarning }}</div>
      <details v-if="example !== null" class="preview">
        <summary>
          <span>If the average is 5% above strike</span>
          <span :style="{ color: example >= 0 ? 'var(--sf-bid)' : 'var(--sf-ask)' }"
            >{{ formatAmountSigned(example) }} LIT <chevron-down-icon size="14"
          /></span>
        </summary>
        <forward-payout-preview
          :terms="terms"
          :long="long"
          :reference-difficulty="referenceDifficulty"
          :initial-move="5"
          :show-scenarios="false"
          compact
        />
      </details>
    </template>
    <div class="total">
      <div class="field-title">
        <span>Total to lock</span
        ><strong>{{ stake ? formatAmount(sideLit(terms)) : "—" }} LIT</strong>
      </div>
      <p>
        Includes {{ formatAmount(SIDE_FEE) }} LIT fee if filled ·
        {{ formatAmount(POSITION_ERG / 2n + TX_FEE) }} ERG separately
      </p>
    </div>
    <button
      class="submit"
      :class="long ? 'sf-btn-bid' : 'sf-btn-ask'"
      type="submit"
      :disabled="
        DISABLE_LITHOS_TX_SIGNING ||
        (wallet.connected && (!height || !ready || !strike || !stake || !!error))
      "
    >
      {{
        DISABLE_LITHOS_TX_SIGNING
          ? "Signing disabled"
          : !wallet.connected
            ? "Connect wallet"
            : !ready
              ? "Waiting for market…"
              : long
                ? "Review long offer"
                : "Review short offer"
      }}
      <arrow-right-icon size="17" />
    </button>
  </form>
</template>

<style scoped>
.offer-form {
  position: relative;
  min-width: 0;
  isolation: isolate;
  padding: 16px var(--inset) var(--inset);
  border-radius: 26px 8px 26px 26px;
  display: flex;
  flex-direction: column;
  gap: 13px;
}
.offer-form::before,
.tone-wash {
  content: "";
  position: absolute;
  inset: 0;
  border-radius: inherit;
  z-index: -1;
  pointer-events: none;
  transition: opacity 0.36s var(--sf-ease);
}
.offer-form::before {
  background:
    linear-gradient(90deg, transparent 8%, rgba(var(--sf-bid-rgb), 0.65) 55%, transparent 94%) top /
      100% 2px no-repeat,
    radial-gradient(ellipse 85% 200px at 90% -10%, var(--sf-bid-soft), transparent);
}
.tone-wash {
  opacity: 0;
  background:
    linear-gradient(90deg, transparent 8%, rgba(var(--sf-ask-rgb), 0.68) 55%, transparent 94%) top /
      100% 2px no-repeat,
    radial-gradient(ellipse 85% 200px at 90% -10%, var(--sf-ask-soft), transparent);
}
.offer-form.short::before {
  opacity: 0;
}
.offer-form.short .tone-wash {
  opacity: 1;
}
.long {
  --tone: var(--sf-bid);
  --soft: var(--sf-bid-soft);
  --edge: var(--sf-line-bid);
  --glow: var(--sf-bid-glow);
  --df-spot-rgb: var(--sf-bid-rgb);
  --df-hover-border: var(--sf-line-bid);
}
.short {
  --tone: var(--sf-ask);
  --soft: var(--sf-ask-soft);
  --edge: var(--sf-line-ask);
  --glow: var(--sf-ask-glow);
  --df-spot-rgb: var(--sf-ask-rgb);
  --df-hover-border: var(--sf-line-ask);
}
h2 {
  font-size: 21px;
  font-weight: 650;
}
.reset {
  width: 32px;
  height: 32px;
  display: grid;
  place-items: center;
  color: var(--sf-muted);
  border-radius: 9px;
}
.reset:hover {
  background: var(--sf-well);
  color: var(--sf-ink);
  transform: rotate(-22deg);
}
.sides,
.field-pair {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
.sides {
  position: relative;
  isolation: isolate;
  gap: 6px;
  background: var(--sf-well-soft);
  padding: 4px;
  border-radius: 14px;
}
.sides::before {
  content: "";
  position: absolute;
  top: 4px;
  bottom: 4px;
  left: 4px;
  width: calc(50% - 7px);
  border-radius: 11px;
  pointer-events: none;
  z-index: 0;
  background-color: color-mix(in srgb, var(--soft) 52%, var(--sf-card));
  border: 1px solid var(--edge);
  box-shadow:
    var(--sf-rim-top),
    0 6px 18px -8px var(--glow),
    var(--sf-shadow-card);
  transition:
    transform 0.28s var(--sf-spring),
    background-color 0.24s var(--sf-ease),
    border-color 0.24s var(--sf-ease),
    box-shadow 0.24s var(--sf-ease);
}
.short .sides::before {
  transform: translateX(calc(100% + 6px));
}
.sides button,
.submit {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  min-height: 40px;
  border-radius: 11px;
  font: 650 15px var(--sf-font-display);
  border: 1px solid transparent;
}
.sides button {
  position: relative;
  z-index: 1;
  color: var(--sf-muted);
}
.sides button svg {
  transition: transform 0.22s var(--sf-ease);
}
.sides button[aria-pressed="true"] {
  color: var(--tone);
}
.sides button:first-child:hover {
  color: var(--sf-bid);
}
.sides button:first-child:hover svg {
  transform: translate(1.5px, -1.5px);
}
.sides button:last-child:hover {
  color: var(--sf-ask);
}
.sides button:last-child:hover svg {
  transform: translate(1.5px, 1.5px);
}
.side-hint {
  margin-top: -6px;
  font-size: 12px;
  color: var(--sf-muted);
  line-height: 1.5;
}
.side-hint b {
  color: var(--tone);
}
.field-title,
summary,
summary span {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
}
.field-title,
label,
summary {
  font-weight: 600;
  font-size: 12.5px;
  color: var(--sf-ink-2);
}
label,
.schedule,
fieldset,
.field-pair > * {
  min-width: 0;
}
.presets,
.quick {
  display: flex;
  gap: 5px;
  margin-top: 6px;
}
.presets button,
.quick button {
  font-size: 12px;
  min-height: 34px;
  flex: auto;
  border-radius: 9px;
  background: var(--sf-well-soft);
  border: 1px solid transparent;
  color: var(--sf-ink-2);
  font-weight: 550;
}
.presets button:hover,
.quick button:hover:not(:disabled),
.presets button[aria-pressed="true"] {
  color: var(--sf-cobalt);
  background: var(--sf-cobalt-soft);
  border-color: var(--sf-line-cobalt);
}
.quick {
  gap: 3px;
  margin-top: 3px;
}
.quick button {
  min-height: 26px;
  font-size: 11px;
  background: none;
  color: var(--sf-muted);
  border-radius: 7px;
}
.next-wrap {
  position: relative;
  display: flex;
  flex: auto;
}
.next-wrap button {
  width: 100%;
}
.next-tip {
  position: absolute;
  bottom: calc(100% + 7px);
  left: 50%;
  z-index: 30;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 6px 9px;
  border-radius: 10px;
  white-space: nowrap;
  pointer-events: none;
  opacity: 0;
  transform: translate(-50%, 4px) scale(0.96);
  transition:
    opacity 0.18s var(--sf-ease),
    transform 0.2s var(--sf-spring);
}
.next-wrap:hover .next-tip,
.next-wrap.flashed .next-tip,
.next-wrap:has(button:focus-visible) .next-tip {
  opacity: 1;
  transform: translate(-50%, 0) scale(1);
}
.tip-title {
  font-size: 10.5px;
  font-weight: 550;
  color: var(--sf-muted);
  line-height: 1.2;
}
.conf-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 1.5px 7px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 650;
  line-height: 1.35;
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
.well,
input[type="number"] {
  display: flex;
  align-items: center;
  gap: 9px;
  border: 1px solid var(--sf-line-strong);
  border-radius: 11px;
  margin-top: 6px;
  background: var(--sf-well-soft);
  box-shadow: var(--sf-well-shadow);
  padding: 0 11px;
  min-height: 42px;
  color: var(--sf-muted);
  transition:
    border-color 0.18s,
    box-shadow 0.18s;
}
.well:hover,
.well:focus-within,
input[type="number"]:hover,
input[type="number"]:focus,
input[type="number"]:focus-visible {
  border-color: var(--sf-line-cobalt);
  box-shadow: 0 0 0 3px var(--sf-cobalt-soft);
}
input:focus,
input:focus-visible,
select:focus,
select:focus-visible {
  outline: none;
}
input,
select {
  width: 100%;
  min-width: 0;
  background: none;
  color: var(--sf-ink);
  font-size: 16px;
  font-weight: 600;
  height: 40px;
  font-variant-numeric: tabular-nums;
}
input[type="number"] {
  color: var(--sf-ink);
}
select {
  appearance: none;
  font-size: 13px;
  cursor: pointer;
  padding: 0 30px 0 37px;
}
.well:has(select) {
  position: relative;
  padding: 0;
}
.well svg {
  position: absolute;
  pointer-events: none;
  left: 12px;
}
.well svg:last-child {
  left: auto;
  right: 10px;
}
option {
  background: var(--sf-card);
}
.custom-dates {
  margin-top: 4px;
}
details {
  font-size: 12px;
  color: var(--sf-muted);
}
summary {
  list-style: none;
  cursor: pointer;
  min-height: 30px;
}
summary::-webkit-details-marker {
  display: none;
}
summary:hover {
  color: var(--sf-cobalt);
}
summary svg {
  transition: transform 0.22s;
}
details[open] summary svg {
  transform: rotate(180deg);
}
.deadline {
  margin-top: -7px;
}
.deadline summary span {
  color: var(--sf-muted);
}
.deadline p {
  margin-top: 6px;
}
.default-expiry {
  color: var(--sf-cobalt);
  margin-top: 6px;
}
.preview {
  background: var(--sf-well-soft);
  border-radius: 12px 12px 5px 12px;
  padding: 6px 12px;
  margin-top: -5px;
}
.preview summary {
  font-size: 12px;
  font-weight: 500;
}
.preview summary span:last-child {
  font-weight: 650;
}
.preview[open] summary {
  margin-bottom: 12px;
}
.total {
  border-top: 1px solid var(--sf-line);
  padding-top: 10px;
}
.total strong {
  font: 600 22px/1.2 var(--sf-font-serif);
  color: var(--sf-ink);
  letter-spacing: -0.025em;
}
.total p {
  font-size: 11.5px;
  color: var(--sf-muted);
  margin-top: 3px;
}
.submit {
  height: 45px;
  border-radius: 14px 14px 6px 14px;
  font-size: 14px;
}
.submit svg {
  transition: transform 0.25s;
}
.submit:hover:not(:disabled) svg {
  transform: translateX(3px);
}
.error {
  font-size: 12px;
  color: var(--sf-danger);
}
.warning {
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--sf-warn);
  background: color-mix(in srgb, var(--sf-warn) 12%, transparent);
  border: 1px solid color-mix(in srgb, var(--sf-warn) 35%, transparent);
  border-radius: 10px;
  padding: 8px 10px;
}
@media (max-width: 980px) {
  .offer-form {
    gap: 14px;
    padding-top: 13px;
  }
  .offer-form::before {
    background: radial-gradient(ellipse 85% 200px at 90% -10%, var(--sf-bid-soft), transparent);
  }
  .tone-wash {
    background: radial-gradient(ellipse 85% 200px at 90% -10%, var(--sf-ask-soft), transparent);
  }
  .ticket-head {
    display: contents;
  }
  .ticket-head h2 {
    display: none;
  }
  .sides {
    margin-right: 47px;
  }
  .reset {
    position: absolute;
    top: 17px;
    right: var(--inset);
    width: 40px;
    height: 40px;
  }
  .quick button {
    min-height: 34px;
  }
  .presets button {
    min-height: 39px;
  }
  .deadline summary {
    min-height: 38px;
  }
  select {
    font-size: 14px;
  }
}
@media (min-width: 981px) and (max-height: 850px) {
  .offer-form {
    gap: 10px;
    padding-block: 12px 16px;
  }
  .side-hint {
    margin-top: -4px;
  }
  .total {
    padding-top: 8px;
  }
}
@media (max-width: 400px) {
  .offer-form {
    padding-inline: 13px;
  }
  .field-pair {
    gap: 9px;
  }
  .quick button {
    font-size: 10.5px;
  }
  .presets button {
    font-size: 11.5px;
  }
  select {
    font-size: 12px;
  }
}
</style>
