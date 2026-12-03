<script setup lang="ts">
import { CopyIcon, ExternalLinkIcon } from "@zhuowenli/vue-feather-icons";
import { computed, ref } from "vue";
import {
  computeBidHeat,
  computeClearanceSummary,
  LITHOS_BREAKEVEN_NANO,
  LITHOS_CLEARANCE_DEFAULT_BLOCKS,
  LITHOS_CLEARANCE_MAX_BLOCKS,
  LithosClearancePoint,
  LithosMarketSnapshot
} from "@/services/lithos";
import { boxUrlFor, shortenString, showToast } from "@/utils";
import { formatNumber } from "@/utils/zcMath";

const props = defineProps<{
  snapshot: LithosMarketSnapshot;
  walletKeyHashes: ReadonlySet<string>;
}>();

const SVG_W = 920;
const SVG_H = 250;
const PAD = { t: 20, r: 22, b: 34, l: 60 };
const INNER_W = SVG_W - PAD.l - PAD.r;
const INNER_H = SVG_H - PAD.t - PAD.b;
const BLOCK_MS = 120_000;
const PAGE_SIZE = 10;

const page = ref<number>(0);
const hovered = ref<LithosClearancePoint | null>(null);
const selected = ref<LithosClearancePoint | null>(null);

const summary = computed(() =>
  computeClearanceSummary(props.snapshot.confirmedCollateral, props.snapshot.height)
);

const xMaxBlocks = computed(() =>
  Math.max(LITHOS_CLEARANCE_MAX_BLOCKS + 1_200, Math.ceil(summary.value.maxAgeBlocks * 1.08))
);

const yMaxNano = computed(() => {
  const top = Number(summary.value.maxBidNano);
  if (top <= 0) return 10_000_000;
  return Math.max(top * 1.14, 1_000_000);
});

const showBreakEven = computed(
  () => Number(summary.value.maxBidNano) >= Number(LITHOS_BREAKEVEN_NANO) * 0.72
);
const effectiveYMax = computed(() =>
  showBreakEven.value
    ? Math.max(yMaxNano.value, Number(LITHOS_BREAKEVEN_NANO) * 1.1)
    : yMaxNano.value
);

function xPx(ageBlocks: number): number {
  return PAD.l + (Math.min(ageBlocks, xMaxBlocks.value) / xMaxBlocks.value) * INNER_W;
}

function yPx(bidNano: bigint): number {
  const ratio = Math.min(1, Number(bidNano) / effectiveYMax.value);
  return PAD.t + INNER_H - ratio * INNER_H;
}

const defaultX = computed(() => xPx(LITHOS_CLEARANCE_DEFAULT_BLOCKS));
const maxX = computed(() => xPx(LITHOS_CLEARANCE_MAX_BLOCKS));
const breakEvenY = computed(() => yPx(LITHOS_BREAKEVEN_NANO));

const xTicks = computed(() => {
  const step = xMaxBlocks.value > 22_000 ? 7_200 : 3_600;
  const ticks: { val: number; x: number; label: string }[] = [];
  for (let v = 0; v <= xMaxBlocks.value; v += step) {
    ticks.push({
      val: v,
      x: xPx(v),
      label: v === 0 ? "0" : `${(v / 1000).toFixed(1)}k`
    });
  }
  return ticks;
});

const yTicks = computed(() =>
  [0, 0.25, 0.5, 0.75, 1].map((f) => {
    const val = effectiveYMax.value * f;
    return {
      y: PAD.t + INNER_H - f * INNER_H,
      label: val <= 0 ? "0" : (val / 1e9).toFixed(4)
    };
  })
);

const plotDots = computed(() => {
  const scaleCeil =
    summary.value.maxBidNano > 0n ? summary.value.maxBidNano : LITHOS_BREAKEVEN_NANO;
  return summary.value.points.map((pt) => {
    const heat = computeBidHeat(pt.priorityFee, scaleCeil);
    const mine = props.walletKeyHashes.has(pt.box.lenderKeyHash);
    return {
      pt,
      cx: xPx(pt.ageBlocks),
      cy: yPx(pt.priorityFee),
      heat,
      mine
    };
  });
});

const totalPages = computed(() =>
  Math.max(1, Math.ceil(summary.value.points.length / PAGE_SIZE))
);
const pagedPoints = computed(() => {
  const safePage = Math.min(page.value, totalPages.value - 1);
  return summary.value.points.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);
});

const activePoint = computed(() => hovered.value ?? selected.value);

function fmtErg(nano: bigint, maxDec = 4): string {
  return formatNumber(Number(nano) / 1e9, maxDec, 3);
}

function fmtDays(blocks: number): string {
  const days = (blocks * BLOCK_MS) / 86_400_000;
  if (days < 1) return `${Math.max(1, Math.round(days * 24))}h`;
  return `${days.toFixed(days < 10 ? 1 : 0)}d`;
}

function standingLabel(standing: LithosClearancePoint["standing"]): string {
  if (standing === "max") return "Past maximum";
  if (standing === "default") return "Past default";
  return "Priority window";
}

function copyId(val: string, label: string) {
  void navigator.clipboard?.writeText(val);
  showToast(`${label} copied.`, "alert-info");
}
</script>

<template>
  <div class="space-y-4">
    <!-- Top 4 Clearance KPI Cards -->
    <div class="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
      <div class="rounded-xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] px-3 py-2.5">
        <div class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.09em] text-[color:var(--sf-muted)]">
          Oldest Live Box
        </div>
        <div class="sf-mono mt-1 text-[17px] font-bold text-[color:var(--sf-ink)]">
          {{
            summary.oldest ? `${summary.oldest.ageBlocks.toLocaleString("en-US")} blk` : "—"
          }}
        </div>
        <div class="sf-mono mt-0.5 text-[10.5px] text-[color:var(--sf-muted)]">
          {{ summary.oldest ? `~${fmtDays(summary.oldest.ageBlocks)} live` : "No active boxes" }}
        </div>
      </div>

      <div class="rounded-xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] px-3 py-2.5">
        <div class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.09em] text-[color:var(--sf-muted)]">
          Past Default (7,200)
        </div>
        <div
          class="sf-mono mt-1 text-[17px] font-bold"
          :class="
            summary.pastDefaultCount > 0
              ? 'text-indigo-500 dark:text-indigo-300'
              : 'text-[color:var(--sf-ink)]'
          "
        >
          {{ summary.pastDefaultCount }}
        </div>
        <div class="sf-mono mt-0.5 text-[10.5px] text-[color:var(--sf-muted)]">
          Swept before bids (~10d)
        </div>
      </div>

      <div class="rounded-xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] px-3 py-2.5">
        <div class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.09em] text-[color:var(--sf-muted)]">
          Past Maximum (14,400)
        </div>
        <div
          class="sf-mono mt-1 text-[17px] font-bold"
          :class="
            summary.pastMaxCount > 0
              ? 'text-[color:var(--sf-danger)]'
              : 'text-[color:var(--sf-ink)]'
          "
        >
          {{ summary.pastMaxCount }}
        </div>
        <div class="sf-mono mt-0.5 text-[10.5px] text-[color:var(--sf-muted)]">
          Hard ceiling (~20d)
        </div>
      </div>

      <div class="rounded-xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] px-3 py-2.5">
        <div class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.09em] text-[color:var(--sf-muted)]">
          Next Swept
        </div>
        <div class="sf-mono mt-1 text-[16px] font-bold text-[color:var(--sf-ink)]">
          <template v-if="summary.nextSwept">
            {{ fmtErg(summary.nextSwept.priorityFee, 4) }}
            <span class="text-[11px] font-normal text-[color:var(--sf-muted)]">ERG</span>
          </template>
          <template v-else>By bid</template>
        </div>
        <div class="sf-mono mt-0.5 text-[10.5px] text-[color:var(--sf-muted)]">
          <template v-if="summary.nextSwept">
            {{ summary.nextSwept.ageBlocks.toLocaleString("en-US") }} blk old
          </template>
          <template v-else>None past 7,200 blk</template>
        </div>
      </div>
    </div>

    <!-- Scatter Plot Card -->
    <div class="rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] p-3.5">
      <div class="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h3 class="sf-display text-[15px] font-bold text-[color:var(--sf-ink)]">
            Bid vs Age — Clearance Map
          </h3>
          <p class="text-[11.5px] text-[color:var(--sf-muted)]">
            Boxes crossing 7,200 blocks (~10d) are cleared oldest-first regardless of priority bid;
            14,400 blocks (~20d) is the protocol maximum.
          </p>
        </div>
        <div class="sf-mono flex flex-wrap items-center gap-3 text-[10px] text-[color:var(--sf-muted)]">
          <span class="inline-flex items-center gap-1.5">
            <span class="h-2.5 w-2.5 rounded-full bg-indigo-500/70" />
            <span>Default 7,200</span>
          </span>
          <span class="inline-flex items-center gap-1.5">
            <span class="h-2.5 w-2.5 rounded-full bg-red-500/75" />
            <span>Max 14,400</span>
          </span>
          <span class="inline-flex items-center gap-1.5">
            <span class="h-2.5 w-2.5 rounded-full border-2 border-[color:var(--sf-cobalt)] bg-transparent" />
            <span>Your box</span>
          </span>
        </div>
      </div>

      <div class="relative">
        <!-- Floating Tooltip -->
        <div
          v-if="activePoint"
          class="pointer-events-none absolute right-3 top-2 z-20 rounded-lg border border-[color:var(--sf-line-strong)] bg-[color:var(--sf-card-elevated)] px-2.5 py-1.5 text-[10.5px] shadow-lg"
        >
          <div class="sf-mono flex items-center gap-1.5 font-bold text-[color:var(--sf-ink)]">
            <span>{{ fmtErg(activePoint.priorityFee, 4) }} ERG</span>
            <span class="text-[color:var(--sf-muted)]">·</span>
            <span>{{ activePoint.ageBlocks.toLocaleString("en-US") }} blk (~{{ fmtDays(activePoint.ageBlocks) }})</span>
          </div>
          <div class="sf-mono text-[10px] text-[color:var(--sf-muted)]">
            {{ standingLabel(activePoint.standing) }} · {{ shortenString(activePoint.box.box.boxId, 14) }}
          </div>
        </div>

        <svg
          :viewBox="`0 0 ${SVG_W} ${SVG_H}`"
          class="block h-auto w-full select-none"
          @mouseleave="hovered = null"
        >
          <!-- Shaded Clearance Regions -->
          <rect
            :x="defaultX"
            :y="PAD.t"
            :width="Math.max(0, maxX - defaultX)"
            :height="INNER_H"
            fill="rgba(99, 102, 241, 0.11)"
          />
          <rect
            :x="maxX"
            :y="PAD.t"
            :width="Math.max(0, SVG_W - PAD.r - maxX)"
            :height="INNER_H"
            fill="rgba(239, 68, 68, 0.12)"
          />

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
              :x="PAD.l - 8"
              :y="t.y + 3"
              text-anchor="end"
              fill="var(--sf-muted)"
              font-size="10"
              class="sf-mono"
            >
              {{ t.label }}
            </text>
          </g>

          <!-- Vertical X ticks -->
          <g v-for="t in xTicks" :key="t.val">
            <line
              :x1="t.x"
              :x2="t.x"
              :y1="PAD.t"
              :y2="PAD.t + INNER_H"
              stroke="var(--sf-line)"
              stroke-opacity="0.5"
            />
            <text
              :x="t.x"
              :y="SVG_H - 10"
              text-anchor="middle"
              fill="var(--sf-muted)"
              font-size="10"
              class="sf-mono"
            >
              {{ t.label }}
            </text>
          </g>

          <!-- Break-even horizontal line -->
          <g v-if="showBreakEven">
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
              :x="PAD.l + 6"
              :y="Math.max(PAD.t + 11, breakEvenY - 4)"
              text-anchor="start"
              fill="var(--sf-warn)"
              font-size="9.5"
              class="sf-mono"
            >
              0.085 ERG break-even
            </text>
          </g>

          <!-- Default clearance threshold (7,200 blocks) -->
          <line
            :x1="defaultX"
            :x2="defaultX"
            :y1="PAD.t"
            :y2="PAD.t + INNER_H"
            stroke="#818cf8"
            stroke-width="1.5"
            stroke-dasharray="5 4"
          />
          <text
            :x="defaultX + 6"
            :y="PAD.t + 12"
            fill="#818cf8"
            font-size="10"
            class="sf-mono"
          >
            default · 7,200 blk
          </text>

          <!-- Max clearance threshold (14,400 blocks) -->
          <line
            :x1="maxX"
            :x2="maxX"
            :y1="PAD.t"
            :y2="PAD.t + INNER_H"
            stroke="#f87171"
            stroke-width="1.5"
            stroke-dasharray="5 4"
          />
          <text
            :x="maxX + 6"
            :y="PAD.t + 12"
            fill="#f87171"
            font-size="10"
            class="sf-mono"
          >
            max · 14,400 blk
          </text>

          <!-- Scatter Dots -->
          <g v-for="d in plotDots" :key="d.pt.box.box.boxId">
            <circle
              v-if="selected?.box.box.boxId === d.pt.box.box.boxId || hovered?.box.box.boxId === d.pt.box.box.boxId"
              :cx="d.cx"
              :cy="d.cy"
              r="9"
              fill="none"
              stroke="var(--sf-ink)"
              stroke-opacity="0.45"
              stroke-width="1.5"
            />
            <circle
              :cx="d.cx"
              :cy="d.cy"
              :r="d.mine ? 5.5 : 4.2"
              class="cursor-pointer"
              :fill="
                d.pt.priorityFee > 0n
                  ? `rgba(${d.heat.rgb}, 0.88)`
                  : 'rgba(148, 163, 184, 0.72)'
              "
              :stroke="d.mine ? 'var(--sf-cobalt)' : 'var(--sf-card)'"
              :stroke-width="d.mine ? 2.2 : 1"
              @mouseenter="hovered = d.pt"
              @click="selected = selected?.box.box.boxId === d.pt.box.box.boxId ? null : d.pt"
            />
          </g>

          <!-- Axis title -->
          <text
            :x="SVG_W - PAD.r"
            :y="SVG_H - 1"
            text-anchor="end"
            fill="var(--sf-muted)"
            font-size="9"
            class="sf-mono"
          >
            Age (blocks)
          </text>
        </svg>
      </div>
    </div>

    <!-- Oldest-First Paginated Clearance Table -->
    <div class="overflow-hidden rounded-2xl border border-[color:var(--sf-line)]">
      <div class="overflow-x-auto">
        <table class="w-full text-left text-[11.5px]">
          <thead
            class="sf-mono border-b border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] text-[9.5px] uppercase tracking-[0.08em] text-[color:var(--sf-muted)]"
          >
            <tr>
              <th class="px-3 py-2">Age</th>
              <th class="px-3 py-2 text-right">Priority Bid</th>
              <th class="px-3 py-2">Standing</th>
              <th class="px-3 py-2">Box / Lender</th>
            </tr>
          </thead>
          <tbody class="sf-mono divide-y divide-[color:var(--sf-line)]">
            <tr
              v-for="pt in pagedPoints"
              :key="pt.box.box.boxId"
              class="cursor-pointer transition-colors"
              :class="
                selected?.box.box.boxId === pt.box.box.boxId
                  ? 'bg-[color:var(--sf-cobalt-soft)]/40'
                  : walletKeyHashes.has(pt.box.lenderKeyHash)
                    ? 'bg-[color:var(--sf-cobalt-soft)]/20'
                    : 'hover:bg-[color:var(--sf-well-soft)]/45'
              "
              @click="selected = pt"
            >
              <td class="whitespace-nowrap px-3 py-2 text-[color:var(--sf-ink)]">
                {{ pt.ageBlocks.toLocaleString("en-US") }} blk
                <span class="text-[10px] text-[color:var(--sf-muted)]">
                  ({{ fmtDays(pt.ageBlocks) }})
                </span>
              </td>
              <td class="whitespace-nowrap px-3 py-2 text-right font-semibold text-[color:var(--sf-ink)]">
                {{ fmtErg(pt.priorityFee, 4) }} ERG
              </td>
              <td class="whitespace-nowrap px-3 py-2">
                <span
                  class="rounded px-1.5 py-0.5 text-[9.5px] font-semibold"
                  :class="
                    pt.standing === 'max'
                      ? 'bg-red-500/15 text-[color:var(--sf-danger)]'
                      : pt.standing === 'default'
                        ? 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-300'
                        : 'bg-[color:var(--sf-well)] text-[color:var(--sf-muted)]'
                  "
                >
                  {{ standingLabel(pt.standing) }}
                </span>
              </td>
              <td class="px-3 py-2">
                <div class="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    class="inline-flex items-center gap-1 text-[color:var(--sf-ink-2)] hover:text-[color:var(--sf-ink)]"
                    @click.stop="copyId(pt.box.box.boxId, 'Box ID')"
                  >
                    <span>{{ shortenString(pt.box.box.boxId, 14) }}</span>
                    <copy-icon class="h-3 w-3 opacity-60" />
                  </button>
                  <span
                    v-if="walletKeyHashes.has(pt.box.lenderKeyHash)"
                    class="rounded bg-[color:var(--sf-cobalt-soft)] px-1 py-0.5 text-[9px] font-bold text-[color:var(--sf-cobalt)]"
                  >
                    YOU
                  </span>
                  <a
                    :href="boxUrlFor(pt.box.box.boxId, pt.box.box.transactionId, 'lithos')"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="text-[color:var(--sf-cobalt)] hover:underline"
                    @click.stop
                  >
                    <external-link-icon class="h-3 w-3" />
                  </a>
                </div>
              </td>
            </tr>
            <tr v-if="pagedPoints.length === 0">
              <td colspan="4" class="px-4 py-8 text-center text-[color:var(--sf-muted)]">
                No active collateral boxes.
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div
        v-if="totalPages > 1"
        class="flex items-center justify-between border-t border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] px-3 py-2 text-[10.5px] text-[color:var(--sf-muted)]"
      >
        <span class="sf-mono">
          Oldest first · Page {{ page + 1 }} of {{ totalPages }} ({{ summary.points.length }} live)
        </span>
        <div class="flex items-center gap-1.5">
          <button
            type="button"
            class="sf-btn-outline rounded-md px-2 py-0.5 text-[10px]"
            :disabled="page === 0"
            @click="page = Math.max(0, page - 1)"
          >
            Prev
          </button>
          <button
            type="button"
            class="sf-btn-outline rounded-md px-2 py-0.5 text-[10px]"
            :disabled="page >= totalPages - 1"
            @click="page = Math.min(totalPages - 1, page + 1)"
          >
            Next
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
