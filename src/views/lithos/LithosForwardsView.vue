<script setup lang="ts">
import { Network } from "@fleet-sdk/core";
import { BookOpenIcon, CheckCircleIcon, XIcon } from "@zhuowenli/vue-feather-icons";
import { computed, nextTick, ref, watch } from "vue";
import ForwardDifficultyChart from "./components/ForwardDifficultyChart.vue";
import ForwardTradeDialog from "./components/ForwardTradeDialog.vue";
import ForwardsGuidePanel from "./components/ForwardsGuidePanel.vue";
import ForwardsOfferBook from "./components/ForwardsOfferBook.vue";
import ForwardsOfferForm from "./components/ForwardsOfferForm.vue";
import ForwardsPositions from "./components/ForwardsPositions.vue";
import { useForwardsMarket } from "./useForwardsMarket";
import { DISABLE_LITHOS_TX_SIGNING } from "@/constants";
import { type ForwardAction, forwardSignerTrees } from "@/services/lithos/forwardWallet";
import {
  epochOf,
  fillIssue,
  type ForwardWindow,
  marketHistory,
  MAX_WINDOW,
  trailingDifficultyAverages
} from "@/services/lithos/forwards";
import { useWalletStore } from "@/stories";
import { explorerTxUrl, getNetworkType } from "@/utils";

const mainnet = getNetworkType() === Network.Mainnet;
const wallet = useWalletStore();
const market = useForwardsMarket(mainnet, true);
const {
  accumulator,
  accumulatorLive,
  offers,
  offerLive,
  positions,
  positionLive,
  height,
  issue,
  currentDifficulty,
  nextDifficulty,
  estimating
} = market;

const tradeDialog = ref<InstanceType<typeof ForwardTradeDialog>>();
const offerForm = ref<InstanceType<typeof ForwardsOfferForm>>();
const guide = ref<InstanceType<typeof ForwardsGuidePanel>>();
const submitted = ref("");
const busy = computed(() => tradeDialog.value?.busy ?? false);
const ownedTrees = computed(() => forwardSignerTrees(wallet.allAddresses));
const currentEpoch = computed(() => (height.value ? epochOf(height.value) : null));
const orderBook = computed(() =>
  offers.value.map(({ value: offer, pending }) => ({
    offer,
    pending,
    mine: ownedTrees.value.has(offer.makerTree),
    issue: height.value ? fillIssue(offer, height.value) : "Waiting for chain height."
  }))
);
const ready = computed(
  () => offerLive.value && accumulatorLive.value && !!accumulator.value && !busy.value
);
const windowTerms = ref<ForwardWindow>({ start: 0, length: 16 });
const strike = ref<bigint | null>(null);
const sideLong = ref(true);
const history = computed(() =>
  marketHistory(accumulator.value, currentEpoch.value, currentDifficulty.value)
);
const averages = computed(() => {
  const span = windowTerms.value.length;
  return Number.isInteger(span) && span >= 1 && span <= MAX_WINDOW
    ? trailingDifficultyAverages(history.value, span)
    : [];
});
const average = computed(() => averages.value.at(-1)?.difficulty ?? null);

const unitKey = "sigmafi.forwards.showBlocks";
const showBlocks = ref(false);
try {
  showBlocks.value = localStorage.getItem(unitKey) === "1";
} catch {
  // Storage is optional in private browsing.
}
watch(showBlocks, (value) => {
  try {
    localStorage.setItem(unitKey, value ? "1" : "0");
  } catch {
    // Keep the selection in memory for this session.
  }
});
const mobileNav = ref<HTMLElement>();
const tab = ref<"book" | "positions">("book");
const mobileTrade = ref(true);

function showPanel(panel: "offer" | "book" | "positions") {
  mobileTrade.value = panel === "offer";
  if (panel !== "offer") tab.value = panel;
}

async function startOffer() {
  showPanel("offer");
  await nextTick();
  if (mobileNav.value?.offsetHeight) mobileNav.value.scrollIntoView({ block: "start" });
  else offerForm.value?.focusStrike();
}

function review(next: ForwardAction) {
  submitted.value = "";
  void tradeDialog.value?.open(next);
}

function onTradeSubmitted(txId: string, kind: ForwardAction["kind"]) {
  submitted.value = txId;
  if (kind === "create") offerForm.value?.clearMargin();
}

function trackSpotlight(event: PointerEvent) {
  if (event.pointerType !== "mouse") return;
  const el = event.currentTarget as HTMLElement | null;
  if (!el) return;
  const rect = el.getBoundingClientRect();
  el.style.setProperty("--spot-x", `${event.clientX - rect.left}px`);
  el.style.setProperty("--spot-y", `${event.clientY - rect.top}px`);
}
</script>

<template>
  <div class="futures">
    <header class="masthead">
      <h1 class="sf-display">Difficulty Futures</h1>
      <p>Trade Ergo’s average mining difficulty in LIT.</p>
      <button
        v-if="mainnet"
        class="guide-button"
        type="button"
        title="How it works"
        aria-label="How it works"
        @click="guide?.open()"
      >
        <book-open-icon size="16" /> <span>How it works</span>
      </button>
    </header>

    <p v-if="!mainnet" class="df-surface rounded-2xl p-5" role="status">
      Difficulty Futures is available on Ergo Mainnet.
    </p>
    <template v-else>
      <p v-if="issue" class="notice" role="status">{{ issue }} Quotes may be out of date.</p>
      <div v-if="submitted" class="notice success" role="status">
        <check-circle-icon size="16" /> Transaction submitted.
        <a
          class="underline"
          :href="explorerTxUrl(submitted, 'lithos')"
          target="_blank"
          rel="noopener noreferrer"
          >View in explorer</a
        >
        <button class="ml-auto" aria-label="Dismiss notification" @click="submitted = ''">
          <x-icon size="16" />
        </button>
      </div>
      <div class="workspace" :class="{ 'mobile-trade': mobileTrade }">
        <forward-difficulty-chart
          v-model:blocks="showBlocks"
          :history="history"
          :averages="averages"
          :span="windowTerms.length"
          :window="windowTerms"
          :long="sideLong"
          :height="height"
          :next="nextDifficulty"
          :estimating="estimating"
          :strike="strike"
          :unavailable="!!issue"
          @pointermove="trackSpotlight"
        />
        <div class="trading-panel df-surface" @pointermove="trackSpotlight">
          <nav ref="mobileNav" class="mobile-nav" aria-label="Trading panels">
            <button :aria-pressed="mobileTrade" @click="showPanel('offer')">New offer</button>
            <button :aria-pressed="!mobileTrade && tab === 'book'" @click="showPanel('book')">
              Order book
            </button>
            <button
              :aria-pressed="!mobileTrade && tab === 'positions'"
              @click="showPanel('positions')"
            >
              Positions
            </button>
          </nav>
          <section
            class="market-list df-surface"
            aria-label="Market activity"
            @pointermove="trackSpotlight"
          >
            <forwards-offer-book
              :rows="orderBook"
              :history="history"
              :live="offerLive"
              :can-fill="ready"
              :can-cancel="offerLive && wallet.connected && !DISABLE_LITHOS_TX_SIGNING && !busy"
              :blocks="showBlocks"
              :height="height"
              :selected-window="windowTerms"
              :reference-difficulty="currentDifficulty"
              :show-book="tab === 'book'"
              @fill="review({ kind: 'fill', offer: $event })"
              @cancel="review({ kind: 'cancel', offer: $event })"
              @open-create="startOffer"
            >
              <nav class="desktop-nav" aria-label="Market activity">
                <button :aria-pressed="tab === 'book'" @click="tab = 'book'">Order book</button>
                <button :aria-pressed="tab === 'positions'" @click="tab = 'positions'">
                  Open positions
                </button>
              </nav>
            </forwards-offer-book>
            <forwards-positions
              v-if="tab === 'positions'"
              :positions="positions"
              :accumulator="accumulator"
              :live="positionLive"
              :blocks="showBlocks"
              :current-epoch="currentEpoch"
              :owned-trees="wallet.connected ? ownedTrees : undefined"
            />
          </section>
          <forwards-offer-form
            ref="offerForm"
            class="ticket"
            :height="height"
            :ready="ready"
            :reference-difficulty="currentDifficulty"
            :average="average"
            :next="nextDifficulty"
            :show-blocks="showBlocks"
            @pointermove="trackSpotlight"
            @window="windowTerms = $event"
            @strike="strike = $event"
            @side="sideLong = $event"
            @review="review"
          />
        </div>
      </div>
      <forwards-guide-panel ref="guide" :accumulator="accumulator" />
      <forward-trade-dialog
        ref="tradeDialog"
        :market="market"
        :show-blocks="showBlocks"
        @submitted="onTradeSubmitted"
      />
    </template>
  </div>
</template>

<style scoped>
.futures {
  --violet: color-mix(in srgb, var(--sf-cobalt) 30%, #b359ff);
  --gap: clamp(12px, 1.25vw, 20px);
  --inset: clamp(16px, 1.55vw, 24px);
  width: 100%;
  max-width: 1392px;
  margin-inline: auto;
  color: var(--sf-ink);
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}
:global(:root[data-theme="light"] .futures) {
  --violet: #8050d6;
}
.futures :deep(.df-surface) {
  background: linear-gradient(
    145deg,
    var(--sf-card-glass),
    color-mix(in srgb, var(--sf-card) 91%, transparent)
  );
  border: 1px solid var(--sf-line);
  box-shadow: var(--sf-rim-top), var(--sf-shadow-card);
  backdrop-filter: blur(20px);
  transition:
    border-color 0.25s var(--sf-ease),
    box-shadow 0.25s var(--sf-ease);
}
.futures :deep(.df-surface:hover) {
  border-color: var(--df-hover-border, var(--sf-line-strong));
  box-shadow: var(--sf-rim-top), var(--sf-shadow-card-hover);
}
@media (hover: hover) and (pointer: fine) {
  .futures :deep(.df-surface::after) {
    content: "";
    position: absolute;
    inset: 0;
    border-radius: inherit;
    pointer-events: none;
    z-index: -1;
    opacity: 0;
    background: radial-gradient(
      440px circle at var(--spot-x, 50%) var(--spot-y, 20%),
      rgba(var(--df-spot-rgb, var(--sf-cobalt-rgb)), 0.09),
      transparent 66%
    );
    transition: opacity 0.34s var(--sf-ease);
  }
  :global(:root[data-theme="dark"] .futures .df-surface::after) {
    background: radial-gradient(
      440px circle at var(--spot-x, 50%) var(--spot-y, 20%),
      rgba(var(--df-spot-rgb, var(--sf-cobalt-rgb)), 0.14),
      transparent 66%
    );
  }
  .futures :deep(.df-surface:hover::after) {
    opacity: 1;
  }
}
.futures :deep(button) {
  transition:
    color 0.18s,
    background-color 0.18s,
    border-color 0.2s,
    transform 0.2s,
    box-shadow 0.2s;
}
.futures :deep(button:disabled) {
  cursor: not-allowed;
  opacity: 0.55;
}
.futures :deep(.label-sm) {
  font-size: 12px;
  font-weight: 550;
  color: var(--sf-muted);
}
.masthead {
  display: grid;
  grid-template-columns: 1fr auto;
  column-gap: 10px;
  align-items: center;
  padding: 6px 4px var(--gap);
  animation: df-enter 0.42s var(--sf-ease) backwards;
}
.masthead h1 {
  font-size: clamp(30px, 2.6vw, 39px);
  font-weight: 700;
  line-height: 1.12;
  letter-spacing: -0.048em;
  color: #000;
}
:global(:root[data-theme="dark"] .futures .masthead h1) {
  color: var(--sf-ink);
}
.masthead p {
  color: var(--sf-muted);
  margin-top: 4px;
  font-size: 13.5px;
}
.guide-button,
.notice {
  display: flex;
  align-items: center;
}
.guide-button {
  grid-column: 2;
  grid-row: 1 / 3;
  justify-content: center;
  gap: 7px;
  min-height: 38px;
  border-radius: 14px 14px 5px 14px;
  border: 1px solid var(--sf-line);
  color: var(--sf-ink-2);
  background: var(--sf-card-glass);
  padding: 0 14px;
  font-weight: 550;
}
.guide-button:hover {
  color: var(--sf-cobalt);
  background: var(--sf-cobalt-soft);
  border-color: var(--sf-line-cobalt);
  transform: translateY(-1px);
  box-shadow: 0 8px 20px -10px var(--sf-cobalt-glow);
}
.notice {
  flex-wrap: wrap;
  gap: 8px;
  border-radius: 12px;
  background: var(--sf-ask-soft);
  padding: 10px 14px;
  margin-bottom: 12px;
  color: var(--sf-ask);
}
.notice.success {
  background: var(--sf-bid-soft);
  color: var(--sf-bid);
}
.workspace {
  display: grid;
  align-items: start;
  gap: var(--gap);
  grid-template-columns: minmax(0, 1fr) clamp(356px, 30vw, 426px);
  grid-template-rows: auto 1fr;
}
.workspace > :first-child {
  animation: df-enter 0.48s var(--sf-ease) 55ms backwards;
}
.trading-panel {
  display: contents;
}
.ticket {
  grid-column: 2;
  grid-row: 1 / 3;
  animation: df-enter 0.48s var(--sf-ease) 105ms backwards;
}
.market-list {
  position: relative;
  isolation: isolate;
  overflow: hidden;
  border-radius: 22px 8px 22px 22px;
  min-width: 0;
  animation: df-enter 0.48s var(--sf-ease) 150ms backwards;
}
@keyframes df-enter {
  from {
    opacity: 0;
    transform: translateY(10px);
  }
}
.desktop-nav {
  display: flex;
  gap: 22px;
  align-items: stretch;
}
:is(.desktop-nav, .mobile-nav) button {
  position: relative;
  font: 600 16px/1.2 var(--sf-font-display);
  letter-spacing: -0.025em;
  min-height: 54px;
  color: var(--sf-muted);
}
:is(.desktop-nav, .mobile-nav) button:hover,
:is(.desktop-nav, .mobile-nav) button[aria-pressed="true"] {
  color: var(--sf-ink);
}
:is(.desktop-nav, .mobile-nav) button::after {
  content: "";
  position: absolute;
  bottom: 0;
  height: 2px;
  left: 0;
  right: 0;
  transform: scaleX(0);
  border-radius: 2px;
  background: var(--sf-cobalt);
  transition: transform 0.28s var(--sf-ease);
}
:is(.desktop-nav, .mobile-nav) button[aria-pressed="true"]::after {
  transform: scaleX(1);
}
.mobile-nav {
  display: none;
}
@media (min-width: 981px) and (max-height: 850px) {
  .masthead {
    padding: 0 3px 12px;
  }
  .masthead h1 {
    font-size: 31px;
  }
  .masthead p {
    margin-top: 2px;
  }
}
@media (min-width: 981px) and (min-height: 800px) {
  .ticket {
    position: sticky;
    top: calc(var(--sf-header-h) + 12px);
  }
}
@media (max-width: 980px) {
  .workspace {
    display: block;
  }
  .trading-panel {
    position: relative;
    isolation: isolate;
    overflow: hidden;
    display: block;
    margin-top: var(--gap);
    border-radius: 22px 8px 22px 22px;
    animation: df-enter 0.48s var(--sf-ease) 105ms backwards;
  }
  .trading-panel > :is(.ticket, .market-list) {
    background: none;
    border: none;
    box-shadow: none;
    backdrop-filter: none;
    border-radius: 0 0 22px 22px;
    animation: none;
  }
  .trading-panel > :is(.ticket, .market-list)::after {
    display: none;
  }
  .desktop-nav,
  .workspace:not(.mobile-trade) .ticket,
  .mobile-trade .market-list {
    display: none;
  }
  .mobile-nav {
    display: flex;
    padding-inline: 6px;
    border-bottom: 1px solid var(--sf-line);
    scroll-margin-top: calc(var(--sf-header-h) + 8px);
  }
  .mobile-nav button {
    flex: 1;
    min-height: 47px;
    font-size: clamp(13px, 3.8vw, 16px);
    letter-spacing: -0.02em;
  }
  .mobile-nav button::after {
    inset-inline: 10%;
  }
  .mobile-nav button[aria-pressed="true"] {
    color: var(--sf-cobalt);
  }
}
@media (max-width: 740px) {
  .masthead {
    padding: 2px 2px 12px;
  }
  .masthead p {
    font-size: 12.5px;
  }
  .masthead h1 {
    font-size: clamp(25px, 7.4vw, 31px);
  }
}
@media (max-width: 470px) {
  .guide-button {
    width: 40px;
    height: 40px;
    padding: 0;
  }
  .guide-button span {
    display: none;
  }
}
@media (max-width: 359px) {
  .guide-button {
    grid-row: 1;
  }
  .masthead p {
    grid-column: 1 / -1;
    margin-top: 0;
  }
}
@media (prefers-reduced-motion: reduce) {
  .futures :deep(*),
  .futures :deep(*::before),
  .futures :deep(*::after) {
    animation: none !important;
    transition: none !important;
  }
}
</style>
