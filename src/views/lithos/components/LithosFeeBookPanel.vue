<script setup lang="ts">
import { CopyIcon, ExternalLinkIcon } from "@zhuowenli/vue-feather-icons";
import { computed, ref, watch } from "vue";
import {
  collateralAgeBlocks,
  computeBidHeat,
  computeFeeBookSummary,
  computePriorityFeeBreakdown,
  LITHOS_BREAKEVEN_NANO,
  LITHOS_CLEARANCE_DEFAULT_BLOCKS,
  LithosCollateralBox,
  LithosFeeBookQueueEntry,
  LithosFeeHistoryReport,
  LithosMarketSnapshot
} from "@/services/lithos";
import { boxUrlFor, shortenString, showToast } from "@/utils";
import { formatNumber } from "@/utils/zcMath";

const props = defineProps<{
  snapshot: LithosMarketSnapshot;
  walletKeyHashes: ReadonlySet<string>;
  feeHistory: LithosFeeHistoryReport | null;
  feeHistoryLoading: boolean;
}>();

const emit = defineEmits<{
  (e: "use-bid", ergString: string): void;
}>();

const PAGE_SIZES = [20, 50, 100] as const;
const pageSize = ref<number>(50);
const livePage = ref<number>(0);
const queuePage = ref<number>(0);

const SVG_W = 520;
const SVG_H = 228;
const PAD = { t: 18, r: 12, b: 28, l: 56 };
const INNER_W = SVG_W - PAD.l - PAD.r;
const INNER_H = SVG_H - PAD.t - PAD.b;

interface BarItem {
  readonly id: string;
  readonly txId: string;
  readonly side: "live" | "queue";
  readonly bid: bigint;
  readonly valueNano: bigint;
  readonly litAmount: bigint;
  readonly label: string;
  readonly caption: string;
  readonly lenderAddress: string;
  readonly mine: boolean;
  readonly ageBlocks: number | null;
  readonly ahead: number | null;
  readonly pending: boolean;
}

const book = computed(() =>
  computeFeeBookSummary({
    confirmedCollateral: props.snapshot.confirmedCollateral,
    confirmedQueue: props.snapshot.confirmedQueue,
    pendingQueue: props.snapshot.pendingQueue,
    mempoolSpentQueueBoxIds: props.snapshot.mempoolSpentQueueBoxIds,
    headPosition: props.snapshot.tipEmission.head,
    avgSettledPriorityNano: props.feeHistory?.avgSettledPriorityNano ?? null
  })
);

const liveTotalPages = computed(() =>
  Math.max(1, Math.ceil(book.value.liveByBid.length / pageSize.value))
);
const queueTotalPages = computed(() =>
  Math.max(1, Math.ceil(book.value.queueFifo.length / pageSize.value))
);

/** Track every page containing at least one of the connected wallet's own boxes. */
const myLiveStats = computed(() => {
  const pages = new Set<number>();
  let count = 0;
  book.value.liveByBid.forEach((c, idx) => {
    if (props.walletKeyHashes.has(c.lenderKeyHash)) {
      count += 1;
      pages.add(Math.floor(idx / pageSize.value));
    }
  });
  return { count, pages: Array.from(pages).sort((a, b) => a - b) };
});

const myQueueStats = computed(() => {
  const pages = new Set<number>();
  let count = 0;
  book.value.queueFifo.forEach((q, idx) => {
    if (props.walletKeyHashes.has(q.box.lenderKeyHash)) {
      count += 1;
      pages.add(Math.floor(idx / pageSize.value));
    }
  });
  return { count, pages: Array.from(pages).sort((a, b) => a - b) };
});

watch([pageSize, () => book.value.liveByBid.length], () => {
  if (livePage.value >= liveTotalPages.value) {
    livePage.value = Math.max(0, liveTotalPages.value - 1);
  }
});

watch([pageSize, () => book.value.queueFifo.length], () => {
  if (queuePage.value >= queueTotalPages.value) {
    queuePage.value = Math.max(0, queueTotalPages.value - 1);
  }
});

function toLiveBar(c: LithosCollateralBox, rankIdx: number): BarItem {
  const age = collateralAgeBlocks(c, props.snapshot.height);
  return {
    id: c.box.boxId,
    txId: c.box.transactionId,
    side: "live",
    bid: c.priorityFee,
    valueNano: c.box.value,
    litAmount: c.totalLitAmount,
    label: `Live #${rankIdx + 1}`,
    caption: `${fmtErg(c.box.value, 3)} ERG · ${age.toLocaleString("en-US")} blk`,
    lenderAddress: c.lenderAddress,
    mine: props.walletKeyHashes.has(c.lenderKeyHash),
    ageBlocks: age,
    ahead: null,
    pending: false
  };
}

function toQueueBar(q: LithosFeeBookQueueEntry): BarItem {
  return {
    id: q.box.box.boxId,
    txId: q.box.box.transactionId,
    side: "queue",
    bid: q.box.priorityFee,
    valueNano: q.box.box.value,
    litAmount: q.box.permitLit,
    label: `Pos #${q.box.position.toString()}`,
    caption: q.pending
      ? `Mempool join · ${q.ahead} ahead`
      : q.ahead === 0
        ? "Queue head (next active)"
        : `${q.ahead.toLocaleString("en-US")} ahead`,
    lenderAddress: q.box.lenderAddress,
    mine: props.walletKeyHashes.has(q.box.lenderKeyHash),
    ageBlocks: null,
    ahead: q.ahead,
    pending: q.pending
  };
}

const liveSlice = computed<BarItem[]>(() => {
  const start = livePage.value * pageSize.value;
  return book.value.liveByBid
    .slice(start, start + pageSize.value)
    .map((c, i) => toLiveBar(c, start + i));
});

const queueSlice = computed<BarItem[]>(() => {
  const start = queuePage.value * pageSize.value;
  return book.value.queueFifo.slice(start, start + pageSize.value).map(toQueueBar);
});

/** Both visible bar charts share one Y-scale so bar heights compare directly. */
const sharedMaxBid = computed<bigint>(() => {
  let max = 0n;
  for (const b of liveSlice.value) if (b.bid > max) max = b.bid;
  for (const b of queueSlice.value) if (b.bid > max) max = b.bid;
  return max;
});

const yMaxNano = computed<number>(() => {
  const maxNum = Number(sharedMaxBid.value);
  if (maxNum <= 0) return 10_000_000;
  return Math.max(maxNum * 1.12, 1_000_000);
});

const showBreakEvenLine = computed(() => Number(sharedMaxBid.value) >= Number(LITHOS_BREAKEVEN_NANO) * 0.72);
const effectiveYMax = computed(() =>
  showBreakEvenLine.value
    ? Math.max(yMaxNano.value, Number(LITHOS_BREAKEVEN_NANO) * 1.1)
    : yMaxNano.value
);

const yTicks = computed(() => {
  const top = effectiveYMax.value;
  return [0, 0.25, 0.5, 0.75, 1].map((frac) => {
    const val = top * frac;
    const y = PAD.t + INNER_H - frac * INNER_H;
    return { val, y, label: fmtErgNum(val / 1e9) };
  });
});

const breakEvenY = computed(() => {
  const ratio = Number(LITHOS_BREAKEVEN_NANO) / effectiveYMax.value;
  return PAD.t + INNER_H - ratio * INNER_H;
});

function barGeometry(items: readonly BarItem[]) {
  const n = items.length;
  if (n === 0) return [];
  const step = INNER_W / n;
  const barW = Math.max(2, step * 0.76);
  const offset = (step - barW) / 2;
  const scaleCeil = book.value.bookMaxBid > 0n ? book.value.bookMaxBid : LITHOS_BREAKEVEN_NANO;

  return items.map((item, idx) => {
    const x = PAD.l + idx * step + offset;
    const ratio = Math.min(1, Number(item.bid) / effectiveYMax.value);
    const h = item.bid > 0n ? Math.max(2.5, ratio * INNER_H) : 1.5;
    const y = PAD.t + INNER_H - h;
    const heat = computeBidHeat(item.bid, scaleCeil);
    return {
      item,
      idx,
      x,
      y,
      w: barW,
      h,
      cx: x + barW / 2,
      heat
    };
  });
}

const liveBars = computed(() => barGeometry(liveSlice.value));
const queueBars = computed(() => barGeometry(queueSlice.value));

const hoverLive = ref<{ bar: ReturnType<typeof barGeometry>[number] } | null>(null);
const hoverQueue = ref<{ bar: ReturnType<typeof barGeometry>[number] } | null>(null);
const selectedBar = ref<BarItem | null>(null);

const selectedBreakdown = computed(() =>
  selectedBar.value ? computePriorityFeeBreakdown(selectedBar.value.bid) : null
);

function fmtErg(nano: bigint, maxDec = 4): string {
  return formatNumber(Number(nano) / 1e9, maxDec, 3);
}

function fmtErgSigned(nano: bigint): string {
  const sign = nano > 0n ? "+" : nano < 0n ? "−" : "";
  const abs = nano < 0n ? -nano : nano;
  return `${sign}${fmtErg(abs, 4)}`;
}

function fmtErgNum(erg: number): string {
  if (erg <= 0) return "0";
  if (erg >= 0.1) return erg.toFixed(3);
  if (erg >= 0.01) return erg.toFixed(4);
  return erg.toFixed(4);
}

function fmtLit(raw: bigint): string {
  return formatNumber(Number(raw) / 1e9, 2, 0);
}

function copyVal(text: string, label: string) {
  void navigator.clipboard?.writeText(text);
  showToast(`${label} copied.`, "alert-info");
}

function suggestOutbid(bidNano: bigint) {
  const target = bidNano + 1_000_000n;
  emit("use-bid", (Number(target) / 1e9).toFixed(4).replace(/0+$/, "").replace(/\.$/, ""));
  showToast(`Priority fee set to ${fmtErg(target, 4)} ERG in Join dock.`, "alert-info");
}

function tooltipLeftPct(cx: number): string {
  const pct = (cx / SVG_W) * 100;
  return `${Math.min(72, Math.max(6, pct))}%`;
}
</script>

<template>
  <div class="space-y-4">
    <!-- Top 6 Fee-Book KPI Strip -->
    <div class="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
      <div class="rounded-xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] px-3 py-2.5">
        <div class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.09em] text-[color:var(--sf-muted)]">
          Best Live Bid
        </div>
        <div class="sf-mono mt-1 text-[17px] font-bold text-[color:var(--sf-ink)]">
          {{ fmtErg(book.bestLiveBid, 4) }}
          <span class="text-[11px] font-normal text-[color:var(--sf-muted)]">ERG</span>
        </div>
        <div class="sf-mono mt-0.5 text-[10.5px] text-[color:var(--sf-muted)]">
          {{
            book.biddingLiveCount > 0
              ? `${book.biddingLiveCount} of ${book.liveByBid.length} live bidding`
              : "All live boxes at floor"
          }}
        </div>
      </div>

      <div class="rounded-xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] px-3 py-2.5">
        <div class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.09em] text-[color:var(--sf-muted)]">
          Best Queued Bid
        </div>
        <div class="sf-mono mt-1 text-[17px] font-bold text-[color:var(--sf-ink)]">
          {{ fmtErg(book.bestQueuedBid, 4) }}
          <span class="text-[11px] font-normal text-[color:var(--sf-muted)]">ERG</span>
        </div>
        <div class="sf-mono mt-0.5 text-[10.5px] text-[color:var(--sf-muted)]">
          {{
            book.bestQueuedCount > 0
              ? `${book.bestQueuedCount} box${book.bestQueuedCount === 1 ? "" : "es"} at top bid`
              : "No priority bids queued"
          }}
        </div>
      </div>

      <div class="rounded-xl border border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt-soft)]/35 px-3 py-2.5">
        <div class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.09em] text-[color:var(--sf-cobalt)]">
          Bid To Be First
        </div>
        <div class="sf-mono mt-1 text-[17px] font-bold text-[color:var(--sf-cobalt)]">
          {{ fmtErg(book.bidToBeFirst, 4) }}
          <span class="text-[11px] font-normal opacity-80">ERG</span>
        </div>
        <div class="sf-mono mt-0.5 text-[10.5px] text-[color:var(--sf-muted)]">
          Best queued + 0.001 step
        </div>
      </div>

      <div class="rounded-xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] px-3 py-2.5">
        <div class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.09em] text-[color:var(--sf-muted)]">
          Median Live Bid
        </div>
        <div class="sf-mono mt-1 text-[17px] font-bold text-[color:var(--sf-ink)]">
          {{ fmtErg(book.medianLiveBid, 4) }}
          <span class="text-[11px] font-normal text-[color:var(--sf-muted)]">ERG</span>
        </div>
        <div class="sf-mono mt-0.5 text-[10.5px] text-[color:var(--sf-muted)]">
          p90: {{ fmtErg(book.p90LiveBid, 4) }} ERG
        </div>
      </div>

      <div class="rounded-xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] px-3 py-2.5">
        <div class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.09em] text-[color:var(--sf-muted)]">
          Settled / Block
        </div>
        <div class="sf-mono mt-1 text-[17px] font-bold text-[color:var(--sf-ink)]">
          <template v-if="feeHistory?.avgSettledPriorityNano != null">
            {{ fmtErg(feeHistory.avgSettledPriorityNano, 4) }}
            <span class="text-[11px] font-normal text-[color:var(--sf-muted)]">ERG</span>
          </template>
          <template v-else-if="feeHistoryLoading">…</template>
          <template v-else>—</template>
        </div>
        <div class="sf-mono mt-0.5 text-[10.5px] text-[color:var(--sf-muted)]">
          <template v-if="feeHistory">
            {{ feeHistory.totalLithosBlocks }} blk ({{ feeHistory.windowDays }}d avg)
          </template>
          <template v-else>Loading settlement avg…</template>
        </div>
      </div>

      <div class="rounded-xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] px-3 py-2.5">
        <div class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.09em] text-[color:var(--sf-muted)]">
          Basis (Live − Settled)
        </div>
        <div
          class="sf-mono mt-1 text-[17px] font-bold"
          :class="
            book.basisNano == null
              ? 'text-[color:var(--sf-ink)]'
              : book.basisNano > 0n
                ? 'text-[color:var(--sf-ask)]'
                : 'text-[color:var(--sf-bid)]'
          "
        >
          <template v-if="book.basisNano != null">
            {{ fmtErgSigned(book.basisNano) }}
            <span class="text-[11px] font-normal opacity-80">ERG</span>
          </template>
          <template v-else>—</template>
        </div>
        <div class="sf-mono mt-0.5 text-[10.5px] text-[color:var(--sf-muted)]">
          Spread over recent clears
        </div>
      </div>
    </div>

    <!-- Side-by-Side Order Book Bar Graphs -->
    <div class="space-y-2.5">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 class="sf-display text-[15px] font-bold text-[color:var(--sf-ink)]">
            Live &amp; Queued Priority Bid Book
          </h3>
          <div class="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-[color:var(--sf-muted)]">
            <span>Shared Y-axis across both visible pages. Hover or click any bar to inspect.</span>
            <span
              v-if="myLiveStats.count + myQueueStats.count > 0"
              class="sf-mono inline-flex items-center gap-1 rounded-md border border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt-soft)] px-1.5 py-0.5 text-[10px] font-semibold text-[color:var(--sf-cobalt)]"
            >
              <span>▼ Your boxes:</span>
              <span>{{ myLiveStats.count }} live · {{ myQueueStats.count }} queued</span>
            </span>
          </div>
        </div>
        <div class="flex items-center gap-1.5">
          <span class="sf-mono text-[10px] uppercase tracking-[0.07em] text-[color:var(--sf-muted)]">
            Bars / side
          </span>
          <div class="sf-seg inline-flex">
            <button
              v-for="sz in PAGE_SIZES"
              :key="sz"
              type="button"
              class="sf-seg-btn px-2 py-0.5 text-[10.5px]"
              :class="pageSize === sz ? 'is-active tone-cobalt' : ''"
              @click="pageSize = sz"
            >
              {{ sz }}
            </button>
          </div>
        </div>
      </div>

      <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
        <!-- LEFT SIDE: LIVE ACTIVE SET (SORTED BY HIGHEST BID FIRST) -->
        <div class="rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] p-3">
          <div class="mb-1.5 flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <span class="sf-mono text-[11px] font-bold uppercase tracking-[0.08em] text-[color:var(--sf-cobalt)]">
                Live · Best Bid First
              </span>
              <span
                v-if="myLiveStats.count > 0"
                class="sf-mono rounded bg-[color:var(--sf-cobalt-soft)] px-1.5 py-0.5 text-[9.5px] font-bold text-[color:var(--sf-cobalt)]"
              >
                ▼ {{ myLiveStats.count }} yours
              </span>
            </div>
            <div class="sf-mono flex items-center gap-1.5 text-[10.5px] text-[color:var(--sf-muted)]">
              <template v-if="myLiveStats.pages.length > 0 && liveTotalPages > 1">
                <button
                  v-for="p in myLiveStats.pages"
                  :key="`live-mine-${p}`"
                  type="button"
                  class="rounded border px-1.5 py-0.5 text-[9.5px] font-semibold transition-colors"
                  :class="
                    livePage === p
                      ? 'border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt)] text-white'
                      : 'border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt-soft)] text-[color:var(--sf-cobalt)] hover:brightness-110'
                  "
                  :title="`Jump to page ${p + 1} containing your live box`"
                  @click="livePage = p"
                >
                  p.{{ p + 1 }}
                </button>
              </template>
              <span>{{ book.liveByBid.length }} active</span>
            </div>
          </div>

          <div
            v-if="liveBars.length === 0"
            class="py-12 text-center text-[12px] text-[color:var(--sf-muted)]"
          >
            No live collateral boxes found.
          </div>
          <div v-else class="relative">
            <!-- Hover Tooltip -->
            <div
              v-if="hoverLive"
              class="pointer-events-none absolute top-1 z-20 rounded-lg border border-[color:var(--sf-line-strong)] bg-[color:var(--sf-card-elevated)] px-2.5 py-1.5 text-[10.5px] shadow-lg"
              :style="{ left: tooltipLeftPct(hoverLive.bar.cx) }"
            >
              <div class="sf-mono flex items-center gap-1.5 font-bold text-[color:var(--sf-ink)]">
                <span>{{ fmtErg(hoverLive.bar.item.bid, 4) }} ERG</span>
                <span
                  v-if="hoverLive.bar.item.mine"
                  class="rounded bg-[color:var(--sf-cobalt-soft)] px-1 text-[9px] text-[color:var(--sf-cobalt)]"
                >
                  YOU
                </span>
              </div>
              <div class="sf-mono text-[color:var(--sf-muted)]">{{ hoverLive.bar.item.caption }}</div>
              <div class="sf-mono text-[9.5px] opacity-70">
                {{ shortenString(hoverLive.bar.item.id, 14) }}
              </div>
            </div>

            <svg
              :viewBox="`0 0 ${SVG_W} ${SVG_H}`"
              class="block h-auto w-full select-none"
              @mouseleave="hoverLive = null"
            >
              <!-- Horizontal gridlines + Y labels -->
              <g v-for="t in yTicks" :key="t.y">
                <line
                  :x1="PAD.l"
                  :x2="SVG_W - PAD.r"
                  :y1="t.y"
                  :y2="t.y"
                  stroke="var(--sf-line)"
                  stroke-dasharray="2 3"
                />
                <text
                  :x="PAD.l - 6"
                  :y="t.y + 3"
                  text-anchor="end"
                  fill="var(--sf-muted)"
                  font-size="9.5"
                  class="sf-mono"
                >
                  {{ t.label }}
                </text>
              </g>

              <!-- Break-even line (0.085 ERG) -->
              <g v-if="showBreakEvenLine">
                <line
                  :x1="PAD.l"
                  :x2="SVG_W - PAD.r"
                  :y1="breakEvenY"
                  :y2="breakEvenY"
                  stroke="var(--sf-warn)"
                  stroke-width="1.2"
                  stroke-dasharray="5 4"
                />
                <text
                  :x="SVG_W - PAD.r - 2"
                  :y="Math.max(PAD.t + 10, breakEvenY - 4)"
                  text-anchor="end"
                  fill="var(--sf-warn)"
                  font-size="9"
                  class="sf-mono"
                >
                  0.085 break-even
                </text>
              </g>

              <!-- Bars -->
              <g v-for="b in liveBars" :key="b.item.id">
                <!-- Full-column highlight behind user's own boxes (even at 0 ERG floor) -->
                <rect
                  v-if="b.item.mine"
                  :x="b.x - 1.5"
                  :y="PAD.t"
                  :width="b.w + 3"
                  :height="INNER_H"
                  rx="2"
                  fill="var(--sf-cobalt-soft)"
                />
                <rect
                  :x="b.x"
                  :y="b.item.mine && b.item.bid === 0n ? PAD.t + INNER_H - 5 : b.y"
                  :width="b.w"
                  :height="b.item.mine && b.item.bid === 0n ? 5 : b.h"
                  rx="1.5"
                  class="cursor-pointer transition-opacity duration-100"
                  :fill="
                    b.item.mine
                      ? 'var(--sf-cobalt)'
                      : b.item.bid > 0n
                        ? `rgba(${b.heat.rgb}, ${
                            selectedBar?.id === b.item.id || hoverLive?.bar.item.id === b.item.id
                              ? 0.96
                              : 0.78
                          })`
                        : 'var(--sf-line-strong)'
                  "
                  :stroke="
                    b.item.mine
                      ? 'var(--sf-ink)'
                      : selectedBar?.id === b.item.id
                        ? 'var(--sf-ink)'
                        : 'none'
                  "
                  :stroke-width="b.item.mine ? 1.4 : selectedBar?.id === b.item.id ? 1.6 : 0"
                  @mouseenter="hoverLive = { bar: b }"
                  @click="selectedBar = b.item"
                />
                <!-- Crisp cobalt pointer triangle above user's own boxes -->
                <polygon
                  v-if="b.item.mine"
                  :points="`${b.cx},${Math.max(PAD.t + 5, (b.item.bid === 0n ? PAD.t + INNER_H - 5 : b.y) - 3)} ${b.cx - 4},${Math.max(PAD.t, (b.item.bid === 0n ? PAD.t + INNER_H - 5 : b.y) - 10)} ${b.cx + 4},${Math.max(PAD.t, (b.item.bid === 0n ? PAD.t + INNER_H - 5 : b.y) - 10)}`"
                  fill="var(--sf-cobalt)"
                />
                <!-- Invisible wider hover target for thin/floor bars -->
                <rect
                  :x="b.x"
                  :y="PAD.t"
                  :width="Math.max(b.w, 4)"
                  :height="INNER_H"
                  fill="transparent"
                  class="cursor-pointer"
                  @mouseenter="hoverLive = { bar: b }"
                  @click="selectedBar = b.item"
                />
              </g>

              <!-- X axis labels -->
              <text
                :x="PAD.l"
                :y="SVG_H - 8"
                text-anchor="start"
                fill="var(--sf-muted)"
                font-size="9.5"
                class="sf-mono"
              >
                #{{ livePage * pageSize + 1 }} (highest)
              </text>
              <text
                :x="SVG_W - PAD.r"
                :y="SVG_H - 8"
                text-anchor="end"
                fill="var(--sf-muted)"
                font-size="9.5"
                class="sf-mono"
              >
                #{{ livePage * pageSize + liveBars.length }}
              </text>
            </svg>
          </div>

          <!-- Pager -->
          <div
            v-if="liveTotalPages > 1"
            class="mt-1.5 flex items-center justify-between text-[10.5px] text-[color:var(--sf-muted)]"
          >
            <span class="sf-mono">
              Page {{ livePage + 1 }} / {{ liveTotalPages }}
            </span>
            <div class="flex items-center gap-1">
              <button
                type="button"
                class="sf-btn-outline rounded-md px-2 py-0.5 text-[10px]"
                :disabled="livePage === 0"
                @click="livePage = Math.max(0, livePage - 1)"
              >
                Prev
              </button>
              <button
                type="button"
                class="sf-btn-outline rounded-md px-2 py-0.5 text-[10px]"
                :disabled="livePage >= liveTotalPages - 1"
                @click="livePage = Math.min(liveTotalPages - 1, livePage + 1)"
              >
                Next
              </button>
            </div>
          </div>
        </div>

        <!-- RIGHT SIDE: QUEUE (SORTED FIFO HEAD FIRST) -->
        <div class="rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] p-3">
          <div class="mb-1.5 flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <span class="sf-mono text-[11px] font-bold uppercase tracking-[0.08em] text-[color:var(--sf-ink-2)]">
                Queue · Head First (FIFO)
              </span>
              <span
                v-if="myQueueStats.count > 0"
                class="sf-mono rounded bg-[color:var(--sf-cobalt-soft)] px-1.5 py-0.5 text-[9.5px] font-bold text-[color:var(--sf-cobalt)]"
              >
                ▼ {{ myQueueStats.count }} yours
              </span>
            </div>
            <div class="sf-mono flex items-center gap-1.5 text-[10.5px] text-[color:var(--sf-muted)]">
              <template v-if="myQueueStats.pages.length > 0 && queueTotalPages > 1">
                <button
                  v-for="p in myQueueStats.pages"
                  :key="`queue-mine-${p}`"
                  type="button"
                  class="rounded border px-1.5 py-0.5 text-[9.5px] font-semibold transition-colors"
                  :class="
                    queuePage === p
                      ? 'border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt)] text-white'
                      : 'border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt-soft)] text-[color:var(--sf-cobalt)] hover:brightness-110'
                  "
                  :title="`Jump to page ${p + 1} containing your queued box`"
                  @click="queuePage = p"
                >
                  p.{{ p + 1 }}
                </button>
              </template>
              <span>{{ book.queueFifo.length }} waiting</span>
            </div>
          </div>

          <div
            v-if="queueBars.length === 0"
            class="py-12 text-center text-[12px] text-[color:var(--sf-muted)]"
          >
            Queue is currently empty.
          </div>
          <div v-else class="relative">
            <!-- Hover Tooltip -->
            <div
              v-if="hoverQueue"
              class="pointer-events-none absolute top-1 z-20 rounded-lg border border-[color:var(--sf-line-strong)] bg-[color:var(--sf-card-elevated)] px-2.5 py-1.5 text-[10.5px] shadow-lg"
              :style="{ left: tooltipLeftPct(hoverQueue.bar.cx) }"
            >
              <div class="sf-mono flex items-center gap-1.5 font-bold text-[color:var(--sf-ink)]">
                <span>{{ fmtErg(hoverQueue.bar.item.bid, 4) }} ERG</span>
                <span
                  v-if="hoverQueue.bar.item.mine"
                  class="rounded bg-[color:var(--sf-cobalt-soft)] px-1 text-[9px] text-[color:var(--sf-cobalt)]"
                >
                  YOU
                </span>
              </div>
              <div class="sf-mono text-[color:var(--sf-muted)]">
                {{ hoverQueue.bar.item.label }} · {{ hoverQueue.bar.item.caption }}
              </div>
              <div class="sf-mono text-[9.5px] opacity-70">
                {{ shortenString(hoverQueue.bar.item.id, 14) }}
              </div>
            </div>

            <svg
              :viewBox="`0 0 ${SVG_W} ${SVG_H}`"
              class="block h-auto w-full select-none"
              @mouseleave="hoverQueue = null"
            >
              <g v-for="t in yTicks" :key="t.y">
                <line
                  :x1="PAD.l"
                  :x2="SVG_W - PAD.r"
                  :y1="t.y"
                  :y2="t.y"
                  stroke="var(--sf-line)"
                  stroke-dasharray="2 3"
                />
                <text
                  :x="PAD.l - 6"
                  :y="t.y + 3"
                  text-anchor="end"
                  fill="var(--sf-muted)"
                  font-size="9.5"
                  class="sf-mono"
                >
                  {{ t.label }}
                </text>
              </g>

              <g v-if="showBreakEvenLine">
                <line
                  :x1="PAD.l"
                  :x2="SVG_W - PAD.r"
                  :y1="breakEvenY"
                  :y2="breakEvenY"
                  stroke="var(--sf-warn)"
                  stroke-width="1.2"
                  stroke-dasharray="5 4"
                />
                <text
                  :x="SVG_W - PAD.r - 2"
                  :y="Math.max(PAD.t + 10, breakEvenY - 4)"
                  text-anchor="end"
                  fill="var(--sf-warn)"
                  font-size="9"
                  class="sf-mono"
                >
                  0.085 break-even
                </text>
              </g>

              <g v-for="b in queueBars" :key="b.item.id">
                <rect
                  v-if="b.item.mine"
                  :x="b.x - 1.5"
                  :y="PAD.t"
                  :width="b.w + 3"
                  :height="INNER_H"
                  rx="2"
                  fill="var(--sf-cobalt-soft)"
                />
                <rect
                  :x="b.x"
                  :y="b.item.mine && b.item.bid === 0n ? PAD.t + INNER_H - 5 : b.y"
                  :width="b.w"
                  :height="b.item.mine && b.item.bid === 0n ? 5 : b.h"
                  rx="1.5"
                  class="cursor-pointer transition-opacity duration-100"
                  :fill="
                    b.item.mine
                      ? 'var(--sf-cobalt)'
                      : b.item.bid > 0n
                        ? `rgba(${b.heat.rgb}, ${
                            selectedBar?.id === b.item.id || hoverQueue?.bar.item.id === b.item.id
                              ? 0.96
                              : 0.78
                          })`
                        : 'var(--sf-line-strong)'
                  "
                  :stroke="
                    b.item.mine
                      ? 'var(--sf-ink)'
                      : selectedBar?.id === b.item.id
                        ? 'var(--sf-ink)'
                        : 'none'
                  "
                  :stroke-width="b.item.mine ? 1.4 : selectedBar?.id === b.item.id ? 1.6 : 0"
                  @mouseenter="hoverQueue = { bar: b }"
                  @click="selectedBar = b.item"
                />
                <polygon
                  v-if="b.item.mine"
                  :points="`${b.cx},${Math.max(PAD.t + 5, (b.item.bid === 0n ? PAD.t + INNER_H - 5 : b.y) - 3)} ${b.cx - 4},${Math.max(PAD.t, (b.item.bid === 0n ? PAD.t + INNER_H - 5 : b.y) - 10)} ${b.cx + 4},${Math.max(PAD.t, (b.item.bid === 0n ? PAD.t + INNER_H - 5 : b.y) - 10)}`"
                  fill="var(--sf-cobalt)"
                />
                <rect
                  :x="b.x"
                  :y="PAD.t"
                  :width="Math.max(b.w, 4)"
                  :height="INNER_H"
                  fill="transparent"
                  class="cursor-pointer"
                  @mouseenter="hoverQueue = { bar: b }"
                  @click="selectedBar = b.item"
                />
              </g>

              <text
                :x="PAD.l"
                :y="SVG_H - 8"
                text-anchor="start"
                fill="var(--sf-muted)"
                font-size="9.5"
                class="sf-mono"
              >
                {{ queueBars[0]?.item.label }} (head)
              </text>
              <text
                :x="SVG_W - PAD.r"
                :y="SVG_H - 8"
                text-anchor="end"
                fill="var(--sf-muted)"
                font-size="9.5"
                class="sf-mono"
              >
                {{ queueBars[queueBars.length - 1]?.item.label }}
              </text>
            </svg>
          </div>

          <div
            v-if="queueTotalPages > 1"
            class="mt-1.5 flex items-center justify-between text-[10.5px] text-[color:var(--sf-muted)]"
          >
            <span class="sf-mono">
              Page {{ queuePage + 1 }} / {{ queueTotalPages }}
            </span>
            <div class="flex items-center gap-1">
              <button
                type="button"
                class="sf-btn-outline rounded-md px-2 py-0.5 text-[10px]"
                :disabled="queuePage === 0"
                @click="queuePage = Math.max(0, queuePage - 1)"
              >
                Prev
              </button>
              <button
                type="button"
                class="sf-btn-outline rounded-md px-2 py-0.5 text-[10px]"
                :disabled="queuePage >= queueTotalPages - 1"
                @click="queuePage = Math.min(queueTotalPages - 1, queuePage + 1)"
              >
                Next
              </button>
            </div>
          </div>
        </div>
      </div>

      <!-- Clicked Bar Inspector Strip -->
      <div
        v-if="selectedBar && selectedBreakdown"
        class="rounded-xl border border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-card-elevated)] p-3 text-[11.5px]"
      >
        <div class="flex flex-wrap items-center justify-between gap-2 border-b border-[color:var(--sf-line)] pb-2">
          <div class="sf-mono flex flex-wrap items-center gap-2 font-semibold text-[color:var(--sf-ink)]">
            <span>{{ selectedBar.label }}</span>
            <span
              class="rounded px-1.5 py-0.5 text-[9.5px] uppercase"
              :class="
                selectedBar.side === 'live'
                  ? 'bg-[color:var(--sf-cobalt-soft)] text-[color:var(--sf-cobalt)]'
                  : 'bg-[color:var(--sf-well)] text-[color:var(--sf-ink-2)]'
              "
            >
              {{ selectedBar.side }}
            </span>
            <span
              v-if="selectedBar.mine"
              class="rounded bg-[color:var(--sf-bid-soft)] px-1.5 py-0.5 text-[9.5px] text-[color:var(--sf-bid)]"
            >
              YOUR BOX
            </span>
            <span
              v-if="selectedBar.ageBlocks != null && selectedBar.ageBlocks >= LITHOS_CLEARANCE_DEFAULT_BLOCKS"
              class="rounded bg-indigo-500/15 px-1.5 py-0.5 text-[9.5px] text-indigo-500 dark:text-indigo-300"
            >
              Past 7,200 Clearance
            </span>
          </div>

          <div class="flex items-center gap-2">
            <button
              type="button"
              class="sf-mono rounded-md border border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt-soft)] px-2 py-0.5 text-[10px] font-semibold text-[color:var(--sf-cobalt)] hover:brightness-110"
              @click="suggestOutbid(selectedBar.bid)"
            >
              Use +0.001 in Join
            </button>
            <button
              type="button"
              class="sf-mono text-[10.5px] text-[color:var(--sf-muted)] hover:text-[color:var(--sf-ink)]"
              @click="selectedBar = null"
            >
              Close ×
            </button>
          </div>
        </div>

        <div class="mt-2 grid grid-cols-2 gap-x-4 gap-y-1.5 sm:grid-cols-4">
          <div>
            <div class="sf-mono text-[9.5px] uppercase text-[color:var(--sf-muted)]">Priority Bid</div>
            <div class="sf-mono font-bold text-[color:var(--sf-ink)]">
              {{ fmtErg(selectedBar.bid, 4) }} ERG
            </div>
          </div>
          <div>
            <div class="sf-mono text-[9.5px] uppercase text-[color:var(--sf-muted)]">Finder / Pool</div>
            <div class="sf-mono text-[color:var(--sf-ink-2)]">
              {{ fmtErg(selectedBreakdown.finderShare, 4) }} / {{ fmtErg(selectedBreakdown.poolShare, 4) }}
            </div>
          </div>
          <div>
            <div class="sf-mono text-[9.5px] uppercase text-[color:var(--sf-muted)]">Total ERG / LIT</div>
            <div class="sf-mono text-[color:var(--sf-ink-2)]">
              {{ fmtErg(selectedBar.valueNano, 3) }} ERG · {{ fmtLit(selectedBar.litAmount) }} LIT
            </div>
          </div>
          <div>
            <div class="sf-mono text-[9.5px] uppercase text-[color:var(--sf-muted)]">Standing</div>
            <div class="sf-mono text-[color:var(--sf-ink-2)]">{{ selectedBar.caption }}</div>
          </div>
        </div>

        <div class="sf-mono mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-[color:var(--sf-line)] pt-2 text-[10.5px] text-[color:var(--sf-muted)]">
          <button
            type="button"
            class="inline-flex items-center gap-1 hover:text-[color:var(--sf-ink)]"
            @click="copyVal(selectedBar.lenderAddress, 'Lender address')"
          >
            <span>Lender: {{ shortenString(selectedBar.lenderAddress, 18) }}</span>
            <copy-icon class="h-3 w-3" />
          </button>
          <button
            type="button"
            class="inline-flex items-center gap-1 hover:text-[color:var(--sf-ink)]"
            @click="copyVal(selectedBar.id, 'Box ID')"
          >
            <span>Box: {{ shortenString(selectedBar.id, 16) }}</span>
            <copy-icon class="h-3 w-3" />
          </button>
          <a
            :href="boxUrlFor(selectedBar.id, selectedBar.txId, 'lithos')"
            target="_blank"
            rel="noopener noreferrer"
            class="inline-flex items-center gap-1 text-[color:var(--sf-cobalt)] hover:underline"
          >
            <span>Explorer</span>
            <external-link-icon class="h-3 w-3" />
          </a>
        </div>
      </div>
    </div>

    <!-- Live Bid Distribution Bands Table -->
    <div class="rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] p-3.5">
      <div class="mb-2 flex items-baseline justify-between">
        <span class="sf-mono text-[10.5px] font-semibold uppercase tracking-[0.09em] text-[color:var(--sf-muted)]">
          Live Set Bid Distribution
        </span>
        <span class="sf-mono text-[10.5px] text-[color:var(--sf-muted)]">
          {{ book.liveByBid.length }} live boxes
        </span>
      </div>
      <div class="space-y-1.5">
        <div
          v-for="band in book.bands"
          :key="band.id"
          class="grid grid-cols-[minmax(0,1.45fr)_44px_minmax(0,1fr)] items-center gap-2.5 text-[11.5px]"
        >
          <div class="sf-mono flex items-center gap-1.5 truncate text-[color:var(--sf-ink-2)]">
            <span class="truncate">{{ band.label }}</span>
            <span
              v-if="band.overBreakEven"
              class="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[9px] font-semibold text-amber-600 dark:text-amber-300"
            >
              past break-even
            </span>
          </div>
          <div class="sf-mono text-right font-semibold text-[color:var(--sf-ink)]">
            {{ band.count }}
          </div>
          <div class="flex items-center gap-2">
            <div class="h-1.5 flex-1 overflow-hidden rounded-full bg-[color:var(--sf-line)]">
              <div
                class="h-full rounded-full transition-all duration-300"
                :style="{
                  width: `${band.pct}%`,
                  background: band.overBreakEven
                    ? 'linear-gradient(90deg, #f97316, #dc2626)'
                    : band.id === 'floor'
                      ? 'var(--sf-muted)'
                      : 'linear-gradient(90deg, var(--sf-cobalt), #ef4444)'
                }"
              />
            </div>
            <span class="sf-mono w-9 text-right text-[10.5px] text-[color:var(--sf-muted)]">
              {{ Math.round(band.pct) }}%
            </span>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
