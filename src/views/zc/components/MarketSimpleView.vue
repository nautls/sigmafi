<script setup lang="ts">
import {
  ArrowRightIcon,
  ArrowUpRightIcon,
  ChevronRightIcon,
  GridIcon,
  InfoIcon,
  SearchIcon,
  ShieldIcon
} from "@zhuowenli/vue-feather-icons";
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { ExecutionPreviewPayload } from "./ExecutionPreviewModal.vue";
import MarketSimpleSidebar, {
  SimpleSidebarPrefill,
  SimpleSidebarSide
} from "./MarketSimpleSidebar.vue";
import ZcInteractiveChart, {
  ChartDotPoint,
  ChartLayer,
  ChartReadout
} from "./ZcInteractiveChart.vue";
import ZcOrderMark from "./ZcOrderMark.vue";
import MarketCoin from "@/components/MarketCoin.vue";
import { zcApi } from "@/services/zcApi";
import {
  ZcAskSummary,
  ZcCurves,
  ZcDurationUnit,
  ZcFillSummary,
  ZcMarket,
  ZcOfferSummary
} from "@/types/zc";
import {
  bandFor,
  bestAskNear,
  bestWindowAskAt,
  dateAtHeight,
  DAY_BLOCKS,
  DEFAULT_COVER,
  fixedAskDots,
  formatApr,
  formatAxisDays,
  formatCompact,
  formatDur,
  formatDurLong,
  formatMarketAmount,
  formatNumber,
  isOracleRefreshingOnly,
  kindLabel,
  lineAt,
  MIN_MATURITY_BLOCKS,
  nearestAskDot,
  niceDomain,
  offerYieldAt,
  snapMaturity,
  windowAskLine,
  YEAR_BLOCKS
} from "@/utils/zcMath";

const TERMS = [7, 30, 60, 90, 180, 365] as const;

const HEAD_COPY: Record<
  SimpleSidebarSide,
  { line1: string; line2: string; caption: string; eyebrow: string }
> = {
  lend: {
    eyebrow: "Fixed-term capital · your terms",
    line1: "Put capital",
    line2: "to work.",
    caption:
      "Enter what you want to lend. See the APR the book pays now, then lend in one step or leave an offer that waits for your rate."
  },
  borrow: {
    eyebrow: "Fixed-term credit · transparent cost",
    line1: "See what",
    line2: "you repay.",
    caption:
      "Enter what you need. The best bid sets your APR; pick a maturity and a cover level and see the repayment before you lock collateral."
  },
  sell: {
    eyebrow: "Secondary liquidity · zero-coupon bonds",
    line1: "Sell your",
    line2: "ZC bonds.",
    caption:
      "Choose a bond or shares you hold. See what today's best bid pays for it, then list directly or shape a custom ask in the studio."
  }
};

const EMPTY_CURVES: ZcCurves = {
  domain: [0, YEAR_BLOCKS],
  bidLine: [],
  askLine: [],
  dots: [],
  windows: [],
  totals: {
    asks: { matchable: 0, count: 0, cost: 0 },
    offers: { matchable: 0, count: 0, capital: 0 }
  },
  searched: { bids: 0, bidTotal: 0, asks: 0, askTotal: 0 }
};

const RATE_HELP =
  "Simple APR = (repayment / price − 1) × (1 year / time left), before transaction and batcher fees.";

const props = withDefaults(
  defineProps<{
    market: ZcMarket;
    height: number;
    oraclePrice: number;
    oracleRefreshing: boolean;
    connected: boolean;
    revision: number;
    refreshSeq: number;
    unit: ZcDurationUnit;
    totalAsksCount: number;
    totalOffersCount: number;
    prefill?: SimpleSidebarPrefill | null;
  }>(),
  {
    prefill: null
  }
);

const emit = defineEmits<{
  (e: "preview", payload: ExecutionPreviewPayload): void;
  (e: "view-all", tab?: "borrows" | "offers"): void;
}>();

const router = useRouter();

const side = ref<SimpleSidebarSide>("lend");
const tenor = ref<number>(90);
const cover = ref<number>(DEFAULT_COVER);
const sellRemBlocks = ref<number | null>(null);

watch(
  () => props.prefill?.seq,
  () => {
    const pf = props.prefill;
    if (!pf) return;
    side.value = pf.side;
    if (pf.days && pf.days >= 1) {
      tenor.value = TERMS.reduce((a, b) =>
        Math.abs(b - pf.days!) < Math.abs(a - pf.days!) ? b : a
      );
    }
    if (pf.cover && pf.cover >= 125) {
      const covers = [125, 150, 175, 200] as const;
      cover.value = covers.find((c) => c >= pf.cover!) ?? covers[covers.length - 1];
    }
  },
  { immediate: true }
);

const T = computed(() => tenor.value * DAY_BLOCKS);
const maturity = computed(() =>
  props.height > 0 ? snapMaturity(props.height + T.value, props.height) : T.value
);
const D = computed(() =>
  props.height > 0 ? Math.max(DAY_BLOCKS, maturity.value - props.height) : T.value
);
const wantBlocks = computed(() => (side.value === "sell" ? sellRemBlocks.value : D.value));

const activeTone = computed<"bid" | "ask" | "cobalt">(() =>
  side.value === "lend" ? "bid" : side.value === "borrow" ? "ask" : "cobalt"
);

const headCopy = computed(() => HEAD_COPY[side.value]);

const totalListingsCount = computed(() => props.totalAsksCount + props.totalOffersCount);

// ── Live Market Queries Scoped to Simple Settings ────────────────────────────
const curves = ref<ZcCurves | null>(null);
const askList = ref<ZcAskSummary[]>([]);
const offerList = ref<ZcOfferSummary[]>([]);
const fills = ref<ZcFillSummary[]>([]);
const marketLoading = ref(false);

let lastTotalsKey = "";
let lastStableTotals: ZcCurves["totals"] | null = null;

let bookAc: AbortController | null = null;
let fillsAc: AbortController | null = null;

async function fetchSimpleMarket() {
  if (bookAc) bookAc.abort();
  if (!props.connected) {
    curves.value = null;
    askList.value = [];
    offerList.value = [];
    return;
  }

  const ac = new AbortController();
  bookAc = ac;
  const m = props.market;
  const covBps = Math.round(cover.value * 100);
  const queryMatchable = !props.oracleRefreshing;
  const offerRange =
    wantBlocks.value != null
      ? { from: wantBlocks.value, to: wantBlocks.value }
      : { from: MIN_MATURITY_BLOCKS, to: T.value };

  marketLoading.value = curves.value === null;
  try {
    const [curvesRes, asksRes, offersRes] = await Promise.all([
      zcApi.getCurves(m, { coverage: covBps, kind: "all", matchable: queryMatchable, grid: false }, ac.signal),
      zcApi.listAsks(
        m,
        {
          coverage: covBps,
          kind: "all",
          matchable: queryMatchable,
          sort: "apr",
          limit: 40
        },
        ac.signal
      ),
      side.value !== "lend"
        ? zcApi.listOffers(
            m,
            {
              coverage: covBps,
              kind: "all",
              matchable: queryMatchable,
              ...offerRange,
              sort: "apr",
              limit: 24
            },
            ac.signal
          )
        : Promise.resolve([] as ZcOfferSummary[])
    ]);

    if (ac.signal.aborted) return;
    curves.value = curvesRes;
    askList.value = asksRes;
    if (side.value !== "lend") offerList.value = offersRes;

    const key = `${m}|${cover.value}`;
    if (!props.oracleRefreshing) {
      lastTotalsKey = key;
      lastStableTotals = curvesRes.totals;
    } else if (lastTotalsKey !== key) {
      lastTotalsKey = key;
      lastStableTotals = null;
    }
  } catch (err) {
    if ((err as Error)?.name === "AbortError") return;
  } finally {
    if (!ac.signal.aborted) {
      marketLoading.value = false;
    }
  }
}

async function fetchRecentFills() {
  if (fillsAc) fillsAc.abort();
  if (!props.connected) {
    fills.value = [];
    return;
  }
  const ac = new AbortController();
  fillsAc = ac;
  const fromHeight = props.height > 0 ? Math.max(0, props.height - 5040) : 0;
  try {
    const res = await zcApi.listFillsResult(
      props.market,
      { fromHeight, limit: 200 },
      ac.signal
    );
    if (!ac.signal.aborted) {
      fills.value = res.items;
    }
  } catch {
    // fail-soft if fills history is unavailable
  }
}

watch(
  [
    () => props.connected,
    () => props.revision,
    () => props.refreshSeq,
    () => props.market,
    () => props.oracleRefreshing,
    side,
    tenor,
    cover,
    sellRemBlocks
  ],
  () => {
    void fetchSimpleMarket();
  },
  { immediate: true }
);

watch(
  [() => props.connected, () => props.revision, () => props.refreshSeq, () => props.market],
  () => {
    void fetchRecentFills();
  },
  { immediate: true }
);

onBeforeUnmount(() => {
  bookAc?.abort();
  fillsAc?.abort();
});

const rb = computed<ZcCurves>(() => curves.value || EMPTY_CURVES);
const askById = computed(() => new Map(askList.value.map((a) => [a.id, a])));

// ── Snapshot KPI Calculations (matching Simple.js) ───────────────────────────
const weightedFillApr = computed<number | null>(() => {
  if (!fills.value.length) return null;
  const vol = fills.value.reduce((acc, x) => acc + x.cost, 0);
  if (!(vol > 0)) return null;
  return fills.value.reduce((acc, x) => acc + x.cost * (x.yieldBps ?? 0), 0) / vol;
});

const liveTotals = computed(() => {
  const c = rb.value.totals;
  const refreshing = props.oracleRefreshing;
  const key = `${props.market}|${cover.value}`;
  const cached = lastTotalsKey === key ? lastStableTotals : null;

  const offers =
    !refreshing || c.offers.matchable > 0 || c.offers.count === 0
      ? c.offers
      : cached?.offers || (() => {
          const list = offerList.value.filter((o) => o.ok || isOracleRefreshingOnly(o));
          return {
            matchable: list.length,
            count: c.offers.count,
            capital: list.reduce((n, o) => n + o.capital, 0)
          };
        })();

  const asks =
    !refreshing || c.asks.matchable > 0 || c.asks.count === 0
      ? c.asks
      : cached?.asks || (() => {
          const list = askList.value.filter((a) => a.ok || isOracleRefreshingOnly(a));
          return {
            matchable: list.length,
            count: c.asks.count,
            cost: list.reduce((n, a) => n + (a.quote?.cost || 0), 0)
          };
        })();

  return { offers, asks };
});

// ── Rates Now Chart & Gliding Maturity Table (ported from Simple.js) ─────────
const askDots = computed(() => fixedAskDots(rb.value));

const rateRows = computed(() =>
  TERMS.map((d) => {
    const blocks = d * DAY_BLOCKS;
    const bid = lineAt(rb.value.bidLine, blocks);
    const ask = bestAskNear(rb.value, blocks, askById.value, props.height, bandFor(blocks));
    const askNote =
      ask == null
        ? `no ask near ${formatDur(blocks, props.unit)}`
        : ask.d === blocks
          ? null
          : `best ask near here matures at ${formatDur(ask.d, props.unit)}`;
    return { d, blocks, bid, ask, askNote };
  })
);

const activeTenorIndex = computed(() => {
  const idx = TERMS.indexOf(tenor.value as (typeof TERMS)[number]);
  return idx >= 0 ? idx : 3;
});

const rateChartLayers = computed<ChartLayer[]>(() => {
  const xs = Array.from({ length: 61 }, (_, i) => Math.max(1, i * 6));
  const bidPts = xs.map((x) => {
    const v = lineAt(rb.value.bidLine, x * DAY_BLOCKS);
    return { x, y: v == null ? null : v / 100 };
  });
  const winLine = windowAskLine(rb.value, askById.value, props.height).map((p) => ({
    x: p.d / DAY_BLOCKS,
    y: p.y == null ? null : p.y / 100
  }));

  const layers: ChartLayer[] = [
    {
      type: "band",
      key: "tenor-band",
      x0: 0,
      x1: tenor.value,
      color: side.value === "borrow" ? "var(--sf-ask)" : "var(--sf-cobalt)",
      opacity: 0.1
    },
    {
      type: "vline",
      key: "tenor-edge",
      x: tenor.value,
      color: side.value === "borrow" ? "var(--sf-ask)" : "var(--sf-cobalt)",
      dash: "3 4",
      opacity: 0.55
    },
    {
      type: "area",
      key: "bid-area",
      points: bidPts,
      color: "var(--sf-bid)",
      opacity: 0.12
    },
    {
      type: "line",
      key: "bid-line",
      color: "var(--sf-bid)",
      width: 2.3,
      points: bidPts
    }
  ];

  if (winLine.some((p) => p.y != null)) {
    layers.push({
      type: "line",
      key: "ask-window-line",
      color: "var(--sf-ask)",
      width: 2.2,
      points: winLine
    });
  }

  if (askDots.value.length > 0) {
    layers.push({
      type: "dots",
      key: "ask-dots",
      clickable: true,
      points: askDots.value.map((q) => ({
        id: q.id,
        x: q.d / DAY_BLOCKS,
        y: q.y / 100,
        r: 3.8,
        color: "var(--sf-ask)",
        opacity: q.ok || props.oracleRefreshing ? 0.94 : 0.45,
        title: `${formatApr(q.y)} · ${formatDur(q.d, props.unit)}`
      }))
    });
  }

  return layers;
});

const rateChartYDomain = computed<[number, number]>(() => {
  const ys: (number | null)[] = [];
  for (const layer of rateChartLayers.value) {
    if (layer.type === "line" || layer.type === "dots") {
      for (const p of layer.points) ys.push(p.y);
    }
  }
  return niceDomain(ys, 0.16, true);
});

const rateChartHover = (xv: number): ChartReadout => {
  const snap = Math.max(DAY_BLOCKS / 2, (365 * DAY_BLOCKS) / 200);
  const dot = nearestAskDot(askDots.value, xv * DAY_BLOCKS, snap);
  const d = dot ? dot.d : Math.max(1, Math.round(xv * DAY_BLOCKS));
  const b = lineAt(rb.value.bidLine, d);
  const w = bestWindowAskAt(rb.value, d, askById.value, props.height);
  const a = dot ? Math.max(dot.y, w ?? -Infinity) : w;
  return {
    header: `${formatDur(d, props.unit)} to maturity`,
    marks: [
      { y: b == null ? null : b / 100, color: "var(--sf-bid)" },
      { y: a == null ? null : a / 100, color: "var(--sf-ask)" }
    ],
    rows: [
      { label: "Lenders earn", value: formatApr(a), tone: "ask" },
      { label: "Borrowers pay", value: formatApr(b), tone: "bid" }
    ]
  };
};

function handleDotClick(pt: ChartDotPoint) {
  if (pt.id) {
    void router.push({ name: "zc-bond", params: { id: pt.id } });
  }
}

// ── Curated Explore Feed (matching Simple.js) ────────────────────────────────
const exploreAsks = computed(() =>
  askList.value
    .filter(
      (a) =>
        (a.ok || (props.oracleRefreshing && isOracleRefreshingOnly(a))) &&
        !a.owner &&
        a.pricing !== "window" &&
        a.quote != null &&
        a.quote.d >= MIN_MATURITY_BLOCKS &&
        a.quote.d <= T.value
    )
    .slice(0, 4)
);

const exploreBids = computed(() => {
  const w = wantBlocks.value;
  return offerList.value
    .filter(
      (o) =>
        (o.ok || (props.oracleRefreshing && isOracleRefreshingOnly(o))) &&
        !o.owner &&
        (w == null || (o.minBlocks <= w && o.maxBlocks >= w))
    )
    .sort(
      (a, b) =>
        (offerYieldAt(a, w ?? a.minBlocks) ?? 1e9) - (offerYieldAt(b, w ?? b.minBlocks) ?? 1e9)
    )
    .slice(0, 4);
});

const exploreHeading = computed(() =>
  side.value === "lend"
    ? "Asks to explore"
    : side.value === "borrow"
      ? "Lenders posting terms"
      : "Buyers for your bonds"
);

const exploreCaption = computed(() => {
  if (side.value === "lend") {
    return `The best APRs maturing within ${formatDurLong(T.value, props.unit)} at cover ≥ ${cover.value}%. Each keeps its own borrower and collateral.`;
  }
  if (side.value === "borrow") {
    return `Lend offers that accept a ${formatDurLong(D.value, props.unit)} loan at cover ≥ ${cover.value}%. Your collateral and APR still have to clear each one.`;
  }
  return "Lend offers buy resale bonds that clear their curve. Each offer has its own maturities and cover floor.";
});

function offerEvalBlocks(o: ZcOfferSummary): number {
  if (side.value === "borrow") return D.value;
  if (sellRemBlocks.value != null) return sellRemBlocks.value;
  return o.minBlocks;
}

function onCardPointerMove(e: MouseEvent) {
  const el = e.currentTarget as HTMLElement;
  const r = el.getBoundingClientRect();
  el.style.setProperty("--spot-x", `${e.clientX - r.left}px`);
  el.style.setProperty("--spot-y", `${e.clientY - r.top}px`);
}
</script>

<template>
  <div class="simple-shell mx-auto flex w-full max-w-[1380px] flex-1 flex-col gap-6 pb-10">
    <!-- ================================================================
         UTILITY MODE RIBBON — View Switcher + Basis + View All Offers
         ================================================================ -->
    <div
      class="simple-ribbon flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-card-glass)] px-3.5 py-2 backdrop-blur-md sm:px-4"
    >
      <div class="flex flex-wrap items-center gap-3">
        <div class="sf-seg text-[11.5px]" role="tablist" aria-label="Market view mode">
          <button
            type="button"
            role="tab"
            aria-selected="true"
            class="sf-seg-btn is-active tone-cobalt px-3 py-1"
          >
            Simple
          </button>
          <button
            type="button"
            role="tab"
            aria-selected="false"
            class="sf-seg-btn px-3 py-1"
            @click="emit('view-all', side === 'lend' ? 'borrows' : 'offers')"
          >
            All Offers
          </button>
        </div>

        <span class="hidden text-[12px] text-[color:var(--sf-muted)] md:inline">
          Lend, borrow or sell in a few fields. Switch to All Offers to browse every listing.
        </span>
      </div>

      <div class="flex items-center gap-3">
        <span
          class="sf-mono hidden items-center gap-1.5 text-[11px] text-[color:var(--sf-muted)] sm:inline-flex"
          :title="RATE_HELP"
        >
          <info-icon class="h-3.5 w-3.5 text-[color:var(--sf-dim)]" />
          <span>Simple APR · before fees</span>
        </span>

        <button
          type="button"
          class="view-all-btn group inline-flex h-8 items-center gap-1.5 rounded-full px-3.5 text-[12px] font-semibold"
          @click="emit('view-all', side === 'lend' ? 'borrows' : 'offers')"
        >
          <grid-icon class="h-3.5 w-3.5" />
          <span>View all offers</span>
          <span
            v-if="connected && totalListingsCount > 0"
            class="sf-mono rounded-full bg-[color:var(--sf-cobalt-soft)] px-1.5 py-[1px] text-[10px] font-bold text-[color:var(--sf-cobalt)]"
          >
            {{ totalListingsCount }}
          </span>
          <arrow-right-icon class="h-3.5 w-3.5 transition-transform duration-200 group-hover:translate-x-0.5" />
        </button>
      </div>
    </div>

    <!-- ================================================================
         MAIN TWO-COLUMN SIMPLE LAYOUT
         ================================================================ -->
    <div
      class="grid grid-cols-1 items-start gap-7 lg:grid-cols-[minmax(0,1fr)_390px] xl:grid-cols-[minmax(0,1fr)_420px] xl:gap-11"
    >
      <!-- LEFT COLUMN: Layered Editorial Intro + Snapshot + Contrast Rates + Curated Feed -->
      <div class="flex min-w-0 flex-col gap-7">
        <!-- 1. OPEN EDITORIAL HERO STAGE (Intent-Reactive Atmospheric Lighting) -->
        <section
          class="simple-intro sf-rise relative overflow-hidden rounded-[26px] rounded-tl-[8px] px-5 py-6 sm:px-7 sm:py-7"
          :data-tone="activeTone"
        >
          <div class="intro-orb-primary" aria-hidden="true" />
          <div class="intro-orb-secondary" aria-hidden="true" />
          <div class="intro-beam-top" aria-hidden="true" />
          <svg
            class="intro-arcs pointer-events-none absolute right-0 top-0 h-full w-72"
            viewBox="0 0 280 220"
            fill="none"
            aria-hidden="true"
          >
            <circle cx="245" cy="24" r="118" stroke="currentColor" stroke-width="1" stroke-dasharray="3 8" />
            <circle cx="245" cy="24" r="180" stroke="currentColor" stroke-width="1" />
          </svg>

          <div class="relative z-10 flex flex-col gap-4">
            <div class="flex flex-wrap items-center justify-between gap-3">
              <span
                class="intro-eyebrow sf-mono inline-flex items-center gap-2 rounded-full border px-3 py-1 text-[10.5px] font-semibold uppercase tracking-[0.12em]"
                :data-tone="activeTone"
              >
                <span class="intro-eyebrow-dot h-1.5 w-1.5 rounded-full" />
                <span>{{ headCopy.eyebrow }}</span>
              </span>

              <div
                class="inline-flex items-center gap-2 rounded-full border border-[color:var(--sf-line-strong)] bg-[color:var(--sf-card-glass)] px-2.5 py-1 backdrop-blur-sm"
              >
                <market-coin :market="market" :size="18" bare />
                <span class="sf-mono text-[11px] font-semibold text-[color:var(--sf-ink)]">
                  {{ market }} Market
                </span>
              </div>
            </div>

            <div class="max-w-[560px]">
              <h1 class="sf-serif simple-headline text-[color:var(--sf-ink)]">
                <span class="block">{{ headCopy.line1 }}</span>
                <em class="simple-shimmer block" :data-tone="activeTone">{{ headCopy.line2 }}</em>
              </h1>
              <p class="mt-3.5 max-w-[50ch] text-[14px] leading-[1.72] text-[color:var(--sf-ink-2)]">
                {{ headCopy.caption }}
              </p>
            </div>
          </div>
        </section>

        <!-- 2. FLOATING SCULPTURAL SNAPSHOT STRIP (3 Varied-Color Bento Stat Cards) -->
        <section aria-label="Market snapshot" class="sf-rise sf-rise-d1">
          <div class="grid grid-cols-1 gap-3.5 sm:grid-cols-3">
            <!-- Metric 1: Recent filled APR (Emerald) -->
            <div
              class="sf-bento snap-card rounded-[20px] rounded-tl-[6px] px-5 py-[18px]"
              data-tone="bid"
              title="Fills over the last ~7 days, weighted by the amount paid. Each loan has its own maturity, collateral and risk."
              @mousemove="onCardPointerMove"
            >
              <span class="snap-beam" aria-hidden="true" />
              <span class="snap-glow" aria-hidden="true" />
              <div class="flex items-center justify-between gap-2">
                <span class="sf-mono text-[10.5px] font-semibold uppercase tracking-[0.1em] text-[color:var(--sf-muted)]">
                  Recent filled APR
                </span>
                <span class="h-1.5 w-1.5 rounded-full bg-[color:var(--sf-bid)] opacity-80" />
              </div>
              <div class="sf-serif mt-2 text-[31px] font-medium leading-none tracking-[-0.03em] text-[color:var(--sf-bid)]">
                {{ connected ? formatApr(weightedFillApr) : "—" }}
              </div>
              <div class="sf-mono mt-2 text-[11px] text-[color:var(--sf-dim)]">
                {{ fills.length }} fill{{ fills.length === 1 ? "" : "s" }} · last
                {{ unit === "blocks" ? "5,040 blocks" : "~7 days" }}
              </div>
            </div>

            <!-- Metric 2: Capital in offers (Cobalt) -->
            <button
              type="button"
              class="sf-bento snap-card rounded-[20px] px-5 py-[18px] text-left"
              data-tone="cobalt"
              title="Capital resting in matchable lend offers at your cover level. Click to inspect all lend offers."
              @mousemove="onCardPointerMove"
              @click="emit('view-all', 'offers')"
            >
              <span class="snap-beam" aria-hidden="true" />
              <span class="snap-glow" aria-hidden="true" />
              <div class="flex items-center justify-between gap-2">
                <span class="sf-mono text-[10.5px] font-semibold uppercase tracking-[0.1em] text-[color:var(--sf-muted)]">
                  Capital in offers
                </span>
                <span class="h-1.5 w-1.5 rounded-full bg-[color:var(--sf-cobalt)] opacity-80" />
              </div>
              <div class="mt-2 flex items-baseline gap-1.5">
                <span class="sf-serif text-[31px] font-medium leading-none tracking-[-0.03em] text-[color:var(--sf-ink)]">
                  {{ connected ? formatCompact(liveTotals.offers.capital) : "—" }}
                </span>
                <span v-if="connected" class="sf-mono text-[12px] font-semibold text-[color:var(--sf-muted)]">
                  {{ market }}
                </span>
              </div>
              <div class="sf-mono mt-2 text-[11px] text-[color:var(--sf-dim)]">
                {{ liveTotals.offers.matchable }} lend
                {{ liveTotals.offers.matchable === 1 ? "offer" : "offers" }} · ≥{{ cover }}%
              </div>
            </button>

            <!-- Metric 3: Asking amount (Amber) -->
            <button
              type="button"
              class="sf-bento snap-card rounded-[20px] rounded-br-[6px] px-5 py-[18px] text-left"
              data-tone="ask"
              title="What every matchable ask costs to fund or buy now. Click to inspect all borrows & resales."
              @mousemove="onCardPointerMove"
              @click="emit('view-all', 'borrows')"
            >
              <span class="snap-beam" aria-hidden="true" />
              <span class="snap-glow" aria-hidden="true" />
              <div class="flex items-center justify-between gap-2">
                <span class="sf-mono text-[10.5px] font-semibold uppercase tracking-[0.1em] text-[color:var(--sf-muted)]">
                  Asking amount
                </span>
                <span class="h-1.5 w-1.5 rounded-full bg-[color:var(--sf-ask)] opacity-80" />
              </div>
              <div class="mt-2 flex items-baseline gap-1.5">
                <span class="sf-serif text-[31px] font-medium leading-none tracking-[-0.03em] text-[color:var(--sf-ink)]">
                  {{ connected ? formatCompact(liveTotals.asks.cost) : "—" }}
                </span>
                <span v-if="connected" class="sf-mono text-[12px] font-semibold text-[color:var(--sf-muted)]">
                  {{ market }}
                </span>
              </div>
              <div class="sf-mono mt-2 text-[11px] text-[color:var(--sf-dim)]">
                {{ liveTotals.asks.matchable }}
                {{ liveTotals.asks.matchable === 1 ? "ask" : "asks" }} open now
              </div>
            </button>
          </div>

          <p class="mt-2.5 px-1 text-[11px] text-[color:var(--sf-dim)]">
            Historical APR is weighted by amount paid. Individual loans have different collateral and risks.
          </p>
        </section>

        <!-- 3. APR BY MATURITY — Deep Midnight-Sapphire Contrast Showcase (Landing-Style Depth) -->
        <section
          aria-label="Rates by maturity"
          class="sf-contrast-band simple-rates-stage sf-rise sf-rise-d2 relative overflow-hidden rounded-[26px] rounded-tr-[8px] border border-[color:var(--sf-line-strong)] p-5 sm:p-6"
        >
          <div class="rates-stage-glow" aria-hidden="true" />
          <div class="rates-stage-beam" aria-hidden="true" />

          <div class="relative z-10 flex flex-col gap-5">
            <!-- Stage Header + Dual Legend -->
            <div class="flex flex-wrap items-end justify-between gap-3">
              <div>
                <span class="sf-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-[color:var(--sf-muted)]">
                  Rates now · cover ≥ {{ cover }}%
                </span>
                <h2 class="sf-serif mt-1 text-[25px] font-medium leading-tight tracking-[-0.03em] text-[color:var(--sf-ink)]">
                  APR by maturity
                </h2>
              </div>

              <div class="sf-mono flex flex-wrap items-center gap-3 text-[11px] text-[color:var(--sf-ink-2)]">
                <span class="inline-flex items-center gap-1.5">
                  <i
                    class="inline-block h-2 w-2 rounded-full"
                    style="background: var(--sf-ask); box-shadow: 0 0 8px var(--sf-ask)"
                  />
                  <span>Lenders earn</span>
                </span>
                <span class="inline-flex items-center gap-1.5">
                  <i
                    class="inline-block h-[3px] w-3.5 rounded-full"
                    style="background: var(--sf-bid); box-shadow: 0 0 8px var(--sf-bid)"
                  />
                  <span>Borrowers pay</span>
                </span>
              </div>
            </div>

            <!-- Interactive Curve + Gliding Tenor Table -->
            <div class="grid grid-cols-1 items-center gap-5 xl:grid-cols-[minmax(0,1.25fr)_minmax(240px,1fr)]">
              <div class="min-w-0">
                <zc-interactive-chart
                  :height="204"
                  :zoom="false"
                  label="Best bid and ask by maturity"
                  :x-domain="[0, 365]"
                  :x-ticks="[0, 90, 180, 270, 365]"
                  :x-format="(v) => formatAxisDays(v, unit)"
                  :y-domain="rateChartYDomain"
                  :y-format="(v) => `${formatNumber(v, 0, 0)}%`"
                  :layers="rateChartLayers"
                  :margin-left="40"
                  :hover-fn="rateChartHover"
                  @point-click="handleDotClick"
                />
              </div>

              <!-- Clickable Maturity Rate Table with Smoothly Gliding Highlight -->
              <div
                class="rate-table-well relative rounded-2xl border border-white/[0.11] bg-white/[0.035] p-2 backdrop-blur-sm"
              >
                <div class="rate-table relative grid" role="grid" aria-label="APR by maturity table">
                  <div
                    class="rate-table-indicator"
                    aria-hidden="true"
                    :style="{ transform: `translateY(${activeTenorIndex * 34}px)` }"
                  />
                  <div class="rate-table-head sf-mono">
                    <span>Maturity</span>
                    <span>Lenders earn</span>
                    <span>Borrowers pay</span>
                  </div>
                  <button
                    v-for="row in rateRows"
                    :key="row.d"
                    type="button"
                    class="rate-table-row sf-mono"
                    :class="{ 'is-on': row.d === tenor }"
                    :aria-pressed="row.d === tenor"
                    :title="`${formatNumber(row.blocks, 0, 0)} blocks${row.askNote ? ` · ${row.askNote}` : ''} · click to use`"
                    @click="tenor = row.d"
                  >
                    <span class="rate-col-term">{{ formatDur(row.blocks, unit) }}</span>
                    <span class="font-semibold text-[color:var(--sf-ask)]">
                      {{ connected ? formatApr(row.ask?.y) : "—" }}
                    </span>
                    <span class="font-semibold text-[color:var(--sf-bid)]">
                      {{ connected ? formatApr(row.bid) : "—" }}
                    </span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </section>

        <!-- 4. CURATED EXPLORE FEED ("Asks to explore" / "Lenders posting terms") -->
        <section
          :aria-label="exploreHeading"
          class="sf-bento explore-panel sf-rise sf-rise-d3 rounded-[24px] rounded-bl-[8px] p-5 sm:p-6"
          @mousemove="onCardPointerMove"
        >
          <div class="flex flex-wrap items-end justify-between gap-3">
            <div>
              <span class="sf-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-[color:var(--sf-muted)]">
                {{ market }} market
              </span>
              <h2 class="sf-serif mt-1 text-[24px] font-medium leading-tight tracking-[-0.03em] text-[color:var(--sf-ink)]">
                {{ exploreHeading }}
              </h2>
            </div>

            <span
              v-if="connected"
              class="sf-mono rounded-full border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] px-2.5 py-0.5 text-[10.5px] font-semibold text-[color:var(--sf-muted)]"
            >
              <template v-if="side === 'lend'">
                {{ exploreAsks.length }} highlighted · {{ totalAsksCount }} total
              </template>
              <template v-else>
                {{ exploreBids.length }} highlighted · {{ totalOffersCount }} total
              </template>
            </span>
          </div>

          <p class="mt-2 max-w-[60ch] text-[12.5px] leading-relaxed text-[color:var(--sf-muted)]">
            {{ exploreCaption }}
          </p>

          <!-- Loading Skeletons -->
          <div v-if="marketLoading && connected" class="mt-4 space-y-2.5">
            <div
              v-for="n in 3"
              :key="n"
              class="h-16 animate-pulse rounded-xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)]"
            />
          </div>

          <!-- LEND SIDE: Top 4 Asks to Explore -->
          <div v-else-if="side === 'lend' && exploreAsks.length > 0" class="mt-4 divide-y divide-[color:var(--sf-line)]">
            <router-link
              v-for="(a, idx) in exploreAsks"
              :key="a.id"
              :to="{ name: 'zc-bond', params: { id: a.id } }"
              class="quote-row group"
              :style="{ animationDelay: `${idx * 75}ms` }"
            >
              <zc-order-mark :kind="a.kind" :size="32" :market="market" />

              <div class="min-w-0">
                <div class="flex flex-wrap items-center gap-2">
                  <strong class="text-[13.5px] font-semibold text-[color:var(--sf-ink)]">
                    {{ market }} · {{ dateAtHeight(height + (a.quote?.d ?? 0), height, { month: "long", day: "numeric" }) }}
                  </strong>
                  <span
                    class="sf-mono rounded-md border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] px-1.5 py-[1px] text-[10px] font-semibold text-[color:var(--sf-ink-2)]"
                  >
                    {{ kindLabel(a.kind) }}
                  </span>
                  <span
                    v-if="a.borrowedByMe && a.kind !== 'order'"
                    class="sf-mono rounded-md bg-[color:var(--sf-bid-soft)] px-1.5 py-[1px] text-[10px] font-semibold text-[color:var(--sf-bid)]"
                  >
                    Your loan
                  </span>
                </div>
                <div class="sf-mono mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[color:var(--sf-muted)]">
                  <span>{{ formatDur(a.quote?.d, unit) }}</span>
                  <span class="opacity-45">·</span>
                  <span
                    :class="
                      a.cov != null && a.cov >= 150
                        ? 'text-[color:var(--sf-bid)]'
                        : a.cov != null
                          ? 'text-[color:var(--sf-ask)]'
                          : ''
                    "
                  >
                    {{ a.cov != null ? `${Math.round(a.cov)}% cover` : "Maturity rule" }}
                  </span>
                  <span class="opacity-45">·</span>
                  <span class="text-[color:var(--sf-ink-2)]">{{ formatMarketAmount(a.quote?.cost, market) }}</span>
                </div>
              </div>

              <div class="shrink-0 text-right">
                <strong class="quote-apr sf-serif block text-[22px] font-medium leading-none text-[color:var(--sf-ask)]">
                  {{ formatApr(a.quote?.yieldBps) }}
                </strong>
                <small class="sf-mono mt-1 block text-[10px] uppercase tracking-[0.07em] text-[color:var(--sf-dim)]">
                  Asking APR
                </small>
              </div>

              <chevron-right-icon
                class="h-4 w-4 shrink-0 text-[color:var(--sf-dim)] transition-all duration-200 group-hover:translate-x-1 group-hover:text-[color:var(--sf-cobalt)]"
              />
            </router-link>
          </div>

          <!-- BORROW / SELL SIDE: Top 4 Lend Offers -->
          <div v-else-if="side !== 'lend' && exploreBids.length > 0" class="mt-4 divide-y divide-[color:var(--sf-line)]">
            <router-link
              v-for="(o, idx) in exploreBids"
              :key="o.id"
              :to="{ name: 'zc-offer', params: { id: o.id } }"
              class="quote-row group"
              :style="{ animationDelay: `${idx * 75}ms` }"
            >
              <zc-order-mark kind="offer" :size="32" :market="market" />

              <div class="min-w-0">
                <div class="flex flex-wrap items-center gap-2">
                  <strong class="sf-mono text-[13.5px] font-semibold text-[color:var(--sf-ink)]">
                    {{ formatMarketAmount(o.capital, market) }}
                  </strong>
                  <span
                    v-if="o.delivery !== 'unit'"
                    class="sf-mono rounded-md border border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt-soft)] px-1.5 py-[1px] text-[10px] font-semibold text-[color:var(--sf-cobalt)]"
                  >
                    into {{ o.delivery }} shares
                  </span>
                </div>
                <div class="sf-mono mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[color:var(--sf-muted)]">
                  <span class="text-[color:var(--sf-bid)]">≥ {{ o.floor }}% floor</span>
                  <span class="opacity-45">·</span>
                  <span>{{ formatDur(o.minBlocks, unit) }} – {{ formatDur(o.maxBlocks, unit) }}</span>
                </div>
              </div>

              <div class="shrink-0 text-right">
                <strong class="quote-apr sf-serif block text-[22px] font-medium leading-none text-[color:var(--sf-bid)]">
                  {{ formatApr(offerYieldAt(o, offerEvalBlocks(o))) }}
                </strong>
                <small class="sf-mono mt-1 block text-[10px] text-[color:var(--sf-dim)]">
                  Requires at {{ formatDur(offerEvalBlocks(o), unit) }}
                </small>
              </div>

              <chevron-right-icon
                class="h-4 w-4 shrink-0 text-[color:var(--sf-dim)] transition-all duration-200 group-hover:translate-x-1 group-hover:text-[color:var(--sf-cobalt)]"
              />
            </router-link>
          </div>

          <!-- Empty State within current settings -->
          <div
            v-else
            class="mt-4 flex flex-col items-start gap-2 rounded-2xl border border-dashed border-[color:var(--sf-line-strong)] bg-[color:var(--sf-well-inset)] px-5 py-5"
          >
            <div class="flex items-center gap-2 text-[color:var(--sf-ink)]">
              <search-icon class="h-4 w-4 text-[color:var(--sf-cobalt)]" />
              <strong class="text-[13px] font-semibold">
                {{
                  !connected
                    ? "Syncing with the Ergo blockchain…"
                    : side === "lend"
                      ? "No asks within these settings."
                      : "No single offer within these settings."
                }}
              </strong>
            </div>
            <p class="text-[12px] text-[color:var(--sf-muted)]">
              {{
                !connected
                  ? "Live asks and lend offers will populate once the chain feed connects."
                  : "You can still post your own terms on the right, or view all offers to widen your maturity and cover filters."
              }}
            </p>
          </div>

          <!-- Bottom Explore Footer: Prominent "View all offers" + Secondary Yield Curve Link -->
          <div
            class="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-[color:var(--sf-line)] pt-4"
          >
            <button
              type="button"
              class="sf-btn-cobalt inline-flex h-10 items-center gap-2 rounded-full px-5 text-[13px]"
              @click="emit('view-all', side === 'lend' ? 'borrows' : 'offers')"
            >
              <grid-icon class="h-3.5 w-3.5" />
              <span>View all offers</span>
              <span
                v-if="connected && totalListingsCount > 0"
                class="sf-mono rounded-full bg-white/20 px-2 py-[1px] text-[10.5px] font-bold text-white"
              >
                {{ totalListingsCount }}
              </span>
              <arrow-right-icon class="h-3.5 w-3.5" />
            </button>

            <router-link
              :to="{ name: 'zc-market', query: { market } }"
              class="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-[color:var(--sf-cobalt)] transition-colors hover:underline"
            >
              <span>Explore Yield Curve</span>
              <arrow-up-right-icon class="h-3.5 w-3.5" />
            </router-link>
          </div>
        </section>

        <!-- 5. PROTOCOL RISK FOOTNOTE -->
        <div
          class="flex items-start gap-2.5 rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-card-glass)] px-4 py-3 text-[11.5px] leading-relaxed text-[color:var(--sf-muted)]"
        >
          <shield-icon class="mt-0.5 h-4 w-4 shrink-0 text-[color:var(--sf-cobalt)]" />
          <p>
            Each loan has its own collateral and recovery path. Repayment, funding, and a resale
            buyer are not guaranteed. Review the full contract terms before committing funds.
          </p>
        </div>
      </div>

      <!-- RIGHT COLUMN: Sticky Elevated Simple Entry Dock -->
      <div class="simple-sticky-dock lg:z-20 lg:self-start">
        <market-simple-sidebar
          v-model:side="side"
          v-model:tenor="tenor"
          v-model:cover="cover"
          variant="simple"
          :market="market"
          :height="height"
          :oracle-price="oraclePrice"
          :oracle-refreshing="oracleRefreshing"
          :connected="connected"
          :revision="revision"
          :refresh-seq="refreshSeq"
          :unit="unit"
          :prefill="prefill"
          @sell-maturity-change="sellRemBlocks = $event"
          @preview="emit('preview', $event)"
        />
      </div>
    </div>
  </div>
</template>

<style scoped>
/* ============================================================
   Utility Ribbon & "View all offers" Action
   ============================================================ */
.simple-ribbon {
  box-shadow: var(--sf-rim-top), 0 6px 20px -14px rgba(10, 16, 32, 0.2);
}

.view-all-btn {
  background: var(--sf-card);
  color: var(--sf-ink);
  border: 1px solid var(--sf-line-cobalt);
  box-shadow:
    var(--sf-rim-top),
    0 6px 18px -10px var(--sf-cobalt-glow);
  transition:
    transform 0.2s var(--sf-ease),
    border-color 0.2s var(--sf-ease),
    background-color 0.2s var(--sf-ease),
    box-shadow 0.24s var(--sf-ease);
}

.view-all-btn:hover {
  background: var(--sf-cobalt-soft);
  color: var(--sf-cobalt);
  transform: translateY(-1px);
  box-shadow:
    var(--sf-rim-top),
    0 12px 24px -10px var(--sf-cobalt-glow);
}

.view-all-btn:active {
  transform: scale(0.975);
}

/* ============================================================
   1. Editorial Hero Stage (Tone-Reactive Lighting & Contours)
   ============================================================ */
.simple-intro {
  background: var(--sf-card-glass);
  border: 1px solid var(--sf-line-strong);
  box-shadow: var(--sf-rim-top), var(--sf-shadow-card);
  backdrop-filter: blur(14px);
  transition: border-color 0.32s var(--sf-ease);
}

.simple-intro[data-tone="bid"] {
  border-color: rgba(var(--sf-bid-rgb), 0.24);
}

.simple-intro[data-tone="ask"] {
  border-color: rgba(var(--sf-ask-rgb), 0.26);
}

.simple-intro[data-tone="cobalt"] {
  border-color: rgba(var(--sf-cobalt-rgb), 0.28);
}

.intro-beam-top {
  position: absolute;
  top: 0;
  left: 6%;
  right: 6%;
  height: 2px;
  border-radius: 0 0 999px 999px;
  pointer-events: none;
  z-index: 4;
  background: linear-gradient(
    90deg,
    transparent,
    rgba(var(--sf-bid-rgb), 0.85) 35%,
    rgba(var(--sf-cobalt-rgb), 0.72) 70%,
    transparent
  );
  transition: background 0.35s var(--sf-ease);
}

.simple-intro[data-tone="ask"] .intro-beam-top {
  background: linear-gradient(
    90deg,
    transparent,
    rgba(var(--sf-ask-rgb), 0.88) 35%,
    rgba(var(--sf-cobalt-rgb), 0.7) 70%,
    transparent
  );
}

.simple-intro[data-tone="cobalt"] .intro-beam-top {
  background: linear-gradient(
    90deg,
    transparent,
    rgba(var(--sf-cobalt-rgb), 0.9) 35%,
    rgba(var(--sf-bid-rgb), 0.7) 70%,
    transparent
  );
}

.intro-orb-primary {
  position: absolute;
  top: -110px;
  left: -70px;
  width: 340px;
  height: 250px;
  border-radius: 9999px;
  pointer-events: none;
  z-index: 0;
  filter: blur(28px);
  background: radial-gradient(closest-side, rgba(var(--sf-bid-rgb), 0.19), transparent 72%);
  transition: background 0.38s var(--sf-ease);
}

.simple-intro[data-tone="ask"] .intro-orb-primary {
  background: radial-gradient(closest-side, rgba(var(--sf-ask-rgb), 0.2), transparent 72%);
}

.simple-intro[data-tone="cobalt"] .intro-orb-primary {
  background: radial-gradient(closest-side, rgba(var(--sf-cobalt-rgb), 0.2), transparent 72%);
}

.intro-orb-secondary {
  position: absolute;
  bottom: -115px;
  right: -60px;
  width: 320px;
  height: 240px;
  border-radius: 9999px;
  pointer-events: none;
  z-index: 0;
  filter: blur(30px);
  background: radial-gradient(closest-side, rgba(var(--sf-cobalt-rgb), 0.16), transparent 74%);
}

.intro-arcs {
  color: var(--sf-contour-color);
  opacity: var(--sf-contour-arc-opacity);
}

.intro-eyebrow {
  background: var(--sf-bid-soft);
  border-color: var(--sf-line-bid);
  color: var(--sf-bid);
}

.intro-eyebrow .intro-eyebrow-dot {
  background: var(--sf-bid);
  box-shadow: 0 0 8px var(--sf-bid-glow);
}

.intro-eyebrow[data-tone="ask"] {
  background: var(--sf-ask-soft);
  border-color: var(--sf-line-ask);
  color: var(--sf-ask);
}

.intro-eyebrow[data-tone="ask"] .intro-eyebrow-dot {
  background: var(--sf-ask);
  box-shadow: 0 0 8px var(--sf-ask-glow);
}

.intro-eyebrow[data-tone="cobalt"] {
  background: var(--sf-cobalt-soft);
  border-color: var(--sf-line-cobalt);
  color: var(--sf-cobalt);
}

.intro-eyebrow[data-tone="cobalt"] .intro-eyebrow-dot {
  background: var(--sf-cobalt);
  box-shadow: 0 0 8px var(--sf-cobalt-glow);
}

.simple-headline {
  font-size: clamp(2.35rem, 4.1vw, 3.55rem);
  font-weight: 500;
  line-height: 1.03;
  letter-spacing: -0.042em;
}

.simple-shimmer {
  font-style: italic;
  font-weight: 400;
  background: linear-gradient(112deg, var(--sf-bid) 0%, var(--sf-cobalt) 55%, #38bdf8 100%);
  background-size: 180% auto;
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
  padding-bottom: 0.05em;
}

.simple-shimmer[data-tone="ask"] {
  background: linear-gradient(112deg, var(--sf-ask) 0%, #f59e0b 48%, var(--sf-cobalt) 100%);
  -webkit-background-clip: text;
  background-clip: text;
}

.simple-shimmer[data-tone="cobalt"] {
  background: linear-gradient(112deg, var(--sf-cobalt) 0%, #3b82f6 50%, var(--sf-bid) 100%);
  -webkit-background-clip: text;
  background-clip: text;
}

/* ============================================================
   2. Snapshot Bento Cards (Varied Rim Beams + Radial Glows)
   ============================================================ */
.snap-card {
  background: var(--sf-card);
  border-color: var(--sf-line-strong);
}

.snap-card:hover {
  transform: translateY(-2px);
}

.snap-card[data-tone="bid"]:hover {
  border-color: var(--sf-line-bid);
}

.snap-card[data-tone="ask"]:hover {
  border-color: var(--sf-line-ask);
}

.snap-card[data-tone="cobalt"]:hover {
  border-color: var(--sf-line-cobalt);
}

.snap-beam {
  position: absolute;
  top: 0;
  left: 14%;
  right: 14%;
  height: 2px;
  border-radius: 0 0 999px 999px;
  pointer-events: none;
  z-index: 3;
  opacity: 0.8;
  transition:
    opacity 0.24s var(--sf-ease),
    left 0.28s var(--sf-ease),
    right 0.28s var(--sf-ease);
  background: linear-gradient(90deg, transparent, rgba(var(--sf-cobalt-rgb), 0.85), transparent);
}

.snap-card[data-tone="bid"] .snap-beam {
  background: linear-gradient(90deg, transparent, rgba(var(--sf-bid-rgb), 0.88), transparent);
}

.snap-card[data-tone="ask"] .snap-beam {
  background: linear-gradient(90deg, transparent, rgba(var(--sf-ask-rgb), 0.88), transparent);
}

.snap-card:hover .snap-beam {
  opacity: 1;
  left: 6%;
  right: 6%;
}

.snap-glow {
  position: absolute;
  top: -38px;
  right: -34px;
  width: 112px;
  height: 112px;
  border-radius: 9999px;
  pointer-events: none;
  z-index: 0;
  opacity: 0.55;
  filter: blur(20px);
  transition: opacity 0.28s var(--sf-ease);
  background: radial-gradient(closest-side, rgba(var(--sf-cobalt-rgb), 0.24), transparent 74%);
}

.snap-card[data-tone="bid"] .snap-glow {
  background: radial-gradient(closest-side, rgba(var(--sf-bid-rgb), 0.24), transparent 74%);
}

.snap-card[data-tone="ask"] .snap-glow {
  background: radial-gradient(closest-side, rgba(var(--sf-ask-rgb), 0.24), transparent 74%);
}

.snap-card:hover .snap-glow {
  opacity: 0.92;
}

/* ============================================================
   3. Deep Sapphire Contrast Stage ("APR by maturity")
   ============================================================ */
.simple-rates-stage {
  --sf-well-inset: rgba(7, 13, 27, 0.72);
  --sf-well-shadow: inset 0 2px 10px rgba(0, 0, 0, 0.45);
  --sf-grid: rgba(188, 214, 255, 0.08);
  box-shadow: var(--sf-rim-top), var(--sf-shadow-hero);
}

.rates-stage-glow {
  position: absolute;
  inset: 0;
  pointer-events: none;
  background:
    radial-gradient(ellipse 56% 72% at 84% 18%, rgba(92, 152, 255, 0.26), transparent 70%),
    radial-gradient(ellipse 48% 64% at 14% 88%, rgba(56, 238, 169, 0.14), transparent 72%);
}

.rates-stage-beam {
  position: absolute;
  top: 0;
  left: 10%;
  right: 10%;
  height: 2px;
  border-radius: 0 0 999px 999px;
  pointer-events: none;
  z-index: 3;
  background: linear-gradient(
    90deg,
    transparent,
    rgba(255, 181, 94, 0.78) 28%,
    rgba(108, 166, 255, 0.72) 52%,
    rgba(56, 238, 169, 0.78) 76%,
    transparent
  );
}

.rate-table-head {
  display: grid;
  grid-template-columns: 0.9fr 1fr 1fr;
  gap: 8px;
  align-items: center;
  height: 26px;
  padding: 0 8px;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--sf-muted);
  text-align: right;
}

.rate-table-head > :first-child {
  text-align: left;
}

.rate-table-indicator {
  position: absolute;
  top: 26px;
  left: 0;
  right: 0;
  height: 34px;
  border-radius: 8px;
  background:
    linear-gradient(180deg, var(--sf-cobalt), var(--sf-bid)) left / 2.5px 100% no-repeat,
    linear-gradient(90deg, rgba(108, 166, 255, 0.22), rgba(56, 238, 169, 0.06) 85%);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.09);
  pointer-events: none;
  transition: transform 0.42s var(--sf-glide);
}

.rate-table-row {
  position: relative;
  z-index: 1;
  display: grid;
  grid-template-columns: 0.9fr 1fr 1fr;
  gap: 8px;
  align-items: center;
  height: 34px;
  padding: 0 8px;
  border-top: 1px solid rgba(188, 214, 255, 0.09);
  border-radius: 6px;
  font-size: 12px;
  text-align: right;
  cursor: pointer;
  transition: background-color 0.16s var(--sf-ease);
}

.rate-table-row:hover:not(.is-on) {
  background: rgba(188, 214, 255, 0.07);
}

.rate-col-term {
  text-align: left;
  color: var(--sf-ink-2);
  font-weight: 500;
  transition: color 0.18s var(--sf-ease);
}

.rate-table-row.is-on .rate-col-term {
  color: #ffffff;
  font-weight: 700;
}

/* ============================================================
   4. Curated Explore Panel & Hover-Edge Rows
   ============================================================ */
.explore-panel {
  background: var(--sf-card-glass);
  border-color: var(--sf-line-strong);
  backdrop-filter: blur(12px);
}

.quote-row {
  position: relative;
  display: grid;
  grid-template-columns: 32px minmax(0, 1fr) auto 16px;
  gap: 13px;
  align-items: center;
  padding: 14px 8px 14px 10px;
  border-radius: 10px;
  transition: background 0.22s var(--sf-ease);
}

.quote-row::before {
  content: "";
  position: absolute;
  left: 0;
  top: 12px;
  bottom: 12px;
  width: 2.5px;
  border-radius: 999px;
  background: linear-gradient(180deg, var(--sf-cobalt), var(--sf-bid));
  transform: scaleY(0);
  opacity: 0;
  transition:
    transform 0.24s var(--sf-ease),
    opacity 0.22s var(--sf-ease);
}

.quote-row:hover {
  background: linear-gradient(90deg, rgba(var(--sf-cobalt-rgb), 0.08), rgba(var(--sf-bid-rgb), 0.02) 72%);
}

.quote-row:hover::before,
.quote-row:focus-visible::before {
  transform: scaleY(1);
  opacity: 1;
}

.quote-row:hover .quote-apr {
  filter: drop-shadow(0 0 10px rgba(var(--sf-bid-rgb), 0.22));
}

/* ============================================================
   5. Sticky Right Dock
   ============================================================ */
@media (min-width: 1024px) {
  .simple-sticky-dock {
    position: sticky;
    top: calc(var(--sf-header-h, 62px) + 16px);
  }
}

@media (prefers-reduced-motion: reduce) {
  .snap-card:hover,
  .view-all-btn:hover {
    transform: none !important;
  }
}
</style>
