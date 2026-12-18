<script setup lang="ts">
import { ExternalLinkIcon } from "@zhuowenli/vue-feather-icons";
import { computed, ref } from "vue";
import {
  ACCUMULATOR_DEPOSIT,
  formatAmount,
  formatAmountSigned,
  formatDifficulty,
  formatInteger,
  formatMove,
  formatSpanBlocks,
  parseLit,
  perPercentLit,
  scaleDifficulty,
  SETTLE_REWARD,
  SHORT_WINDOW_EPOCHS,
  SHORT_WINDOW_MAX_MARGIN
} from "../forwardFormat";
import ForwardPayoutPreview from "./ForwardPayoutPreview.vue";
import {
  EPOCH_LENGTH,
  payout,
  RECORD_REWARD,
  SIDE_FEE
} from "@/services/lithos/forwards";
import type { ForwardTerms } from "@/services/lithos/forwards";

const props = defineProps<{
  pane: "overview" | "payout" | "terms" | "hedging";
  referenceDifficulty: bigint | null;
  showBlocks: boolean;
}>();

const STEPS = [
  {
    n: "01",
    title: "Offer",
    text: `A maker picks Long or Short, a strike difficulty, a 1–120 epoch window (~4 h to 3 weeks), and a LIT margin, locking margin + ${formatAmount(SIDE_FEE, 2)} LIT in protocol fees.`
  },
  {
    n: "02",
    title: "Fill",
    text: "A taker steps into the opposite side and locks matching margin. Every window starts at least 2 epochs ahead so neither side can trade on an already computable retarget."
  },
  {
    n: "03",
    title: "Record",
    text: `Once per epoch, anyone writes Ergo’s block-header difficulty into the on-chain 128-epoch accumulator and earns ${formatAmount(RECORD_REWARD, 0)} LIT. Lithos clients automate this.`
  },
  {
    n: "04",
    title: "Settle",
    text: `Once the window’s final epoch is recorded, anyone can settle the position for ${formatAmount(SETTLE_REWARD, 0)} LIT. Each 1% gap between window average and strike transfers 5% of margin.`
  }
] as const;

const GLOSSARY = [
  {
    term: "Epoch",
    desc: "Ergo retargets mining difficulty every 128 blocks (~4.3 hours). Each 128-block interval is one epoch."
  },
  {
    term: "Window",
    desc: "The contiguous span of 1–120 epochs whose arithmetic mean difficulty settles the contract."
  },
  {
    term: "Strike",
    desc: "The reference difficulty (e.g. 6.4T) that the window’s average difficulty is compared against."
  },
  {
    term: "Long & Short",
    desc: "Long profits when Ergo’s average difficulty finishes above the strike; Short profits when it finishes below."
  },
  {
    term: "Margin",
    desc: "Each party’s posted LIT stake — the maximum either side can win or lose (reached at a ±20% move)."
  },
  {
    term: "Fees",
    desc: `${formatAmount(SIDE_FEE, 2)} LIT per side (${formatAmount(ACCUMULATOR_DEPOSIT / 2n, 2)} LIT funds difficulty recording, ${formatAmount(SETTLE_REWARD / 2n, 2)} LIT pays the settler). Not returned.`
  }
] as const;

// ─── Interactive "Try It" Payout Explorer (matches customWebDocs Guide.js) ───
const explorerLong = ref(true);
const explorerMarginInput = ref("2000");
const explorerOutcomePct = ref(5);

const explorerStrike = computed(() => props.referenceDifficulty ?? 6_000_000_000_000n);
const explorerMargin = computed(() => parseLit(explorerMarginInput.value) ?? 0n);
const explorerTerms = computed<ForwardTerms>(() => ({
  strike: explorerStrike.value,
  notional: explorerMargin.value * 5n,
  start: 0,
  length: 1
}));
const explorerMean = computed(() =>
  scaleDifficulty(explorerStrike.value, explorerOutcomePct.value / 100)
);
const explorerShift = computed(() => {
  if (explorerMargin.value <= 0n) return 0n;
  const raw = payout(explorerTerms.value, explorerMean.value);
  return explorerLong.value ? raw : -raw;
});
const explorerReturn = computed(() => explorerMargin.value + explorerShift.value);
const explorerNet = computed(() => explorerShift.value - SIDE_FEE);

// ─── Miner Hedge Illustration (matches customWebDocs Guide.js) ───────────────
const hedgeRows = computed(() =>
  [
    { move: 0.08, label: "+8%" },
    { move: -0.08, label: "−8%" },
    { move: 0.3, label: "+30%" }
  ].map((h) => {
    const position = Math.max(-0.2, Math.min(0.2, h.move)) * 10_000;
    const income = 10_000 * (1 / (1 + h.move) - 1);
    return { ...h, position, income, net: position + income };
  })
);

function onCardPointerMove(e: MouseEvent) {
  const el = e.currentTarget as HTMLElement;
  const r = el.getBoundingClientRect();
  el.style.setProperty("--spot-x", `${e.clientX - r.left}px`);
  el.style.setProperty("--spot-y", `${e.clientY - r.top}px`);
}
</script>

<template>
  <div class="flex flex-col gap-3">
    <template v-if="pane === 'overview'">
      <!-- 1. Overview & 4-Step Lifecycle -->
      <section
        class="sf-terminal-plate overflow-hidden rounded-[22px] rounded-tl-[6px]"
        aria-labelledby="guide-intro-heading"
      >
        <div class="sf-panel-head flex flex-wrap items-center justify-between gap-2 px-5 py-3.5">
          <div>
            <div
              class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.11em] text-[color:var(--sf-cobalt)]"
            >
              Protocol Mechanics · Zero Oracle
            </div>
            <h2 id="guide-intro-heading" class="sf-display text-[18px] font-bold text-[color:var(--sf-ink)]">
              A Peer-to-Peer Forward on Ergo’s Average Difficulty
            </h2>
          </div>
          <a
            class="sf-btn-outline inline-flex h-8 items-center gap-1.5 rounded-xl px-3 text-[11.5px]"
            href="https://www.lithosprotocol.org/docs/extensions/difficulty-forwards"
            target="_blank"
            rel="noopener noreferrer"
          >
            <span>Full Spec</span>
            <external-link-icon class="h-3.5 w-3.5" />
          </a>
        </div>

        <div class="space-y-3 p-4">
          <p class="max-w-[82ch] text-[13px] leading-relaxed text-[color:var(--sf-ink-2)]">
            Two parties agree on a strike difficulty and a future epoch window. When the window closes,
            Ergo’s average difficulty over that window settles the forward directly from on-chain
            block headers — no liquidity pool, no external price oracle, and every gain is funded 1:1
            by the opposing side’s LIT margin.
          </p>

          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div
              v-for="(step, idx) in STEPS"
              :key="step.n"
              class="sf-bento step-card rounded-[16px] p-4"
              :class="idx === 0 ? 'rounded-tl-[6px]' : idx === 3 ? 'rounded-br-[6px]' : ''"
              @mousemove="onCardPointerMove"
            >
              <div class="flex items-center gap-2">
                <span
                  class="sf-mono grid h-6 w-6 place-items-center rounded-[6px] border border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt-soft)] text-[10.5px] font-bold text-[color:var(--sf-cobalt)]"
                >
                  {{ step.n }}
                </span>
                <h3 class="sf-display text-[15px] font-bold text-[color:var(--sf-ink)]">
                  {{ step.title }}
                </h3>
              </div>
              <p class="mt-2 text-[12px] leading-relaxed text-[color:var(--sf-muted)]">
                {{ step.text }}
              </p>
            </div>
          </div>
        </div>
      </section>

      <!-- 2. Rule KPI Bento Strip -->
      <div class="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div
          class="sf-bento rule-tile rounded-[18px] rounded-tl-[6px] px-4 py-3.5"
          @mousemove="onCardPointerMove"
        >
          <div class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.1em] text-[color:var(--sf-muted)]">
            Each 1% move
          </div>
          <div class="mt-1 flex items-baseline gap-1">
            <span class="sf-serif text-[28px] font-semibold leading-none text-[color:var(--sf-cobalt)]">
              5%
            </span>
            <span class="sf-mono text-[11px] text-[color:var(--sf-muted)]">of margin</span>
          </div>
          <div class="mt-1 text-[11px] text-[color:var(--sf-muted)]">
            Transfers linearly from losing to winning side
          </div>
        </div>

        <div class="sf-bento rule-tile rounded-[18px] px-4 py-3.5" @mousemove="onCardPointerMove">
          <div class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.1em] text-[color:var(--sf-muted)]">
            Payout cap
          </div>
          <div class="mt-1 flex items-baseline gap-1">
            <span class="sf-serif text-[28px] font-semibold leading-none text-[color:var(--sf-bid)]">
              ±20%
            </span>
            <span class="sf-mono text-[11px] text-[color:var(--sf-muted)]">diff move</span>
          </div>
          <div class="mt-1 text-[11px] text-[color:var(--sf-muted)]">
            Full margin transfers; larger moves stay capped
          </div>
        </div>

        <div class="sf-bento rule-tile rounded-[18px] px-4 py-3.5" @mousemove="onCardPointerMove">
          <div class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.1em] text-[color:var(--sf-muted)]">
            Window span
          </div>
          <div class="mt-1 flex items-baseline gap-1">
            <span class="sf-serif text-[26px] font-semibold leading-none text-[color:var(--sf-ink)]">
              {{ showBlocks ? `128–${formatInteger(120 * EPOCH_LENGTH)}` : "1–120" }}
            </span>
            <span class="sf-mono text-[11px] text-[color:var(--sf-muted)]">
              {{ showBlocks ? "blk" : "ep" }}
            </span>
          </div>
          <div class="mt-1 text-[11px] text-[color:var(--sf-muted)]">
            ~{{ formatSpanBlocks(EPOCH_LENGTH) }} to ~{{ formatSpanBlocks(120 * EPOCH_LENGTH) }}
          </div>
        </div>

        <div
          class="sf-bento rule-tile rounded-[18px] rounded-br-[6px] px-4 py-3.5"
          @mousemove="onCardPointerMove"
        >
          <div class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.1em] text-[color:var(--sf-muted)]">
            Protocol fees / side
          </div>
          <div class="mt-1 flex items-baseline gap-1">
            <span class="sf-serif text-[28px] font-semibold leading-none text-[color:var(--sf-ask)]">
              {{ formatAmount(SIDE_FEE, 2) }}
            </span>
            <span class="sf-mono text-[11px] text-[color:var(--sf-muted)]">LIT</span>
          </div>
          <div class="mt-1 text-[11px] text-[color:var(--sf-muted)]">
            {{ formatAmount(ACCUMULATOR_DEPOSIT / 2n, 2) }} record ·
            {{ formatAmount(SETTLE_REWARD / 2n, 2) }} settler
          </div>
        </div>
      </div>

    </template>

    <section
      v-else-if="pane === 'payout'"
      class="sf-action-dock rounded-[24px] rounded-tr-[8px]"
      :data-tone="explorerLong ? 'bid' : 'ask'"
      aria-labelledby="guide-explorer-heading"
      @mousemove="onCardPointerMove"
    >
      <div class="sf-panel-head flex flex-wrap items-center justify-between gap-2.5 px-5 py-3.5">
        <div>
          <div
            class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.11em] text-[color:var(--sf-cobalt)]"
          >
            Interactive Simulator
          </div>
          <h2 id="guide-explorer-heading" class="sf-display text-[17px] font-bold text-[color:var(--sf-ink)]">
            Try the Payout Math
          </h2>
        </div>

        <div class="flex flex-wrap items-center gap-2.5">
          <div class="sf-seg" role="group" aria-label="Simulated side">
            <button
              type="button"
              class="sf-seg-btn px-3 py-1 text-[11.5px]"
              :class="explorerLong ? 'is-active tone-bid' : ''"
              :aria-pressed="explorerLong"
              @click="explorerLong = true"
            >
              ▲ Long
            </button>
            <button
              type="button"
              class="sf-seg-btn px-3 py-1 text-[11.5px]"
              :class="!explorerLong ? 'is-active tone-ask' : ''"
              :aria-pressed="!explorerLong"
              @click="explorerLong = false"
            >
              ▼ Short
            </button>
          </div>

          <label
            class="sf-input-well flex h-8 w-36 items-center gap-1.5 rounded-[10px] px-2.5"
            :data-tone="explorerLong ? 'bid' : 'ask'"
          >
            <input
              v-model.trim="explorerMarginInput"
              inputmode="decimal"
              aria-label="Simulated margin in LIT"
              class="sf-mono w-full min-w-0 bg-transparent text-[12px] font-bold text-[color:var(--sf-ink)] outline-none"
            />
            <span class="sf-mono text-[10px] font-semibold text-[color:var(--sf-muted)]">LIT</span>
          </label>
        </div>
      </div>

      <div class="grid gap-3 p-4 lg:grid-cols-[1.2fr_0.8fr]">
        <div class="flex flex-col gap-3">
          <div class="space-y-1.5 rounded-xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] p-3">
            <div class="flex flex-wrap items-center justify-between gap-x-2 text-[12px]">
              <span class="sf-mono text-[10px] font-semibold uppercase tracking-[0.09em] text-[color:var(--sf-muted)]">
                Simulated window average
              </span>
              <span class="sf-mono font-bold text-[color:var(--sf-ink)]">
                {{ formatMove(explorerOutcomePct / 100, 1) }} vs strike ({{ formatDifficulty(explorerMean, 2) }})
              </span>
            </div>
            <input
              v-model.number="explorerOutcomePct"
              type="range"
              min="-30"
              max="30"
              step="0.5"
              class="sf-range"
              aria-label="Simulated difficulty outcome percentage"
            />
            <div class="sf-mono flex justify-between text-[10px] text-[color:var(--sf-dim)]">
              <span>−30%</span>
              <span>−20% cap</span>
              <span>0% strike</span>
              <span>+20% cap</span>
              <span>+30%</span>
            </div>
          </div>

          <forward-payout-preview
            v-if="explorerMargin > 0n"
            :terms="explorerTerms"
            :long="explorerLong"
            :marks="[{ move: explorerOutcomePct / 100, label: 'window avg', tone: 'cobalt' }]"
            :show-scrubber="false"
            :show-scenarios="false"
            compact
            :initial-move="explorerOutcomePct"
          />
        </div>

        <div class="flex flex-col justify-between gap-3 rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-card)] p-4">
          <div class="space-y-3">
            <span
              class="sf-mono inline-flex items-center gap-1 rounded-[6px] border px-2 py-0.5 text-[11px] font-bold"
              :class="
                explorerLong
                  ? 'border-[color:var(--sf-line-bid)] bg-[color:var(--sf-bid-soft)] text-[color:var(--sf-bid)]'
                  : 'border-[color:var(--sf-line-ask)] bg-[color:var(--sf-ask-soft)] text-[color:var(--sf-ask)]'
              "
            >
              {{ explorerLong ? "▲ You are Long" : "▼ You are Short" }}
            </span>

            <dl class="space-y-2 text-[12.5px]">
              <div class="flex items-center justify-between gap-2">
                <dt class="text-[color:var(--sf-muted)]">Strike difficulty</dt>
                <dd class="sf-mono font-semibold text-[color:var(--sf-ink)]">
                  {{ formatDifficulty(explorerStrike, 2) }}
                </dd>
              </div>
              <div class="flex items-center justify-between gap-2">
                <dt class="text-[color:var(--sf-muted)]">Window average</dt>
                <dd class="sf-mono font-semibold text-[color:var(--sf-ink)]">
                  {{ formatDifficulty(explorerMean, 2) }}
                </dd>
              </div>
              <div class="flex items-center justify-between gap-2">
                <dt class="text-[color:var(--sf-muted)]">Your margin</dt>
                <dd class="sf-mono font-semibold text-[color:var(--sf-ink)]">
                  {{ formatAmount(explorerMargin, 2) }} LIT
                </dd>
              </div>
              <div class="flex items-center justify-between gap-2 border-t border-[color:var(--sf-line)] pt-2">
                <dt class="text-[color:var(--sf-muted)]">Margin transfer</dt>
                <dd
                  class="sf-mono font-bold"
                  :class="
                    explorerShift >= 0n
                      ? 'text-[color:var(--sf-bid)]'
                      : 'text-[color:var(--sf-ask)]'
                  "
                >
                  {{ formatAmountSigned(explorerShift, 2) }} LIT
                </dd>
              </div>
              <div class="flex items-center justify-between gap-2">
                <dt class="text-[color:var(--sf-muted)]">Returned at settle</dt>
                <dd class="sf-mono font-semibold text-[color:var(--sf-ink)]">
                  {{ formatAmount(explorerReturn, 2) }} LIT
                </dd>
              </div>
              <div class="flex items-center justify-between gap-2">
                <dt class="text-[color:var(--sf-muted)]">Net after {{ formatAmount(SIDE_FEE, 2) }} LIT fee</dt>
                <dd
                  class="sf-mono font-bold"
                  :class="
                    explorerNet >= 0n
                      ? 'text-[color:var(--sf-bid)]'
                      : 'text-[color:var(--sf-ask)]'
                  "
                >
                  {{ formatAmountSigned(explorerNet, 2) }} LIT
                </dd>
              </div>
            </dl>
          </div>

          <p class="border-t border-[color:var(--sf-line)] pt-2.5 text-[11.5px] leading-relaxed text-[color:var(--sf-muted)]">
            <span class="sf-mono font-semibold text-[color:var(--sf-ink-2)]">
              ±{{ formatAmount(perPercentLit(explorerMargin), 2) }} LIT
            </span>
            for every 1% move{{
              Math.abs(explorerOutcomePct) > 20
                ? " — clamped at ±20% where full margin transfers."
                : "."
            }}
          </p>
        </div>
      </div>
    </section>

    <section
      v-else-if="pane === 'terms'"
      class="sf-terminal-plate overflow-hidden rounded-[22px] rounded-tl-[6px]"
      aria-labelledby="guide-terms-heading"
    >
      <div class="sf-panel-head px-5 py-3">
        <h2 id="guide-terms-heading" class="sf-display text-[16px] font-bold text-[color:var(--sf-ink)]">
          Key Terms
        </h2>
      </div>
      <dl class="grid grid-cols-1 gap-3 p-5 sm:grid-cols-2 lg:grid-cols-3">
        <div
          v-for="item in GLOSSARY"
          :key="item.term"
          class="rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)]/65 p-3.5"
        >
          <dt class="sf-display text-[14px] font-bold text-[color:var(--sf-ink)]">
            {{ item.term }}
          </dt>
          <dd class="mt-1 text-[12px] leading-relaxed text-[color:var(--sf-muted)]">
            {{ item.desc }}
          </dd>
        </div>
      </dl>
    </section>

    <!-- 5. Who It Is For (Miner Hedge) & What To Watch -->
    <div v-else class="grid grid-cols-1 gap-3 lg:grid-cols-2">
      <section class="sf-terminal-plate overflow-hidden rounded-[22px] rounded-bl-[6px]">
        <div class="sf-panel-head px-5 py-3">
          <h2 class="sf-display text-[16px] font-bold text-[color:var(--sf-ink)]">
            Who It Is For · Miner Hedge Example
          </h2>
        </div>
        <div class="space-y-3.5 p-5 text-[12.5px] leading-relaxed text-[color:var(--sf-ink-2)]">
          <p>
            <strong class="text-[color:var(--sf-bid)]">Miners hedging income:</strong> when network
            difficulty climbs, block rewards per hash drop. Going <strong>Long</strong> pays out as
            difficulty rises, smoothing revenue.
          </p>
          <p>
            <strong class="text-[color:var(--sf-ask)]">Counterparties &amp; traders:</strong> going
            <strong>Short</strong> earns margin when hashrate leaves or when hedging miners pay a
            premium above spot difficulty.
          </p>

          <div class="overflow-hidden rounded-2xl border border-[color:var(--sf-line)]">
            <div
              class="sf-mono grid grid-cols-4 bg-[color:var(--sf-well-inset)] px-3.5 py-2 text-[10px] font-semibold uppercase tracking-[0.08em] text-[color:var(--sf-muted)]"
            >
              <span>Window mean</span>
              <span class="text-right">Forward</span>
              <span class="text-right">Mining Δ</span>
              <span class="text-right">Net</span>
            </div>
            <div
              v-for="row in hedgeRows"
              :key="row.label"
              class="sf-mono grid grid-cols-4 border-t border-[color:var(--sf-line)] bg-[color:var(--sf-card)] px-3.5 py-2 text-[12px]"
            >
              <span class="font-semibold text-[color:var(--sf-ink)]">{{ row.label }}</span>
              <span
                class="text-right"
                :class="row.position >= 0 ? 'text-[color:var(--sf-bid)]' : 'text-[color:var(--sf-ask)]'"
              >
                {{ row.position >= 0 ? "+" : "−" }}{{ formatInteger(Math.round(Math.abs(row.position))) }}
              </span>
              <span
                class="text-right"
                :class="row.income >= 0 ? 'text-[color:var(--sf-bid)]' : 'text-[color:var(--sf-ask)]'"
              >
                {{ row.income >= 0 ? "+" : "−" }}{{ formatInteger(Math.round(Math.abs(row.income))) }}
              </span>
              <span
                class="text-right font-bold"
                :class="row.net >= 0 ? 'text-[color:var(--sf-bid)]' : 'text-[color:var(--sf-ask)]'"
              >
                {{ row.net >= 0 ? "+" : "−" }}{{ formatInteger(Math.round(Math.abs(row.net))) }}
              </span>
            </div>
          </div>

          <p class="text-[11.5px] text-[color:var(--sf-muted)]">
            Example: sizing a 2,000 LIT margin (10,000 LIT notional) Long against 10,000 LIT of
            expected mining income offsets ±1% difficulty swings almost 1-for-1 inside the ±20% band.
          </p>
        </div>
      </section>

      <section class="sf-terminal-plate overflow-hidden rounded-[22px] rounded-br-[6px]">
        <div class="sf-panel-head px-5 py-3">
          <h2 class="sf-display text-[16px] font-bold text-[color:var(--sf-ink)]">
            What to Watch
          </h2>
        </div>
        <ul class="space-y-3 p-5 text-[12.5px] leading-relaxed text-[color:var(--sf-ink-2)]">
          <li class="flex items-start gap-2.5">
            <span class="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[color:var(--sf-ask)]" />
            <span>
              <strong class="text-[color:var(--sf-ink)]">Short windows are capped.</strong> A miner
              with 10% of Ergo’s hashrate can nudge a single epoch by ~7.5%, so windows under
              {{ SHORT_WINDOW_EPOCHS }} epochs are capped at
              <span class="sf-mono font-semibold">{{ formatAmount(SHORT_WINDOW_MAX_MARGIN, 0) }} LIT</span>
              margin per side.
            </span>
          </li>
          <li class="flex items-start gap-2.5">
            <span class="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[color:var(--sf-ask)]" />
            <span>
              <strong class="text-[color:var(--sf-ink)]">Standing offers can be picked off.</strong>
              Each difficulty retarget sharpens forecasts. Keep offer expiry short (default 1 epoch)
              and cancel stale offers if conditions move.
            </span>
          </li>
          <li class="flex items-start gap-2.5">
            <span class="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[color:var(--sf-cobalt)]" />
            <span>
              <strong class="text-[color:var(--sf-ink)]">Denominated in LIT.</strong> Margins and
              settlements are purely in LIT — LIT/ERG exchange rate moves are not hedged.
            </span>
          </li>
          <li class="flex items-start gap-2.5">
            <span class="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[color:var(--sf-bid)]" />
            <span>
              <strong class="text-[color:var(--sf-ink)]">Automatic settlement &amp; safety refund.</strong>
              Lithos clients record epochs and settle finished positions automatically. If a window
              ever ages past the 128-epoch ring unsettled, both sides can refund their full margin.
            </span>
          </li>
          <li class="flex items-start gap-2.5">
            <span class="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[color:var(--sf-cobalt)]" />
            <span>
              <strong class="text-[color:var(--sf-ink)]">Whole fills only.</strong> Offers fill for
              their entire margin; partial fills are not supported.
            </span>
          </li>
        </ul>
      </section>
    </div>
  </div>
</template>

<style scoped>
.step-card,
.rule-tile {
  background: var(--sf-card);
  border-color: var(--sf-line);
}
</style>
