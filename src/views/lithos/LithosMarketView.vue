<script setup lang="ts">
import {
  AlertTriangleIcon,
  CheckCircleIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  HelpCircleIcon,
  KeyIcon,
  LockIcon,
  RefreshCwIcon,
  SlidersIcon
} from "@zhuowenli/vue-feather-icons";
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import LithosClearanceChart from "./components/LithosClearanceChart.vue";
import LithosFeeBookPanel from "./components/LithosFeeBookPanel.vue";
import LithosJoinModal from "./components/LithosJoinModal.vue";
import LithosPositionsPanel from "./components/LithosPositionsPanel.vue";
import LithosRevenuePanel from "./components/LithosRevenuePanel.vue";
import { DISABLE_LITHOS_TX_SIGNING } from "@/constants";
import {
  computeClearanceEconomics,
  computePositionEconomics,
  computePriorityFeeBreakdown,
  computeSteppedPermits,
  LITHOS_JOIN_TX_FEE,
  LITHOS_PRINCIPAL_FLOOR,
  LITHOS_SETTLED_BID_WINDOW_DAYS,
  pickFreeWalletKeys
} from "@/services/lithos";
import {
  buildLithosBidBook,
  type LithosBidQuote,
  type LithosBidSimulationRequest
} from "@/services/lithos/bidSimulation";
import {
  LITHOS_EXPLORER_PRESETS,
  LithosSourceMode,
  useLithosStore,
  useWalletStore
} from "@/stories";
import { shortenString, showToast } from "@/utils";
import { formatNumber } from "@/utils/zcMath";

const lithos = useLithosStore();
const wallet = useWalletStore();

type InspectorTab = "feebook" | "clearance" | "revenue" | "positions" | "mechanics";

const activeTab = ref<InspectorTab>("feebook");
const positionCount = ref<number>(1);
const priorityFeeErgInput = ref<string>("0");
const allowUsedWalletAddresses = ref<boolean>(true);
const keyDrawerOpen = ref<boolean>(false);
const sourceSettingsOpen = ref<boolean>(false);
const joinModalOpen = ref<boolean>(false);
const refreshingWallet = ref<boolean>(false);
const simulatingBid = ref(false);
const recommendedBidNano = ref<bigint | null>(null);
const bidQuoteResult = ref<{ revision: string; bidNano: bigint; quote: LithosBidQuote | null } | null>(null);
const bidSimulationError = ref<string | null>(null);
let bidWorker: Worker | null = null;
let bidEstimateTimer: number | undefined;

onMounted(() => {
  lithos.start();
  scheduleBidEstimate();
});

onBeforeUnmount(() => {
  stopBidSimulation();
  lithos.stop();
});

const snap = computed(() => lithos.snapshot);
const marketChecksFailed = computed(() => {
  const book = snap.value;
  return book && (!book.pinsValid || !book.completenessOk || book.mempoolFork);
});
const marketUpdatedAt = computed(() => snap.value && new Date(snap.value.scannedAt).toLocaleString(undefined, {
  month: "short", day: "numeric", hour: "numeric", minute: "2-digit"
}));

const priorityFeeNanoErg = computed<bigint>(() => {
  const clean = priorityFeeErgInput.value.trim();
  if (!clean) return 0n;
  const nano = Number(clean) * 1e9;
  if (!Number.isFinite(nano) || nano < 0) return 0n;
  return BigInt(Math.round(nano));
});

const feeBreakdown = computed(() => computePriorityFeeBreakdown(priorityFeeNanoErg.value));

const freeWalletKeys = computed(() =>
  pickFreeWalletKeys(
    lithos.evaluatedWalletKeys,
    Math.max(positionCount.value, 10),
    allowUsedWalletAddresses.value
  )
);

const selectedLenderKeys = computed(() =>
  freeWalletKeys.value.slice(0, positionCount.value)
);

const steppedPermits = computed(() => {
  if (!snap.value) return { perPosition: [] as bigint[], totalPermit: 0n };
  return computeSteppedPermits(
    snap.value.config.permit,
    snap.value.tipEmission.backlog,
    positionCount.value
  );
});

const totalErgNeeded = computed(
  () => (feeBreakdown.value.queueBoxValue + LITHOS_JOIN_TX_FEE) * BigInt(positionCount.value)
);

const hasEnoughErg = computed(() => lithos.walletErgNano >= totalErgNeeded.value);
const hasEnoughLit = computed(() => lithos.walletLitRaw >= steppedPermits.value.totalPermit);

/** Highest priority fee currently waiting in the FIFO queue (confirmed + mempool). */
const highestQueuedBidNano = computed<bigint>(() => {
  const s = snap.value;
  if (!s) return 0n;
  let max = 0n;
  for (const q of s.confirmedQueue) {
    if (q.priorityFee > max) max = q.priorityFee;
  }
  for (const q of s.pendingQueue) {
    if (q.priorityFee > max) max = q.priorityFee;
  }
  return max;
});

const avgTxFeeNano = computed<bigint | null>(
  () => lithos.feeHistory?.avgTxFeeNano ?? null
);

const recentSettledBids = computed(() => lithos.feeHistory?.recentSettledBids);
const medianBidNano = computed(() => recentSettledBids.value?.medianBidNano ?? null);
const medianBidApr = computed(() => recentSettledBids.value?.medianAprPct ?? null);
const bidSimulationBook = computed(() => {
  const market = snap.value;
  const history = lithos.feeHistory;
  if (!market || lithos.marketStale || !history || market.height - history.tipHeight > 60) return null;
  return buildLithosBidBook(market, history.bidFlow);
});
const bidSimulationRevision = computed(() => {
  const market = snap.value;
  const history = lithos.feeHistory;
  if (!bidSimulationBook.value || !market || !history) return null;
  return [
    market.blockId,
    market.tipEmission.box.boxId,
    history.fetchedAt,
    history.recentWeekAvgTxFeeNano
  ].join("/");
});
const currentBidQuoteResult = computed(() => {
  const result = bidQuoteResult.value;
  return result?.revision === bidSimulationRevision.value && result.bidNano === priorityFeeNanoErg.value
    ? result
    : null;
});
const currentBidQuote = computed(() => currentBidQuoteResult.value?.quote ?? null);
watch([bidSimulationRevision, priorityFeeNanoErg], scheduleBidEstimate);

/** Stat Card 2: APR + cycle for clearance boxes (`0 ERG` floor, cleared at 7,200 blocks). */
const clearanceEconomics = computed(() => {
  if (!snap.value) return null;
  return computeClearanceEconomics({
    permitLit: snap.value.nextPermitLit,
    backlogAtJoin: snap.value.tipEmission.backlog,
    blocksPerDay: snap.value.measuredBlocksPerDay,
    avgTxFeeNano: avgTxFeeNano.value
  });
});

const liveEconomics = computed(() => {
  if (!snap.value) return null;
  return computePositionEconomics({
    priorityFee: priorityFeeNanoErg.value,
    permitLit: steppedPermits.value.perPosition[0] ?? snap.value.nextPermitLit,
    backlogAtJoin: snap.value.tipEmission.backlog,
    activeSetCount: snap.value.tipEmission.activeKeyHashes.length,
    blocksPerDay: snap.value.measuredBlocksPerDay
  });
});

const walletKeyHashSet = computed(
  () => new Set(lithos.evaluatedWalletKeys.map((k) => k.keyHash))
);

const canOpenJoinReview = computed(() => {
  if (!snap.value || marketChecksFailed.value) return false;
  if (!wallet.connected) return false;
  if (selectedLenderKeys.value.length < positionCount.value) return false;
  if (!hasEnoughErg.value || !hasEnoughLit.value) return false;
  return true;
});

function fmtErg(nano: bigint, maxDec = 4): string {
  return formatNumber(Number(nano) / 1e9, maxDec, 3);
}

function fmtLit(raw: bigint): string {
  return formatNumber(Number(raw) / 1e9, 2, 0);
}

function bidInputValue(nano: bigint): string {
  const whole = nano / 1_000_000_000n;
  const fraction = (nano % 1_000_000_000n).toString().padStart(9, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

function setPriorityPreset(val: string) {
  const wasRecommending = simulatingBid.value;
  if (wasRecommending) stopBidSimulation();
  recommendedBidNano.value = null;
  bidSimulationError.value = null;
  priorityFeeErgInput.value = val;
  if (wasRecommending) scheduleBidEstimate();
}

function stopBidSimulation() {
  window.clearTimeout(bidEstimateTimer);
  bidWorker?.terminate();
  bidWorker = null;
  simulatingBid.value = false;
}

function scheduleBidEstimate() {
  if (simulatingBid.value) return;
  stopBidSimulation();
  if (!bidSimulationRevision.value || currentBidQuoteResult.value) return;
  bidEstimateTimer = window.setTimeout(() => simulateBid("estimate"), 150);
}

function simulateBid(kind: LithosBidSimulationRequest["kind"]) {
  const book = bidSimulationBook.value;
  const revision = bidSimulationRevision.value;
  if (!book || !revision || simulatingBid.value) return;
  stopBidSimulation();
  const bidNano = priorityFeeNanoErg.value;
  const settings = {
    book,
    blockFees: lithos.feeHistory?.recentWeekAvgTxFeeNano ?? 0n,
    hasPermit: (snap.value?.nextPermitLit ?? 0n) > 0n
  };
  const request: LithosBidSimulationRequest = kind === "recommend"
    ? { ...settings, kind }
    : { ...settings, kind, bidNano };
  if (kind === "recommend") {
    bidSimulationError.value = null;
    simulatingBid.value = true;
  }
  const finish = (quote: LithosBidQuote | null) => {
    stopBidSimulation();
    if (kind === "estimate") {
      bidQuoteResult.value = { revision, bidNano, quote };
      return;
    }
    if (quote && bidSimulationRevision.value) {
      recommendedBidNano.value = quote.bidNano;
      bidQuoteResult.value = { revision, bidNano: quote.bidNano, quote };
      priorityFeeErgInput.value = bidInputValue(quote.bidNano);
    } else {
      bidSimulationError.value = "No bid recommendation available.";
    }
    scheduleBidEstimate();
  };
  try {
    const worker = new Worker(new URL("../../services/lithos/bidSimulation.worker.ts", import.meta.url), {
      type: "module"
    });
    bidWorker = worker;
    worker.onmessage = (event: MessageEvent<LithosBidQuote | null>) => {
      if (bidWorker === worker) finish(event.data);
    };
    worker.onerror = () => {
      if (bidWorker === worker) finish(null);
    };
    worker.postMessage(request);
  } catch {
    finish(null);
  }
}

function changeCount(delta: number) {
  const next = Math.max(1, Math.min(5, positionCount.value + delta));
  positionCount.value = next;
}

async function refreshWalletAddresses() {
  if (!wallet.connected) return;
  refreshingWallet.value = true;
  try {
    await Promise.all([
      wallet.getChangeAddress(),
      wallet.getUsedAddresses(),
      wallet.getUnusedAddresses(),
      wallet.getBoxes(true)
    ]);
    showToast(
      `Wallet refreshed: ${freeWalletKeys.value.length} free EIP-3 key${
        freeWalletKeys.value.length === 1 ? "" : "s"
      } detected.`,
      "alert-info"
    );
  } catch {
    showToast("Failed to refresh Nautilus addresses.", "alert-error");
  } finally {
    refreshingWallet.value = false;
  }
}

function switchSource(mode: LithosSourceMode) {
  lithos.setSourceMode(mode);
}
</script>

<template>
  <div class="mx-auto flex w-full max-w-[1440px] flex-1 flex-col gap-4 pb-8">
    <!-- Top Command Header -->
    <section
      class="sf-terminal-plate flex flex-wrap items-center justify-between gap-3 rounded-[18px] rounded-tl-[6px] px-4 py-3.5"
    >
      <div class="space-y-1">
        <div class="flex flex-wrap items-center gap-2">
          <h1 class="sf-display text-[20px] font-bold tracking-tight text-[color:var(--sf-ink)]">
            Lithos Collateral Market
          </h1>
        </div>
        <p class="text-[12.5px] text-[color:var(--sf-muted)]">
          Pre-fund Lithos mining pool blocks with 2.915+ ERG &amp; a returnable LIT permit to
          receive the 3 ERG net coinbase plus block transaction fees.
        </p>
      </div>

      <!-- Feed Status & Sync Controls -->
      <div class="flex flex-wrap items-center gap-2">
        <div class="relative">
          <button
            type="button"
            class="sf-mono inline-flex h-8 items-center gap-1.5 rounded-xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] px-2.5 text-[11px] text-[color:var(--sf-ink-2)] hover:border-[color:var(--sf-line-cobalt)]"
            @click="sourceSettingsOpen = !sourceSettingsOpen"
          >
            <span
              class="sf-live-dot"
              :class="
                !snap
                  ? 'is-idle'
                  : lithos.marketStale || marketChecksFailed
                    ? 'is-warn'
                    : ''
              "
            />
            <span>
              {{ lithos.sourceMode === "hergmes" ? "Hergmes + Explorer" : "Explorer Only" }}
            </span>
            <span v-if="snap" class="opacity-65">#{{ snap.height.toLocaleString("en-US") }}</span>
            <sliders-icon class="h-3 w-3 opacity-60" />
          </button>

          <transition name="sf-pop">
            <div
              v-if="sourceSettingsOpen"
              class="sf-popover absolute right-0 top-[calc(100%+8px)] z-40 w-80 space-y-3 rounded-2xl p-3.5 text-[11.5px]"
            >
              <div class="sf-mono text-[10px] font-semibold uppercase tracking-[0.11em] text-[color:var(--sf-muted)]">
                Lithos Data Source
              </div>
              <div class="sf-seg grid grid-cols-2">
                <button
                  type="button"
                  class="sf-seg-btn py-1.5 text-[11px]"
                  :class="lithos.sourceMode === 'hergmes' ? 'is-active tone-cobalt' : ''"
                  @click="switchSource('hergmes')"
                >
                  Hergmes + Explorer
                </button>
                <button
                  type="button"
                  class="sf-seg-btn py-1.5 text-[11px]"
                  :class="lithos.sourceMode === 'explorer' ? 'is-active tone-cobalt' : ''"
                  @click="switchSource('explorer')"
                >
                  Explorer Only
                </button>
              </div>
              <p class="text-[11px] leading-snug text-[color:var(--sf-muted)]">
                Hergmes streams live Guard, Gate, Collateral &amp; Config boxes with mempool;
                Explorer supplies the 50-block retiring-key hold and block rate.
              </p>
              <div class="space-y-1.5">
                <div class="sf-mono text-[10px] uppercase tracking-[0.08em] text-[color:var(--sf-muted)]">
                  Explorer Companion (Retiring Hold)
                </div>
                <div class="flex flex-wrap gap-1.5">
                  <button
                    v-for="preset in LITHOS_EXPLORER_PRESETS"
                    :key="preset.url"
                    type="button"
                    class="sf-mono rounded-lg border px-2 py-1 text-[10.5px]"
                    :class="
                      lithos.explorerUrl === preset.url
                        ? 'border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt-soft)] text-[color:var(--sf-cobalt)]'
                        : 'border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] text-[color:var(--sf-muted)]'
                    "
                    @click="lithos.setExplorerUrl(preset.url)"
                  >
                    {{ preset.label }}
                  </button>
                </div>
              </div>
            </div>
          </transition>
        </div>

        <button
          type="button"
          class="sf-btn-outline inline-flex h-8 items-center gap-1.5 rounded-xl px-3 text-[11.5px]"
          :disabled="lithos.refreshing"
          @click="lithos.refreshSnapshot(true)"
        >
          <refresh-cw-icon class="h-3.5 w-3.5" :class="lithos.refreshing ? 'animate-spin' : ''" />
          <span>Sync</span>
        </button>
      </div>
    </section>

    <div
      v-if="lithos.marketStale && snap"
      class="flex items-start gap-2.5 rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] px-4 py-3 text-[12.5px] text-[color:var(--sf-ink-2)]"
      role="status"
    >
      <refresh-cw-icon class="mt-0.5 h-4 w-4 shrink-0" />
      <div>
        <div class="font-semibold">Showing the last market update</div>
        <p>Block #{{ snap.height.toLocaleString("en-US") }} · {{ marketUpdatedAt }}</p>
        <p v-if="lithos.error" class="text-[11.5px] text-[color:var(--sf-muted)]">{{ lithos.error }}</p>
      </div>
    </div>

    <!-- Safety / Error Banners -->
    <div
      v-else-if="lithos.error"
      class="flex items-start gap-2.5 rounded-2xl border border-[color:var(--sf-line-ask)] bg-[color:var(--sf-ask-soft)]/70 px-4 py-3 text-[12.5px] text-[color:var(--sf-ask)]"
    >
      <alert-triangle-icon class="mt-0.5 h-4 w-4 shrink-0" />
      <div class="space-y-0.5">
        <div class="font-semibold">Market data unavailable</div>
        <p class="text-[12px] text-[color:var(--sf-ink)]">{{ lithos.error }}</p>
      </div>
    </div>

    <div
      v-else-if="snap && marketChecksFailed"
      class="flex items-start gap-2.5 rounded-2xl border border-[color:var(--sf-line-ask)] bg-[color:var(--sf-ask-soft)]/70 px-4 py-3 text-[12.5px] text-[color:var(--sf-ask)]"
    >
      <alert-triangle-icon class="mt-0.5 h-4 w-4 shrink-0" />
      <div class="space-y-0.5">
        <div class="font-semibold">
          {{ !snap.pinsValid ? "Contract hash pin mismatch" : "Market state is still syncing" }}
        </div>
        <p class="text-[12px] text-[color:var(--sf-ink)]">
          {{ snap.pinError || snap.joinBlockReason }}
        </p>
      </div>
    </div>

    <!-- Market KPI Strip -->
    <section class="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
      <!-- 1. Recent Bid APR -->
      <div
        class="sf-terminal-plate rounded-2xl px-4 py-3"
        title="Median annualised ERG return on settled positions that paid a priority fee. Uses measured block fees, standard join and claim fees, and time from queue entry through coinbase unlock."
      >
        <div class="sf-mono text-[10px] font-semibold uppercase tracking-[0.11em] text-[color:var(--sf-muted)]">
          Recent Bid APR ({{ LITHOS_SETTLED_BID_WINDOW_DAYS }}d)
        </div>
        <div
          class="sf-mono mt-1 text-[20px] font-bold"
          :class="
            medianBidApr === null
              ? 'text-[color:var(--sf-ink)]'
              : medianBidApr >= 0
                ? 'text-[color:var(--sf-bid)]'
                : 'text-[color:var(--sf-ask)]'
          "
        >
          <template v-if="medianBidApr !== null">{{ formatNumber(medianBidApr, 1, 1) }}%</template>
          <template v-else>—</template>
        </div>
        <div class="sf-mono mt-0.5 text-[11px] text-[color:var(--sf-muted)]">
          <template v-if="medianBidNano !== null && recentSettledBids">
            {{ bidInputValue(medianBidNano) }} ERG median bid
            <span
              v-if="recentSettledBids.aprSampleCount > 0"
              class="block"
              :title="`${recentSettledBids.aprSampleCount} of ${recentSettledBids.bidCount} settled bids had measured block fees`"
            >
              {{ recentSettledBids.aprSampleCount }} APR {{ recentSettledBids.aprSampleCount === 1 ? "sample" : "samples" }}
            </span>
            <span v-else class="block">
              {{ lithos.feeHistoryLoading ? "Loading block fees…" : "Block fees unavailable" }}
            </span>
          </template>
          <template v-else-if="lithos.feeHistoryLoading">Loading…</template>
          <template v-else-if="lithos.feeHistoryError">Bid history unavailable</template>
          <template v-else>No settled bid samples</template>
        </div>
      </div>

      <!-- 2. Clearance Box APR -->
      <div
        class="sf-terminal-plate rounded-2xl px-4 py-3"
        :title="
          clearanceEconomics?.includesTxFees
            ? 'Annualised ERG return for a 0 ERG floor box cleared at 7,200 blocks (includes 7d average block tx fees)'
            : 'Annualised ERG return for a 0 ERG floor box cleared at 7,200 blocks (before block tx fees)'
        "
      >
        <div class="sf-mono text-[10px] font-semibold uppercase tracking-[0.11em] text-[color:var(--sf-muted)]">
          Clearance Box APR
        </div>
        <div class="sf-mono mt-1 text-[20px] font-bold text-[color:var(--sf-bid)]">
          <template v-if="clearanceEconomics?.aprPct != null">
            {{ formatNumber(clearanceEconomics.aprPct, 1, 1) }}%
          </template>
          <template v-else-if="snap">N/A</template>
          <template v-else>—</template>
        </div>
        <div class="sf-mono mt-0.5 text-[11px] text-[color:var(--sf-muted)]">
          <template v-if="clearanceEconomics?.cycleDays != null">
            ~{{ formatNumber(clearanceEconomics.cycleDays, 1, 1) }}d cycle · 7.2k blk{{
              clearanceEconomics.includesTxFees ? " (incl. fees)" : " + fees"
            }}
          </template>
          <template v-else-if="snap">Wait unmeasurable (0 blocks)</template>
          <template v-else>Loading...</template>
        </div>
      </div>

      <!-- 3. Next LIT Permit -->
      <div class="sf-terminal-plate rounded-2xl px-4 py-3">
        <div class="sf-mono text-[10px] font-semibold uppercase tracking-[0.11em] text-[color:var(--sf-muted)]">
          Next LIT Permit
        </div>
        <div class="sf-mono mt-1 text-[20px] font-bold text-[color:var(--sf-cobalt)]">
          <template v-if="snap">{{ fmtLit(snap.nextPermitLit) }} LIT</template>
          <template v-else>—</template>
        </div>
        <div class="sf-mono mt-0.5 text-[11px] text-[color:var(--sf-muted)]">
          <template v-if="snap">
            +{{ fmtLit(snap.config.permit.slope) }} LIT / queued · cap {{ fmtLit(snap.config.permit.ceiling) }}
          </template>
        </div>
      </div>

      <!-- 4. Lithos Block Rate (7d) -->
      <div class="sf-terminal-plate rounded-2xl px-4 py-3">
        <div class="sf-mono text-[10px] font-semibold uppercase tracking-[0.11em] text-[color:var(--sf-muted)]">
          Lithos Block Rate (7d)
        </div>
        <div class="sf-mono mt-1 text-[20px] font-bold text-[color:var(--sf-ink)]">
          <template v-if="snap?.measuredBlocksPerDay != null">
            {{ formatNumber(snap.measuredBlocksPerDay, 1, 1) }}
            <span class="text-[12px] font-normal text-[color:var(--sf-muted)]">blk/d</span>
          </template>
          <template v-else-if="snap && lithos.feeHistory">0 blk/d</template>
          <template v-else>—</template>
        </div>
        <div class="mt-0.5 text-[11px] text-[color:var(--sf-muted)]">
          <template v-if="snap && snap.recentBlocksCount > 0">
            {{ snap.recentBlocksCount }} blocks · ~{{
              formatNumber((snap.measuredBlocksPerDay! / 720) * 100, 1, 1)
            }}% hashrate
          </template>
          <template v-else-if="snap">No recent blocks measured</template>
        </div>
      </div>

      <!-- 5. FIFO Queue Backlog (Last Card) -->
      <div class="sf-terminal-plate rounded-2xl px-4 py-3">
        <div class="sf-mono text-[10px] font-semibold uppercase tracking-[0.11em] text-[color:var(--sf-muted)]">
          FIFO Queue Backlog
        </div>
        <div class="sf-mono mt-1 text-[20px] font-bold text-[color:var(--sf-ink)]">
          <template v-if="snap">{{ snap.tipEmission.backlog.toString() }}</template>
          <template v-else>—</template>
        </div>
        <div class="sf-mono mt-0.5 text-[11px] text-[color:var(--sf-muted)]">
          <template v-if="snap">
            Head #{{ snap.tipEmission.head.toString() }} → Tail #{{ snap.tipEmission.tail.toString() }}
            <span v-if="snap.mempoolSteps.length > 0" class="text-[color:var(--sf-cobalt)]">
              ({{ snap.mempoolSteps.length }} mempool)
            </span>
          </template>
        </div>
      </div>
    </section>

    <!-- Main 2-Column Layout -->
    <div class="grid grid-cols-1 items-start gap-4 lg:grid-cols-[1.45fr_0.95fr]">
      <!-- LEFT COLUMN: Fee Market Graphs, Clearance, Settlement & Fees, Positions & Mechanics -->
      <section class="sf-terminal-plate overflow-hidden rounded-[20px]">
        <div class="sf-panel-head flex flex-wrap items-center justify-between gap-2 px-4 py-3">
          <div class="sf-seg flex flex-wrap" role="tablist" aria-label="Lithos views">
            <button
              type="button"
              role="tab"
              :aria-selected="activeTab === 'feebook'"
              class="sf-seg-btn px-2.5 py-1 text-[11.5px]"
              :class="activeTab === 'feebook' ? 'is-active tone-cobalt' : ''"
              @click="activeTab = 'feebook'"
            >
              <span>Fee Book</span>
            </button>
            <button
              type="button"
              role="tab"
              :aria-selected="activeTab === 'clearance'"
              class="sf-seg-btn px-2.5 py-1 text-[11.5px]"
              :class="activeTab === 'clearance' ? 'is-active tone-cobalt' : ''"
              @click="activeTab = 'clearance'"
            >
              <span>Clearance</span>
            </button>
            <button
              type="button"
              role="tab"
              :aria-selected="activeTab === 'revenue'"
              class="sf-seg-btn px-2.5 py-1 text-[11.5px]"
              :class="activeTab === 'revenue' ? 'is-active tone-cobalt' : ''"
              @click="activeTab = 'revenue'"
            >
              <span>Settlement &amp; Fees</span>
            </button>
            <button
              type="button"
              role="tab"
              :aria-selected="activeTab === 'positions'"
              class="sf-seg-btn px-2.5 py-1 text-[11.5px]"
              :class="activeTab === 'positions' ? 'is-active tone-cobalt' : ''"
              @click="activeTab = 'positions'"
            >
              <span>My Positions</span>
              <span
                v-if="lithos.claimableCount > 0"
                class="sf-mono ml-1 rounded bg-[color:var(--sf-bid-soft)] px-1.5 py-0.5 text-[9.5px] font-bold text-[color:var(--sf-bid)]"
              >
                {{ lithos.claimableCount }} claim
              </span>
              <span
                v-else-if="lithos.trackedPositions.length > 0"
                class="sf-mono ml-1 rounded bg-[color:var(--sf-well)] px-1.5 py-0.5 text-[9.5px]"
              >
                {{ lithos.trackedPositions.length }}
              </span>
            </button>
            <button
              type="button"
              role="tab"
              :aria-selected="activeTab === 'mechanics'"
              class="sf-seg-btn px-2.5 py-1 text-[11.5px]"
              :class="activeTab === 'mechanics' ? 'is-active tone-cobalt' : ''"
              @click="activeTab = 'mechanics'"
            >
              <span>How It Works</span>
            </button>
          </div>
        </div>

        <div class="p-4">
          <!-- Tab 1: Fee Market Order Book (Active by Bid vs Queue FIFO) -->
          <template v-if="activeTab === 'feebook'">
            <lithos-fee-book-panel
              v-if="snap"
              :snapshot="snap"
              :wallet-key-hashes="walletKeyHashSet"
              :fee-history="lithos.feeHistory"
              :fee-history-loading="lithos.feeHistoryLoading"
              @use-bid="setPriorityPreset"
            />
            <div v-else class="py-12 text-center text-[12.5px] text-[color:var(--sf-muted)]">
              Loading live collateral book…
            </div>
          </template>

          <!-- Tab 2: Clearance Scatter Plot (Bid vs Age) -->
          <template v-else-if="activeTab === 'clearance'">
            <lithos-clearance-chart
              v-if="snap"
              :snapshot="snap"
              :wallet-key-hashes="walletKeyHashSet"
            />
            <div v-else class="py-12 text-center text-[12.5px] text-[color:var(--sf-muted)]">
              Loading live collateral ages…
            </div>
          </template>

          <!-- Tab 3: Settlement Value, Daily Block Tx Fees & Lender Revenue -->
          <lithos-revenue-panel
            v-else-if="activeTab === 'revenue'"
            :snapshot="snap"
            :fee-history="lithos.feeHistory"
            :fee-history-days="lithos.feeHistoryDays"
            :fee-history-loading="lithos.feeHistoryLoading"
            :fee-history-error="lithos.feeHistoryError"
            @change-days="lithos.setFeeHistoryDays"
            @refresh="lithos.refreshFeeHistory(undefined, true)"
          />

          <!-- Tab 4: My Positions & Coinbases -->
          <lithos-positions-panel v-else-if="activeTab === 'positions'" />

          <!-- Tab 5: Mechanics & Economics -->
          <div v-else class="space-y-4 text-[12.5px] leading-relaxed text-[color:var(--sf-ink-2)]">
            <div class="rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] p-4">
              <div class="sf-mono mb-2 text-[10px] font-semibold uppercase tracking-[0.11em] text-[color:var(--sf-muted)]">
                Lifecycle of One Collateral Position
              </div>
              <ol class="list-decimal space-y-1.5 pl-5">
                <li>
                  <strong class="text-[color:var(--sf-ink)]">Join:</strong> Lock
                  <span class="sf-mono">2.915 ERG</span> (+ optional priority fee) and the exact LIT
                  permit into the FIFO queue under a brand-new EIP-3 address of your wallet.
                </li>
                <li>
                  <strong class="text-[color:var(--sf-ink)]">Activate:</strong> Lithos clients
                  automatically move the head queue box into the 100-slot active collateral set as
                  blocks are mined and slots free up.
                </li>
                <li>
                  <strong class="text-[color:var(--sf-ink)]">Block Found:</strong> When a Lithos
                  miner mines a block using your collateral box, Ergo consensus pays the
                  <strong>3 ERG net coinbase + block transaction fees</strong> to your lender key's
                  miner-reward script (locked 720 blocks / ~1 day), and returns your
                  <strong>full LIT permit + 0.001 ERG</strong> immediately to your P2PK address.
                </li>
                <li>
                  <strong class="text-[color:var(--sf-ink)]">Claim (EIP-27):</strong> After 720
                  blocks, return to <em>My Positions</em> or <em>Portfolio → Lithos</em> to claim
                  your coinbase — SigmaFi automatically burns the EIP-27 re-emission tokens and
                  pays the exact re-emission share while sweeping your net ERG to your wallet.
                </li>
              </ol>
            </div>

            <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div class="rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-card)] p-3.5">
                <div class="sf-mono text-[10px] font-semibold uppercase tracking-[0.1em] text-[color:var(--sf-muted)]">
                  Lender Address Uniqueness &amp; Reuse
                </div>
                <p class="mt-1.5 text-[12px]">
                  The active set holds each lender key at most once. If a queued box reaches the
                  head while its key is already in the active set, anyone can <strong>Clear</strong>
                  it and keep the entire principal and permit. SigmaFi blocks any address currently
                  in the queue, active set, mempool, or 50-block PoS retiring hold; once cleared
                  from all of those, the address can be safely reused. Do not share the same wallet
                  seed with a Lithos Client.
                </p>
              </div>
              <div class="rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-card)] p-3.5">
                <div class="sf-mono text-[10px] font-semibold uppercase tracking-[0.1em] text-[color:var(--sf-muted)]">
                  Priority Fee &amp; Permit Formula
                </div>
                <p class="mt-1.5 text-[12px]">
                  <span class="sf-mono">permit = min(ceiling, floor + slope × backlog)</span>.
                  Priority fee <span class="sf-mono">p</span> splits 20% to the block finder and
                  80% to the mining pool. Above <span class="sf-mono">p = 0.085 ERG</span>, the 3
                  ERG coinbase no longer covers principal without block fees.
                </p>
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- RIGHT COLUMN: Sticky Join Action Dock -->
      <aside class="sf-action-dock rounded-[22px] rounded-tr-[8px] lg:sticky lg:top-[76px]">
        <div class="sf-panel-head flex items-center justify-between px-4 py-3">
          <div>
            <span
              class="sf-mono text-[10px] font-semibold uppercase tracking-[0.11em] text-[color:var(--sf-cobalt)]"
            >
              Collateral Join
            </span>
            <h2 class="sf-display text-[17px] font-bold text-[color:var(--sf-ink)]">
              Lend ERG to Lithos Pool
            </h2>
          </div>
          <span
            v-if="snap"
            class="sf-mono rounded-lg border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] px-2 py-1 text-[10.5px] text-[color:var(--sf-muted)]"
          >
            Next #{{ snap.tipEmission.tail.toString() }}
          </span>
        </div>

        <div class="space-y-4 p-4 text-[12.5px]">
          <!-- Wallet Balances -->
          <div
            v-if="wallet.connected"
            class="grid grid-cols-2 gap-2 rounded-xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] p-2.5"
          >
            <div>
              <div class="text-[10px] text-[color:var(--sf-muted)]">Wallet ERG</div>
              <div
                class="sf-mono text-[13px] font-semibold"
                :class="hasEnoughErg ? 'text-[color:var(--sf-ink)]' : 'text-[color:var(--sf-ask)]'"
              >
                {{ fmtErg(lithos.walletErgNano, 3) }} ERG
              </div>
            </div>
            <div>
              <div class="text-[10px] text-[color:var(--sf-muted)]">Wallet LIT</div>
              <div
                class="sf-mono text-[13px] font-semibold"
                :class="hasEnoughLit ? 'text-[color:var(--sf-cobalt)]' : 'text-[color:var(--sf-ask)]'"
              >
                {{ fmtLit(lithos.walletLitRaw) }} LIT
              </div>
            </div>
          </div>

          <!-- Position Count Stepper -->
          <div class="space-y-1.5">
            <div class="flex items-center justify-between">
              <label class="text-[11.5px] font-medium text-[color:var(--sf-ink-2)]">
                Positions
              </label>
              <span class="sf-mono text-[10.5px] text-[color:var(--sf-muted)]">
                {{ fmtErg(LITHOS_PRINCIPAL_FLOOR) }} ERG floor each
              </span>
            </div>
            <div class="flex items-center justify-between gap-2 rounded-xl border border-[color:var(--sf-line)] bg-[color:var(--sf-card)] px-3 py-2">
              <button
                type="button"
                class="sf-btn-outline grid h-7 w-7 place-items-center rounded-lg text-[14px] font-bold"
                :disabled="positionCount <= 1"
                @click="changeCount(-1)"
              >
                −
              </button>
              <div class="text-center">
                <div class="sf-mono text-[16px] font-bold text-[color:var(--sf-ink)]">
                  {{ positionCount }} position{{ positionCount === 1 ? "" : "s" }}
                </div>
                <div v-if="positionCount > 1" class="sf-mono text-[10px] text-[color:var(--sf-muted)]">
                  Uses {{ positionCount }} distinct EIP-3 keys · signed sequentially
                </div>
              </div>
              <button
                type="button"
                class="sf-btn-outline grid h-7 w-7 place-items-center rounded-lg text-[14px] font-bold"
                :disabled="positionCount >= 5"
                @click="changeCount(1)"
              >
                +
              </button>
            </div>
          </div>

          <!-- Priority Fee Input -->
          <div class="space-y-1.5">
            <label
              for="lithos-priority-fee"
              class="block text-[11.5px] font-medium text-[color:var(--sf-ink-2)]"
            >
              Priority Fee (ERG / pos)
            </label>
            <div class="relative flex flex-wrap items-center gap-1">
              <button
                v-for="preset in ['0', '0.001', '0.005', '0.01']"
                :key="preset"
                type="button"
                class="sf-mono rounded-md border px-1.5 py-0.5 text-[10px] transition-colors"
                :class="
                  priorityFeeErgInput === preset
                    ? 'border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt-soft)] text-[color:var(--sf-cobalt)]'
                    : 'border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] text-[color:var(--sf-muted)] hover:text-[color:var(--sf-ink)]'
                "
                @click="setPriorityPreset(preset)"
              >
                {{ preset }}
              </button>
              <button
                v-if="snap"
                type="button"
                class="sf-mono rounded-md border px-1.5 py-0.5 text-[10px] font-semibold transition-colors"
                :class="
                  highestQueuedBidNano > 0n && priorityFeeNanoErg === highestQueuedBidNano
                    ? 'border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt)] text-white'
                    : 'border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt-soft)] text-[color:var(--sf-cobalt)] hover:brightness-110'
                "
                :title="`Set to highest queued bid (${fmtErg(highestQueuedBidNano, 4)} ERG)`"
                @click="setPriorityPreset(bidInputValue(highestQueuedBidNano))"
              >
                Highest Bid
              </button>
              <button
                type="button"
                class="sf-mono rounded-md border px-1.5 py-0.5 text-[10px] font-semibold transition-colors disabled:opacity-50"
                :class="
                  medianBidNano !== null && priorityFeeNanoErg === medianBidNano
                    ? 'border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt)] text-white'
                    : 'border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt-soft)] text-[color:var(--sf-cobalt)] enabled:hover:brightness-110'
                "
                :disabled="medianBidNano === null"
                :title="
                  medianBidNano === null
                    ? 'Median settled bid unavailable'
                    : `Set to the ${LITHOS_SETTLED_BID_WINDOW_DAYS}d median settled bid (${bidInputValue(medianBidNano)} ERG)`
                "
                @click="medianBidNano !== null && setPriorityPreset(bidInputValue(medianBidNano))"
              >
                Median Bid
              </button>
              <div class="inline-flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  class="sf-mono whitespace-nowrap rounded-md border px-1.5 py-0.5 text-[10px] font-semibold transition-colors disabled:opacity-50"
                  :class="[
                    recommendedBidNano !== null && recommendedBidNano === priorityFeeNanoErg
                      ? 'border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt)] text-white'
                      : 'border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt-soft)] text-[color:var(--sf-cobalt)] enabled:hover:brightness-110',
                    { 'motion-safe:animate-pulse': simulatingBid }
                  ]"
                  :disabled="!bidSimulationBook || simulatingBid"
                  :aria-busy="simulatingBid"
                  @click="simulateBid('recommend')"
                >
                  Best Bid (Simulated)
                </button>
                <span class="group inline-flex">
                  <button
                    type="button"
                    class="grid h-5 w-5 place-items-center rounded-md text-[color:var(--sf-dim)] hover:text-[color:var(--sf-cobalt)] focus-visible:text-[color:var(--sf-cobalt)]"
                    aria-label="How bid simulation works"
                    aria-describedby="lithos-bid-simulation-tooltip"
                  >
                    <help-circle-icon class="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                  <span
                    id="lithos-bid-simulation-tooltip"
                    role="tooltip"
                    class="sf-popover pointer-events-none absolute right-0 top-full z-30 mt-1 hidden w-64 max-w-full rounded-xl p-3 text-[11px] leading-relaxed text-[color:var(--sf-ink-2)] group-hover:block group-focus-within:block"
                  >
                    The simulation replays the queue and active set to estimate when the next
                    position settles and unlocks. It assumes constant hashrate and picks the bid
                    with the highest modeled net APR.
                  </span>
                </span>
              </div>
            </div>
            <div class="sf-input-well flex items-center justify-between rounded-xl px-3 py-2">
              <input
                id="lithos-priority-fee"
                :value="priorityFeeErgInput"
                type="number"
                min="0"
                step="any"
                placeholder="0"
                class="sf-mono w-full bg-transparent text-[13.5px] font-semibold text-[color:var(--sf-ink)] outline-none"
                @input="setPriorityPreset(($event.target as HTMLInputElement).value)"
              />
              <span class="sf-mono ml-2 text-[11px] font-semibold text-[color:var(--sf-muted)]">
                ERG
              </span>
            </div>
            <p v-if="bidSimulationError" class="text-[11px] text-[color:var(--sf-warn)]" role="status">
              {{ bidSimulationError }}
            </p>
            <p v-if="feeBreakdown.belowSoftFloor" class="text-[11px] text-[color:var(--sf-warn)]">
              Lithos client convention discourages nonzero priority fees below 0.001 ERG.
            </p>
            <div
              v-else-if="feeBreakdown.exceedsBreakeven"
              class="flex items-start gap-2 rounded-xl border border-amber-500/45 bg-amber-500/12 px-2.5 py-2 text-[11px] leading-snug text-amber-800 dark:text-amber-200"
            >
              <alert-triangle-icon
                class="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-300"
              />
              <span>
                <strong>Above 0.085 ERG break-even:</strong> the 3 ERG coinbase no longer covers
                your principal + bid, so you can only gain net value from block transaction fees.
              </span>
            </div>
          </div>

          <!-- EIP-3 Lender Key Selector -->
          <div class="space-y-2 rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] p-3">
            <div class="flex items-center justify-between gap-2">
              <span class="sf-mono inline-flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.1em] text-[color:var(--sf-muted)]">
                <key-icon class="h-3 w-3 text-[color:var(--sf-cobalt)]" />
                <span>Lender EIP-3 Key{{ positionCount > 1 ? "s" : "" }}</span>
              </span>
              <button
                v-if="wallet.connected"
                type="button"
                class="sf-mono inline-flex items-center gap-1 text-[10.5px] text-[color:var(--sf-cobalt)] hover:underline"
                :disabled="refreshingWallet"
                @click="refreshWalletAddresses"
              >
                <refresh-cw-icon
                  class="h-2.5 w-2.5"
                  :class="refreshingWallet ? 'animate-spin' : ''"
                />
                <span>Refresh Wallet</span>
              </button>
            </div>

            <template v-if="!wallet.connected">
              <p class="text-[11.5px] text-[color:var(--sf-muted)]">
                Connect Nautilus to scan your wallet's addresses against the active set, queue,
                mempool, and 50-block PoS retiring hold.
              </p>
            </template>

            <template v-else-if="selectedLenderKeys.length >= positionCount">
              <div class="space-y-1">
                <div
                  v-for="(k, i) in selectedLenderKeys"
                  :key="k.keyHash"
                  class="sf-mono flex items-center justify-between gap-2 rounded-lg border border-[color:var(--sf-line-bid)] bg-[color:var(--sf-card)] px-2.5 py-1.5 text-[11px]"
                >
                  <span class="flex items-center gap-1.5 text-[color:var(--sf-ink)]">
                    <check-circle-icon class="h-3.5 w-3.5 text-[color:var(--sf-bid)]" />
                    <span>#{{ i + 1 }} {{ shortenString(k.address, 14) }}</span>
                  </span>
                  <span class="text-[10px] text-[color:var(--sf-bid)]">
                    {{ k.source === "unused" ? "Free EIP-3" : "Free (Reusable)" }}
                  </span>
                </div>
              </div>
            </template>

            <template v-else>
              <div class="space-y-2 rounded-xl border border-[color:var(--sf-line-ask)] bg-[color:var(--sf-ask-soft)]/50 p-2.5 text-[11.5px]">
                <div class="font-semibold text-[color:var(--sf-ask)]">
                  Need {{ positionCount - selectedLenderKeys.length }} More Available Address{{
                    positionCount - selectedLenderKeys.length === 1 ? "" : "es"
                  }}
                </div>
                <p class="text-[color:var(--sf-ink-2)]">
                  Every active/queued position needs a distinct address not currently in the queue,
                  active collateral set, or 50-block PoS hold. In
                  <strong>Nautilus → Receive</strong>, click <strong>Add new address</strong>, then
                  click <strong>Refresh Wallet</strong> above.
                </p>
              </div>
            </template>

            <!-- Optional toggle + full address audit drawer -->
            <div v-if="wallet.connected" class="flex items-center justify-between pt-0.5 text-[11px]">
              <label class="inline-flex cursor-pointer items-center gap-1.5 text-[color:var(--sf-muted)]">
                <input
                  v-model="allowUsedWalletAddresses"
                  type="checkbox"
                  class="h-3.5 w-3.5 accent-[color:var(--sf-cobalt)]"
                />
                <span>Include used addresses free of Lithos</span>
              </label>
              <button
                type="button"
                class="inline-flex items-center gap-0.5 text-[color:var(--sf-muted)] hover:text-[color:var(--sf-ink)]"
                @click="keyDrawerOpen = !keyDrawerOpen"
              >
                <span>All ({{ lithos.evaluatedWalletKeys.length }})</span>
                <chevron-up-icon v-if="keyDrawerOpen" class="h-3 w-3" />
                <chevron-down-icon v-else class="h-3 w-3" />
              </button>
            </div>

            <div
              v-if="keyDrawerOpen && wallet.connected"
              class="max-h-40 space-y-1 overflow-y-auto border-t border-[color:var(--sf-line)] pt-2"
            >
              <div
                v-for="k in lithos.evaluatedWalletKeys"
                :key="k.keyHash"
                class="sf-mono flex items-center justify-between gap-2 text-[10px]"
              >
                <span class="truncate text-[color:var(--sf-ink-2)]">
                  {{ shortenString(k.address, 14) }} ({{ k.source }})
                </span>
                <span
                  :class="k.available ? 'text-[color:var(--sf-bid)]' : 'text-[color:var(--sf-ask)]'"
                >
                  {{ k.available ? "Free" : k.exclusion?.reason }}
                </span>
              </div>
            </div>
          </div>

          <!-- Exact Cost & Return Summary -->
          <div class="space-y-1.5 rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-card)] p-3 text-[12px]">
            <div class="flex items-center justify-between">
              <span class="text-[color:var(--sf-muted)]">Principal + Priority + Fee</span>
              <span class="sf-mono font-semibold text-[color:var(--sf-ink)]">
                {{ fmtErg(totalErgNeeded) }} ERG
              </span>
            </div>
            <div class="flex items-center justify-between">
              <span class="text-[color:var(--sf-muted)]">Estimated Returnable LIT Permit</span>
              <span class="sf-mono font-semibold text-[color:var(--sf-cobalt)]">
                {{ fmtLit(steppedPermits.totalPermit) }} LIT
              </span>
            </div>
            <div class="flex items-center justify-between">
              <span class="text-[color:var(--sf-muted)]">Expected Net / Position</span>
              <span
                class="sf-mono font-semibold"
                :class="
                  (liveEconomics?.expectedNetErg ?? 0n) >= 0n
                    ? 'text-[color:var(--sf-bid)]'
                    : 'text-[color:var(--sf-ask)]'
                "
              >
                {{ (liveEconomics?.expectedNetErg ?? 0n) >= 0n ? "+" : "" }}{{
                  fmtErg(liveEconomics?.expectedNetErg ?? 0n)
                }}
                ERG + fees
              </span>
            </div>
            <div
              class="flex items-center justify-between border-t border-[color:var(--sf-line)] pt-1.5"
            >
              <span class="text-[color:var(--sf-muted)]">Est. Cycle / APR</span>
              <span class="sf-mono text-right font-semibold text-[color:var(--sf-ink)]">
                <template v-if="currentBidQuote?.medianCycleDays != null">
                  ~{{ formatNumber(currentBidQuote.medianCycleDays, 1, 1) }}d ·
                  <template v-if="currentBidQuote.expectedAprPct !== null">
                    {{ formatNumber(currentBidQuote.expectedAprPct, 1, 1) }}% modeled APR
                  </template>
                  <template v-else>APR unavailable</template>
                </template>
                <template v-else-if="currentBidQuote">Beyond simulation horizon</template>
                <template v-else-if="bidSimulationBook && !currentBidQuoteResult">Calculating…</template>
                <template v-else-if="currentBidQuoteResult">Estimate unavailable</template>
                <template v-else>Waiting for live market data</template>
              </span>
            </div>
            <div v-if="currentBidQuote?.p90CycleDays != null" class="text-right text-[10.5px] text-[color:var(--sf-muted)]">
              90% of runs unlocked within {{ formatNumber(currentBidQuote.p90CycleDays, 1, 1) }}d
              for the next position.
            </div>
          </div>

          <!-- Primary Action CTA -->
          <button
            v-if="!wallet.connected"
            type="button"
            class="sf-btn-cobalt flex h-11 w-full items-center justify-center gap-2 rounded-xl text-[13.5px]"
            @click="wallet.connect('nautilus')"
          >
            <span>Connect Nautilus to Join</span>
          </button>

          <button
            v-else
            type="button"
            class="sf-btn-cobalt flex h-11 w-full items-center justify-center gap-2 rounded-xl text-[13.5px] disabled:cursor-not-allowed disabled:opacity-45"
            :disabled="!canOpenJoinReview"
            @click="joinModalOpen = true"
          >
            <lock-icon v-if="DISABLE_LITHOS_TX_SIGNING" class="h-4 w-4" />
            <span>
              <template v-if="!snap">Syncing Protocol...</template>
              <template v-else-if="!snap.pinsValid">Contract Pin Mismatch — Disabled</template>
              <template v-else-if="marketChecksFailed">Waiting for complete market data…</template>
              <template v-else-if="selectedLenderKeys.length < positionCount">
                Derive Free EIP-3 Address First
              </template>
              <template v-else-if="!hasEnoughErg">Insufficient ERG Balance</template>
              <template v-else-if="!hasEnoughLit">Insufficient LIT Balance</template>
              <template v-else-if="DISABLE_LITHOS_TX_SIGNING">
                Review Join (Preview Mode)
              </template>
              <template v-else>
                Review &amp; Join{{ positionCount > 1 ? ` (${positionCount} Positions)` : "" }}
              </template>
            </span>
          </button>

          <p class="text-center text-[11px] leading-snug text-[color:var(--sf-muted)]">
            Joins are irreversible once confirmed and cannot be withdrawn or cancelled.
          </p>
        </div>
      </aside>
    </div>

    <!-- Pre-flight Join Review & Sign Modal -->
    <transition name="sf-modal">
      <lithos-join-modal
        v-if="joinModalOpen"
        :lender-addresses="selectedLenderKeys.map((k) => k.address)"
        :priority-fee-nano-erg="priorityFeeNanoErg"
        @close="joinModalOpen = false"
        @submitted="activeTab = 'positions'"
      />
    </transition>
  </div>
</template>
