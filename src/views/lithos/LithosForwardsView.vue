<script setup lang="ts">
import { Network } from "@fleet-sdk/core";
import {
  ActivityIcon,
  AlertTriangleIcon,
  ArrowUpRightIcon,
  CheckCircleIcon,
  ChevronDownIcon,
  ExternalLinkIcon,
  XIcon
} from "@zhuowenli/vue-feather-icons";
import { computed, ref, watch } from "vue";
import ForwardDifficultyChart from "./components/ForwardDifficultyChart.vue";
import ForwardEpochRing from "./components/ForwardEpochRing.vue";
import ForwardTradeDialog from "./components/ForwardTradeDialog.vue";
import ForwardsGuidePanel from "./components/ForwardsGuidePanel.vue";
import ForwardsOfferBook from "./components/ForwardsOfferBook.vue";
import ForwardsOfferForm from "./components/ForwardsOfferForm.vue";
import ForwardsPositions from "./components/ForwardsPositions.vue";
import {
  formatDifficulty,
  formatInteger,
  formatLitCompact,
  positionStatusMeta
} from "./forwardFormat";
import { useForwardsMarket } from "./useForwardsMarket";
import { DISABLE_LITHOS_TX_SIGNING } from "@/constants";
import type { ForwardAction } from "@/services/lithos/forwardWallet";
import { forwardSignerTrees } from "@/services/lithos/forwardWallet";
import {
  EPOCH_LENGTH,
  epochOf,
  fillIssue,
  forwardPositionProgress,
  margin,
  RECORD_REWARD
} from "@/services/lithos/forwards";
import { useWalletStore } from "@/stories";
import { boxUrlFor, explorerTxUrl, getNetworkType } from "@/utils";

const UNIT_STORAGE_KEY = "sigmafi.forwards.showBlocks";

function loadShowBlocks(): boolean {
  try {
    return typeof window !== "undefined" && window.localStorage.getItem(UNIT_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

const mainnet = getNetworkType() === Network.Mainnet;
const wallet = useWalletStore();
const market = useForwardsMarket(mainnet);
const {
  accumulator,
  accumulatorLive,
  offers,
  offerLive,
  positions,
  positionLive,
  live,
  height,
  issue,
  headerTipDifficulty,
  currentDifficulty,
  currentDifficultyFromHeader
} = market;

type ForwardsTab = "market" | "positions" | "guide";

const GUIDE_PANES = [
  { id: "overview", label: "Overview" },
  { id: "payout", label: "Payout Explorer" },
  { id: "terms", label: "Key Terms" },
  { id: "hedging", label: "Hedging & Risks" }
] as const;

const tab = ref<ForwardsTab>("market");
const guidePane = ref<(typeof GUIDE_PANES)[number]["id"]>("overview");
const showMarketStats = ref(false);
const workspaceStart = ref<HTMLElement>();
const toolbar = ref<HTMLElement>();
const showBlocks = ref(loadShowBlocks());
const tradeDialog = ref<InstanceType<typeof ForwardTradeDialog>>();
const offerFormRef = ref<InstanceType<typeof ForwardsOfferForm>>();
const submitted = ref("");

watch([tab, guidePane], () => {
  if ((workspaceStart.value?.getBoundingClientRect().top ?? 0) < 0) {
    window.scrollTo({ top: 0, behavior: "instant" });
  }
});

watch(showBlocks, (val) => {
  try {
    if (val) window.localStorage.setItem(UNIT_STORAGE_KEY, "1");
    else window.localStorage.removeItem(UNIT_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
});

const busy = computed(() => tradeDialog.value?.busy ?? false);
const currentEpoch = computed(() => (height.value ? epochOf(height.value) : null));
const creationEpoch = computed(() => (height.value ? epochOf(height.value + 1) : null));
const blocksLeft = computed(() =>
  height.value ? (epochOf(height.value) + 1) * EPOCH_LENGTH - height.value : null
);

const ownedTrees = computed(() => forwardSignerTrees(wallet.allAddresses));

const orderBook = computed(() =>
  offers.value.map(({ value: offer, pending }) => ({
    offer,
    pending,
    mine: ownedTrees.value.has(offer.makerTree),
    issue: height.value ? fillIssue(offer, height.value) : "Waiting for chain height."
  }))
);

const activeOffers = computed(() =>
  orderBook.value.filter(({ issue: rowIssue, pending }) => !rowIssue && !pending)
);

// Book depth by taker side (makerShort => taker goes long; makerLong => taker goes short)
const bookSplit = computed(() => {
  let longOffersCount = 0;
  let shortOffersCount = 0;
  let longMargin = 0n;
  let shortMargin = 0n;
  for (const { offer } of activeOffers.value) {
    const m = margin(offer.terms);
    if (!offer.makerLong) {
      longOffersCount++;
      longMargin += m;
    } else {
      shortOffersCount++;
      shortMargin += m;
    }
  }
  const totalMargin = longMargin + shortMargin;
  const longPct =
    totalMargin > 0n ? Number((longMargin * 1000n) / totalMargin) / 10 : 50;
  return {
    longOffersCount,
    shortOffersCount,
    longMargin,
    shortMargin,
    totalMargin,
    longPct
  };
});

// Position status counts & total open margin (matches customWebDocs MarketPanel)
const positionStats = computed(() => {
  let waiting = 0;
  let inWindow = 0;
  let settleable = 0;
  let refundable = 0;
  let openMargin = 0n;
  for (const { value, pending } of positions.value) {
    if (!pending) openMargin += 2n * margin(value.terms);
    const { status } = forwardPositionProgress(
      value.terms,
      accumulator.value,
      currentEpoch.value,
      pending
    );
    const key = positionStatusMeta(status).key;
    if (key === "waiting") waiting++;
    else if (key === "in_window") inWindow++;
    else if (key === "settleable") settleable++;
    else if (key === "refundable") refundable++;
  }
  return { waiting, inWindow, settleable, refundable, openMargin };
});

const tradeReady = computed(() => mainnet && wallet.connected && !DISABLE_LITHOS_TX_SIGNING);
const createReady = computed(
  () => tradeReady.value && accumulatorLive.value && !!accumulator.value && offerLive.value
);

function review(next: ForwardAction) {
  submitted.value = "";
  void tradeDialog.value?.open(next);
}

function onTradeSubmitted(txId: string, kind: ForwardAction["kind"]) {
  submitted.value = txId;
  if (kind === "create") {
    offerFormRef.value?.clearMargin();
  }
}

function goToMarketSection(id: "forward-order-book" | "forward-create-offer") {
  if (tab.value !== "market") {
    tab.value = "market";
    return;
  }

  const section = document.getElementById(id);
  const nav = toolbar.value;
  if (!section || !nav) return;
  section.focus({ preventScroll: true });
  const { top } = section.getBoundingClientRect();
  const { bottom, height: toolbarHeight } = nav.getBoundingClientRect();
  if (top < bottom || top > window.innerHeight - 160) {
    const headerHeight = parseFloat(getComputedStyle(nav).top) || 0;
    window.scrollTo({ top: window.scrollY + top - headerHeight - toolbarHeight - 10 });
  }
}

function handlePickStartFromChart(epoch: number) {
  offerFormRef.value?.setStartEpoch(epoch);
  goToMarketSection("forward-create-offer");
}

function onCardPointerMove(e: MouseEvent) {
  const el = e.currentTarget as HTMLElement;
  const r = el.getBoundingClientRect();
  el.style.setProperty("--spot-x", `${e.clientX - r.left}px`);
  el.style.setProperty("--spot-y", `${e.clientY - r.top}px`);
}
</script>

<template>
  <div ref="workspaceStart" class="mx-auto flex w-full max-w-[1440px] flex-1 flex-col gap-2.5 pb-2.5 text-[color:var(--sf-ink)]">
    <!-- ================================================================
         HERO HEADER PLATE — Ambient Orbs, Top Rim Beam & Bento Telemetry
         ================================================================ -->
    <section
      class="sf-bento forwards-hero sf-rise relative overflow-hidden rounded-[24px] rounded-tl-[8px] px-4 py-2 sm:px-5"
      @mousemove="onCardPointerMove"
    >
      <div class="hero-orb-left" aria-hidden="true" />
      <div class="hero-orb-right" aria-hidden="true" />
      <div class="hero-beam-top" aria-hidden="true" />

      <div class="relative z-10 flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between">
        <!-- Left: Icon Halo + Space Grotesk Title + Live Feed Pill -->
        <div class="flex items-start gap-3 sm:items-center">
          <div class="hero-icon-halo relative grid h-9 w-9 shrink-0 place-items-center rounded-xl border border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt-soft)] text-[color:var(--sf-cobalt)] sm:h-10 sm:w-10">
            <activity-icon class="h-5 w-5" />
          </div>
          <div class="space-y-0.5">
            <div class="flex flex-wrap items-center gap-2">
              <span
                class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.12em] text-[color:var(--sf-cobalt)]"
              >
                Zero-Oracle Market
              </span>
              <span
                v-if="mainnet"
                class="sf-mono inline-flex items-center gap-1.5 rounded-full border border-[color:var(--sf-line)] bg-[color:var(--sf-card-glass)] px-2 py-0.5 text-[10px] font-semibold text-[color:var(--sf-ink-2)]"
                role="status"
              >
                <span
                  class="sf-live-dot"
                  :class="issue ? 'is-warn' : live ? '' : 'is-idle'"
                  aria-hidden="true"
                />
                <span>{{ issue ? "Feed delayed" : live ? "Hergmes live" : "Syncing" }}</span>
              </span>
              <button
                v-if="mainnet"
                type="button"
                class="sf-btn-outline inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] lg:hidden"
                :aria-expanded="showMarketStats"
                aria-controls="forwards-market-stats"
                aria-label="Market stats"
                @click="showMarketStats = !showMarketStats"
              >
                Stats
                <chevron-down-icon class="h-3 w-3" :class="{ 'rotate-180': showMarketStats }" />
              </button>
            </div>
            <h1
              class="sf-display text-[24px] font-bold leading-[1.08] tracking-[-0.032em] text-[color:var(--sf-ink)] sm:text-[27px]"
            >
              Difficulty Forwards
            </h1>
            <p class="text-[12.5px] text-[color:var(--sf-ink-2)]">
              Hedge or trade Ergo’s mining difficulty with LIT.
            </p>
          </div>
        </div>

        <!-- Right: 4 Elevated Luminous Stat Bento Tiles -->
        <div
          v-if="mainnet"
          id="forwards-market-stats"
          class="grid-cols-2 gap-2 sm:grid-cols-4 lg:grid"
          :class="showMarketStats ? 'grid' : 'hidden'"
        >
          <!-- 1. Difficulty Now -->
          <div
            class="hero-stat sf-bento rounded-[16px] rounded-tl-[6px] px-3 py-1.5"
            data-tone="cobalt"
            @mousemove="onCardPointerMove"
          >
            <span class="hero-stat-beam" aria-hidden="true" />
            <span class="hero-stat-glow" aria-hidden="true" />
            <div class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.1em] text-[color:var(--sf-muted)]">
              Difficulty Now
            </div>
            <div class="sf-serif mt-0.5 text-[23px] font-semibold leading-none tracking-[-0.025em] text-[color:var(--sf-cobalt)]">
              {{ currentDifficulty !== null ? formatDifficulty(currentDifficulty, 2) : "—" }}
            </div>
            <div class="sf-mono mt-0.5 text-[10px] text-[color:var(--sf-dim)]">
              <template v-if="currentDifficultyFromHeader && currentEpoch !== null">
                Ep {{ formatInteger(currentEpoch) }} · Live header
              </template>
              <template v-else-if="accumulator">
                Recorded ep {{ formatInteger(accumulator.lastEpoch) }}
              </template>
              <template v-else>Waiting for chain</template>
            </div>
          </div>

          <!-- 2. Open Position Margin -->
          <div
            class="hero-stat sf-bento rounded-[16px] px-3 py-1.5"
            data-tone="bid"
            @mousemove="onCardPointerMove"
          >
            <span class="hero-stat-beam" aria-hidden="true" />
            <span class="hero-stat-glow" aria-hidden="true" />
            <div class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.1em] text-[color:var(--sf-muted)]">
              Margin Locked
            </div>
            <div class="mt-0.5 flex items-baseline gap-1">
              <span class="sf-serif text-[23px] font-semibold leading-none tracking-[-0.025em] text-[color:var(--sf-bid)]">
                {{ positionLive ? formatLitCompact(positionStats.openMargin, 0) : "—" }}
              </span>
              <span v-if="positionLive" class="sf-mono text-[10.5px] font-semibold text-[color:var(--sf-muted)]">
                LIT
              </span>
            </div>
            <div class="sf-mono mt-0.5 text-[10px] text-[color:var(--sf-dim)]">
              {{ positionLive ? `${formatInteger(positions.length)} open positions` : "Syncing positions" }}
            </div>
          </div>

          <!-- 3. Order Book Liquidity -->
          <button
            type="button"
            class="hero-stat sf-bento rounded-[16px] px-3 py-1.5 text-left"
            data-tone="ask"
            title="Jump to Order Book"
            @mousemove="onCardPointerMove"
            @click="goToMarketSection('forward-order-book')"
          >
            <span class="hero-stat-beam" aria-hidden="true" />
            <span class="hero-stat-glow" aria-hidden="true" />
            <div class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.1em] text-[color:var(--sf-muted)]">
              Book Margin
            </div>
            <div class="mt-0.5 flex items-baseline gap-1">
              <span class="sf-serif text-[23px] font-semibold leading-none tracking-[-0.025em] text-[color:var(--sf-ask)]">
                {{ offerLive ? formatLitCompact(bookSplit.totalMargin, 0) : "—" }}
              </span>
              <span v-if="offerLive" class="sf-mono text-[10.5px] font-semibold text-[color:var(--sf-muted)]">
                LIT
              </span>
            </div>
            <div class="sf-mono mt-0.5 text-[10px] text-[color:var(--sf-dim)]">
              <template v-if="offerLive">
                {{ bookSplit.longOffersCount }}L · {{ bookSplit.shortOffersCount }}S fillable
              </template>
              <template v-else>Syncing book</template>
            </div>
          </button>

          <!-- 4. Accumulator Reserve -->
          <div
            class="hero-stat sf-bento rounded-[16px] rounded-br-[6px] px-3 py-1.5"
            data-tone="cobalt"
            @mousemove="onCardPointerMove"
          >
            <span class="hero-stat-beam" aria-hidden="true" />
            <span class="hero-stat-glow" aria-hidden="true" />
            <div class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.1em] text-[color:var(--sf-muted)]">
              Oracle Reserve
            </div>
            <div class="mt-0.5 flex items-baseline gap-1">
              <span class="sf-serif text-[23px] font-semibold leading-none tracking-[-0.025em] text-[color:var(--sf-ink)]">
                {{ accumulator ? formatLitCompact(accumulator.lit, 0) : "—" }}
              </span>
              <span v-if="accumulator" class="sf-mono text-[10.5px] font-semibold text-[color:var(--sf-muted)]">
                LIT
              </span>
            </div>
            <div class="sf-mono mt-0.5 flex items-center gap-1 text-[10px] text-[color:var(--sf-dim)]">
              <template v-if="accumulator">
                <span>{{ formatInteger(accumulator.lit / RECORD_REWARD) }} epochs funded</span>
                <a
                  class="inline-flex text-[color:var(--sf-muted)] transition-colors hover:text-[color:var(--sf-cobalt)]"
                  :href="boxUrlFor(accumulator.box.boxId, accumulator.box.transactionId, 'lithos')"
                  aria-label="Inspect accumulator box in explorer"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <external-link-icon class="h-3 w-3" />
                </a>
              </template>
              <template v-else>Syncing reserve</template>
            </div>
          </div>
        </div>
      </div>
    </section>

    <!-- Non-Mainnet Guard -->
    <section
      v-if="!mainnet"
      class="sf-terminal-plate flex flex-wrap items-center justify-between gap-3 rounded-[20px] px-5 py-4 text-[13px] text-[color:var(--sf-muted)]"
      role="status"
    >
      <span>Difficulty Forwards contracts are currently deployed on Ergo Mainnet.</span>
      <router-link
        :to="{ name: 'zc-lithos' }"
        class="sf-btn-outline inline-flex h-8 items-center rounded-xl px-2.5 text-[11.5px]"
      >
        Collateral Market
      </router-link>
    </section>

    <template v-else>
      <!-- ================================================================
           WORKSPACE TOOLBAR — Section Tabs, Unit Switcher & Portfolio Link
           ================================================================ -->
      <div ref="toolbar" class="forwards-toolbar sf-terminal-plate rounded-[18px] rounded-tl-[6px]">
        <div class="flex flex-wrap items-center justify-between gap-1.5 px-2.5 py-1 sm:px-3">
          <div class="sf-seg" role="group" aria-label="Difficulty Forwards sections">
            <button
              type="button"
              :aria-pressed="tab === 'market'"
              class="sf-seg-btn px-1.5 py-1.5 text-[12px] sm:px-2.5"
              :class="tab === 'market' ? 'is-active tone-cobalt' : ''"
              @click="tab = 'market'"
            >
              <span>Market</span>
            </button>
            <button
              type="button"
              :aria-pressed="tab === 'positions'"
              class="sf-seg-btn px-1.5 py-1.5 text-[12px] sm:px-2.5"
              :class="tab === 'positions' ? 'is-active tone-cobalt' : ''"
              @click="tab = 'positions'"
            >
              Open Positions
            </button>
            <button
              type="button"
              :aria-pressed="tab === 'guide'"
              class="sf-seg-btn px-1.5 py-1.5 text-[12px] sm:px-2.5"
              :class="tab === 'guide' ? 'is-active tone-cobalt' : ''"
              @click="tab = 'guide'"
            >
              <span>How It Works</span>
            </button>
          </div>

          <div class="flex flex-wrap items-center gap-1.5">
            <!-- Epochs / Blocks Display Toggle -->
            <div class="sf-seg" role="group" aria-label="Window unit display">
              <button
                type="button"
                class="sf-seg-btn sf-mono px-2.5 py-1 text-[11px]"
                :class="!showBlocks ? 'is-active tone-cobalt' : ''"
                :aria-pressed="!showBlocks"
                @click="showBlocks = false"
              >
                Epochs
              </button>
              <button
                type="button"
                class="sf-seg-btn sf-mono px-2.5 py-1 text-[11px]"
                :class="showBlocks ? 'is-active tone-cobalt' : ''"
                :aria-pressed="showBlocks"
                @click="showBlocks = true"
              >
                Blocks
              </button>
            </div>

            <router-link
              :to="{ name: 'zc-lithos' }"
              class="sf-btn-outline inline-flex h-8 items-center rounded-xl px-2.5 text-[11.5px]"
            >
              Collateral Market
            </router-link>
            <router-link
              :to="{ name: 'zc-portfolio', query: { tab: 'forwards' } }"
              class="sf-btn-outline inline-flex h-8 items-center gap-1 rounded-xl px-2.5 text-[11.5px]"
            >
              <span>Portfolio</span>
              <arrow-up-right-icon class="h-3.5 w-3.5 opacity-70" />
            </router-link>
          </div>
        </div>

        <div v-if="tab === 'market'" class="flex gap-2 border-t border-[color:var(--sf-line)] px-2.5 py-1.5 lg:hidden">
          <button
            type="button"
            class="sf-btn-outline rounded-lg px-2.5 py-1 text-[11.5px]"
            @click="goToMarketSection('forward-order-book')"
          >
            Order Book
          </button>
          <button
            type="button"
            class="sf-btn-cobalt rounded-lg px-2.5 py-1 text-[11.5px]"
            @click="goToMarketSection('forward-create-offer')"
          >
            Create Offer
          </button>
        </div>
        <div
          v-else-if="tab === 'guide'"
          class="forwards-pane-nav"
          role="group"
          aria-label="Guide topics"
        >
          <button
            v-for="pane in GUIDE_PANES"
            :key="pane.id"
            type="button"
            class="forwards-pane-button"
            :aria-pressed="guidePane === pane.id"
            @click="guidePane = pane.id"
          >
            {{ pane.label }}
          </button>
        </div>
      </div>

      <!-- Alert & Confirmation Banners -->
      <transition name="sf-swap">
        <div
          v-if="issue"
          class="flex items-start gap-2.5 rounded-2xl border border-[color:var(--sf-line-ask)] bg-[color:var(--sf-ask-soft)]/60 px-3.5 py-2 text-[12px] text-[color:var(--sf-ask)]"
          role="status"
        >
          <alert-triangle-icon class="mt-0.5 h-4 w-4 shrink-0" />
          <div class="text-[color:var(--sf-ink)]">
            <strong class="text-[color:var(--sf-ask)]">{{ issue }}</strong>
            <span v-if="accumulator" class="ml-1 text-[color:var(--sf-muted)]">
              Showing the last recorded chain snapshot.
            </span>
          </div>
        </div>
      </transition>

      <transition name="sf-swap">
        <div
          v-if="submitted"
          class="flex items-center justify-between gap-3 rounded-2xl border border-[color:var(--sf-line-bid)] bg-[color:var(--sf-bid-soft)]/60 px-3.5 py-2 text-[12px]"
          role="status"
        >
          <div class="flex items-center gap-2 text-[color:var(--sf-bid)]">
            <check-circle-icon class="h-4 w-4 shrink-0" />
            <span class="font-semibold">Transaction broadcast to Ergo.</span>
            <a
              class="sf-mono inline-flex items-center gap-1 font-semibold underline hover:brightness-110"
              :href="explorerTxUrl(submitted, 'lithos')"
              target="_blank"
              rel="noopener noreferrer"
            >
              <span>View in explorer</span>
              <external-link-icon class="h-3.5 w-3.5" />
            </a>
          </div>
          <button
            type="button"
            class="grid h-6 w-6 place-items-center rounded-md text-[color:var(--sf-muted)] hover:text-[color:var(--sf-ink)]"
            aria-label="Dismiss notification"
            @click="submitted = ''"
          >
            <x-icon class="h-3.5 w-3.5" />
          </button>
        </div>
      </transition>

      <!-- ================================================================
           TAB VIEWS — Smooth Animated Transitions
           ================================================================ -->
      <transition name="sf-swap" mode="out-in">
        <div v-if="tab === 'market'" key="market" class="market-workspace grid items-start gap-2.5">
          <div class="market-feed grid min-w-0 gap-2.5">
            <div class="market-difficulty grid gap-2.5">
              <forward-difficulty-chart
                :accumulator="accumulator"
                :current-epoch="currentEpoch"
                :live-epoch-difficulty="headerTipDifficulty"
                :show-blocks="showBlocks"
                :unavailable="!!issue"
                @pick-start="handlePickStartFromChart"
              />

              <forward-epoch-ring
                :current-epoch="currentEpoch"
                :creation-epoch="creationEpoch"
                :blocks-left="blocksLeft"
                :accumulator="accumulator"
                :show-blocks="showBlocks"
              />
            </div>

            <forwards-offer-book
              id="forward-order-book"
              tabindex="-1"
              :rows="orderBook"
              :live="offerLive"
              :connected="wallet.connected"
              :can-fill="offerLive && !busy"
              :can-cancel="offerLive && tradeReady && !busy"
              :blocks="showBlocks"
              :height="height"
              :current-epoch="currentEpoch"
              :reference-difficulty="currentDifficulty"
              @fill="review({ kind: 'fill', offer: $event })"
              @cancel="review({ kind: 'cancel', offer: $event })"
              @open-create="goToMarketSection('forward-create-offer')"
            >
              <div class="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-[color:var(--sf-line)] px-3.5 py-1.5">
                <span class="sf-mono text-[10px] font-semibold uppercase tracking-[0.09em] text-[color:var(--sf-muted)]">
                  Fillable margin
                </span>
                <div class="flex min-w-[210px] flex-1 flex-wrap items-center gap-x-3 gap-y-1">
                  <div class="flex h-1.5 min-w-16 flex-1 overflow-hidden rounded-full bg-[color:var(--sf-well-inset)]">
                    <span
                      class="h-full bg-[color:var(--sf-bid)] transition-all duration-500"
                      :style="{ width: `${offerLive && bookSplit.totalMargin > 0n ? bookSplit.longPct : 50}%` }"
                    />
                    <span class="h-full flex-1 bg-[color:var(--sf-ask)] transition-all duration-500" />
                  </div>

                  <div class="sf-mono flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
                    <span class="flex items-center gap-1.5">
                      <span class="h-2 w-2 rounded-full bg-[color:var(--sf-bid)]" />
                      <strong class="text-[color:var(--sf-bid)]">Long</strong>
                      <span class="text-[color:var(--sf-ink)]">
                        {{ offerLive ? `${formatLitCompact(bookSplit.longMargin, 0)} LIT` : "—" }}
                      </span>
                      <span class="text-[color:var(--sf-muted)]">
                        ({{ offerLive ? bookSplit.longOffersCount : "—" }})
                      </span>
                    </span>

                    <span class="flex items-center gap-1.5">
                      <span class="h-2 w-2 rounded-full bg-[color:var(--sf-ask)]" />
                      <strong class="text-[color:var(--sf-ask)]">Short</strong>
                      <span class="text-[color:var(--sf-ink)]">
                        {{ offerLive ? `${formatLitCompact(bookSplit.shortMargin, 0)} LIT` : "—" }}
                      </span>
                      <span class="text-[color:var(--sf-muted)]">
                        ({{ offerLive ? bookSplit.shortOffersCount : "—" }})
                      </span>
                    </span>
                  </div>
                </div>
              </div>
            </forwards-offer-book>
          </div>

          <aside id="forward-create-offer" class="min-w-0" aria-label="Create offer" tabindex="-1">
            <forwards-offer-form
              ref="offerFormRef"
              :current-epoch="currentEpoch"
              :creation-epoch="creationEpoch"
              :height="height"
              :reference-difficulty="currentDifficulty"
              :active-offers="activeOffers"
              :offer-live="offerLive"
              :create-ready="createReady"
              :busy="busy"
              :show-blocks="showBlocks"
              @review="review"
            />
          </aside>
        </div>

        <div v-else-if="tab === 'positions'" key="positions" class="flex flex-col gap-3">
          <div class="grid grid-cols-2 gap-2 sm:grid-cols-4" aria-label="Position lifecycle counts">
            <div class="sf-bento rounded-xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] px-3 py-2">
              <div class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.08em] text-[color:var(--sf-muted)]">
                Waiting
              </div>
              <div class="sf-mono text-[16px] font-bold text-[color:var(--sf-ink)]">
                {{ positionLive ? formatInteger(positionStats.waiting) : "—" }}
              </div>
            </div>
            <div class="sf-bento rounded-xl border border-[color:var(--sf-line-cobalt)]/55 bg-[color:var(--sf-cobalt-soft)]/30 px-3 py-2">
              <div class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.08em] text-[color:var(--sf-cobalt)]">
                In Window
              </div>
              <div class="sf-mono text-[16px] font-bold text-[color:var(--sf-cobalt)]">
                {{ positionLive ? formatInteger(positionStats.inWindow) : "—" }}
              </div>
            </div>
            <div class="sf-bento rounded-xl border border-[color:var(--sf-line-bid)]/55 bg-[color:var(--sf-bid-soft)]/30 px-3 py-2">
              <div class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.08em] text-[color:var(--sf-bid)]">
                Settleable
              </div>
              <div class="sf-mono text-[16px] font-bold text-[color:var(--sf-bid)]">
                {{ positionLive ? formatInteger(positionStats.settleable) : "—" }}
              </div>
            </div>
            <div class="sf-bento rounded-xl border border-[color:var(--sf-line-ask)]/55 bg-[color:var(--sf-ask-soft)]/30 px-3 py-2">
              <div class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.08em] text-[color:var(--sf-ask)]">
                Refundable
              </div>
              <div class="sf-mono text-[16px] font-bold text-[color:var(--sf-ask)]">
                {{ positionLive ? formatInteger(positionStats.refundable) : "—" }}
              </div>
            </div>
          </div>
          <forwards-positions
            :positions="positions"
            :accumulator="accumulator"
            :live="positionLive"
            :blocks="showBlocks"
            :current-epoch="currentEpoch"
            :owned-trees="wallet.connected ? ownedTrees : undefined"
          />
        </div>

        <div v-else key="guide">
          <forwards-guide-panel
            :pane="guidePane"
            :reference-difficulty="currentDifficulty"
            :show-blocks="showBlocks"
          />
        </div>
      </transition>

      <!-- Frosted Review & Sign Modal -->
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
.forwards-toolbar {
  position: sticky;
  top: var(--sf-header-h, 0px);
  z-index: 20;
}

.market-feed {
  container-type: inline-size;
}

@container (min-width: 610px) {
  .market-difficulty {
    grid-template-columns: minmax(0, 1fr) 184px;
  }
}

@media (min-width: 1024px) {
  .market-workspace {
    grid-template-columns: minmax(0, 1fr) minmax(320px, 27%);
  }
}

.forwards-pane-nav {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 6px;
  padding: 2px 10px;
  border-top: 1px solid var(--sf-line);
}

.forwards-pane-button {
  padding: 5px 9px;
  border-radius: 7px;
  color: var(--sf-muted);
  font-size: 12px;
  font-weight: 600;
}

.forwards-pane-button:hover,
.forwards-pane-button[aria-pressed="true"] {
  background: var(--sf-cobalt-soft);
  color: var(--sf-cobalt);
}

.forwards-hero {
  background: var(--sf-dock-bg);
  border-color: var(--sf-line-strong);
  box-shadow: var(--sf-rim-top), var(--sf-shadow-dock);
}

.hero-beam-top {
  position: absolute;
  top: 0;
  left: 10%;
  right: 10%;
  height: 2px;
  border-radius: 0 0 999px 999px;
  pointer-events: none;
  z-index: 4;
  background: linear-gradient(
    90deg,
    transparent,
    rgba(var(--sf-cobalt-rgb), 0.78) 32%,
    rgba(var(--sf-bid-rgb), 0.7) 68%,
    transparent
  );
}

.hero-orb-left {
  position: absolute;
  top: -110px;
  left: -60px;
  width: 320px;
  height: 240px;
  border-radius: 9999px;
  pointer-events: none;
  z-index: 0;
  background: radial-gradient(
    closest-side,
    rgba(var(--sf-cobalt-rgb), 0.18),
    transparent 74%
  );
  filter: blur(26px);
  animation: dfOrbFloat 11s ease-in-out infinite alternate;
}

.hero-orb-right {
  position: absolute;
  bottom: -100px;
  right: -50px;
  width: 340px;
  height: 240px;
  border-radius: 9999px;
  pointer-events: none;
  z-index: 0;
  background: radial-gradient(
    closest-side,
    rgba(var(--sf-bid-rgb), 0.16),
    transparent 74%
  );
  filter: blur(28px);
  animation: dfOrbFloat 13s ease-in-out infinite alternate-reverse;
}

.hero-icon-halo::before {
  content: "";
  position: absolute;
  inset: -6px;
  border-radius: 9999px;
  background: radial-gradient(
    circle,
    rgba(var(--sf-cobalt-rgb), 0.28),
    rgba(var(--sf-bid-rgb), 0.12) 55%,
    transparent 74%
  );
  filter: blur(7px);
  pointer-events: none;
  z-index: -1;
}

.hero-stat {
  min-width: 0;
  background: var(--sf-card);
  border-color: var(--sf-line-strong);
  box-shadow: var(--sf-rim-top), var(--sf-shadow-card);
  transition:
    transform 0.26s var(--sf-ease),
    border-color 0.24s var(--sf-ease),
    box-shadow 0.28s var(--sf-ease);
}

.hero-stat:hover {
  transform: translateY(-2px);
}

.hero-stat[data-tone="bid"]:hover {
  border-color: var(--sf-line-bid);
}

.hero-stat[data-tone="ask"]:hover {
  border-color: var(--sf-line-ask);
}

.hero-stat[data-tone="cobalt"]:hover {
  border-color: var(--sf-line-cobalt);
}

.hero-stat-beam {
  position: absolute;
  top: 0;
  left: 14%;
  right: 14%;
  height: 2px;
  border-radius: 0 0 999px 999px;
  pointer-events: none;
  z-index: 3;
  opacity: 0.78;
  transition:
    opacity 0.24s var(--sf-ease),
    left 0.3s var(--sf-ease),
    right 0.3s var(--sf-ease);
  background: linear-gradient(
    90deg,
    transparent,
    rgba(var(--sf-cobalt-rgb), 0.8),
    transparent
  );
}

.hero-stat[data-tone="bid"] .hero-stat-beam {
  background: linear-gradient(
    90deg,
    transparent,
    rgba(var(--sf-bid-rgb), 0.85),
    transparent
  );
}

.hero-stat[data-tone="ask"] .hero-stat-beam {
  background: linear-gradient(
    90deg,
    transparent,
    rgba(var(--sf-ask-rgb), 0.85),
    transparent
  );
}

.hero-stat:hover .hero-stat-beam {
  opacity: 1;
  left: 6%;
  right: 6%;
}

.hero-stat-glow {
  position: absolute;
  top: -32px;
  right: -28px;
  width: 96px;
  height: 96px;
  border-radius: 9999px;
  pointer-events: none;
  z-index: 0;
  opacity: 0.52;
  filter: blur(18px);
  transition: opacity 0.28s var(--sf-ease);
  background: radial-gradient(
    closest-side,
    rgba(var(--sf-cobalt-rgb), 0.26),
    transparent 74%
  );
}

.hero-stat[data-tone="bid"] .hero-stat-glow {
  background: radial-gradient(
    closest-side,
    rgba(var(--sf-bid-rgb), 0.24),
    transparent 74%
  );
}

.hero-stat[data-tone="ask"] .hero-stat-glow {
  background: radial-gradient(
    closest-side,
    rgba(var(--sf-ask-rgb), 0.24),
    transparent 74%
  );
}

.hero-stat:hover .hero-stat-glow {
  opacity: 0.9;
}

@keyframes dfOrbFloat {
  0% {
    transform: translate3d(0, 0, 0) scale(1);
    opacity: 0.72;
  }
  100% {
    transform: translate3d(16px, -8px, 0) scale(1.08);
    opacity: 1;
  }
}

@media (prefers-reduced-motion: reduce) {
  .hero-orb-left,
  .hero-orb-right {
    animation: none !important;
  }
  .hero-stat:hover {
    transform: none !important;
  }
}
</style>
