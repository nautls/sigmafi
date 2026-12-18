<script setup lang="ts">
import { ExternalLinkIcon } from "@zhuowenli/vue-feather-icons";
import { computed } from "vue";
import {
  formatAmount,
  formatAmountSigned,
  formatDifficulty,
  formatEpochsCount,
  formatInteger,
  formatLitCompact,
  formatMove,
  formatWindow,
  marginShareText,
  positionStatusMeta
} from "../forwardFormat";
import { forwardPositionProgress, margin } from "@/services/lithos/forwards";
import type { ForwardAccumulator, ForwardPosition } from "@/services/lithos/forwards";
import { boxUrlFor } from "@/utils";

const props = withDefaults(
  defineProps<{
    positions: readonly { value: ForwardPosition; pending: boolean }[];
    accumulator: ForwardAccumulator | null;
    live: boolean;
    blocks: boolean;
    currentEpoch: number | null;
    ownedTrees?: ReadonlyMap<string, string>;
    title?: string;
    eyebrow?: string;
    emptyText?: string;
  }>(),
  {
    ownedTrees: undefined,
    title: "Open Positions",
    eyebrow: "Active On-Chain Forward Contracts",
    emptyText: "There are no open positions."
  }
);

const rows = computed(() =>
  props.positions.map(({ value: position, pending }) => {
    const progress = forwardPositionProgress(
      position.terms,
      props.accumulator,
      props.currentEpoch,
      pending
    );
    const meta = positionStatusMeta(progress.status);
    const isLong = props.ownedTrees?.has(position.longTree) ?? false;
    const isShort = props.ownedTrees?.has(position.shortTree) ?? false;
    const mySide = isLong && isShort ? "both" : isLong ? "long" : isShort ? "short" : null;
    const stake = margin(position.terms);
    const myPnl =
      progress.mark && mySide
        ? mySide === "both"
          ? 0n
          : mySide === "long"
            ? progress.mark.shift
            : -progress.mark.shift
        : null;
    const pctDone =
      progress.mark && !progress.mark.refund
        ? Math.min(100, Math.round((progress.mark.count / position.terms.length) * 100))
        : 0;
    return {
      position,
      pending,
      stake,
      mySide,
      myPnl,
      pctDone,
      meta,
      ...progress
    };
  })
);

function badgeClass(tone: ReturnType<typeof positionStatusMeta>["tone"]) {
  if (tone === "bid") {
    return "border-[color:var(--sf-line-bid)] bg-[color:var(--sf-bid-soft)] text-[color:var(--sf-bid)]";
  }
  if (tone === "warn" || tone === "ask") {
    return "border-[color:var(--sf-line-ask)] bg-[color:var(--sf-ask-soft)] text-[color:var(--sf-ask)]";
  }
  if (tone === "cobalt") {
    return "border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt-soft)] text-[color:var(--sf-cobalt)]";
  }
  return "border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] text-[color:var(--sf-muted)]";
}
</script>

<template>
  <section
    class="sf-terminal-plate overflow-hidden rounded-[22px] rounded-bl-[6px]"
    :aria-label="title"
  >
    <div class="sf-panel-head flex flex-wrap items-center justify-between gap-2 px-4 py-3">
      <div>
        <div
          class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.11em] text-[color:var(--sf-muted)]"
        >
          {{ eyebrow }}
        </div>
        <h2 class="sf-display text-[17px] font-bold text-[color:var(--sf-ink)]">
          {{ title }}
        </h2>
      </div>
      <span
        v-if="live"
        class="sf-mono rounded-[7px] border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] px-2.5 py-1 text-[11px] font-semibold text-[color:var(--sf-muted)]"
      >
        {{ formatInteger(rows.length) }} open
      </span>
    </div>

    <div v-if="rows.length" class="divide-y divide-[color:var(--sf-line)]">
      <!-- Desktop Header -->
      <div
        class="pos-grid sf-mono hidden items-center gap-3 bg-[color:var(--sf-well-inset)] px-4 py-2 text-[10px] font-semibold uppercase tracking-[0.09em] text-[color:var(--sf-muted)] lg:grid"
      >
        <span>Window</span>
        <span>Status</span>
        <span class="text-right">Strike</span>
        <span class="text-right">Margin / side</span>
        <span class="text-right">Recorded avg</span>
        <span class="text-right">{{ ownedTrees ? "Est. transfer" : "Progress" }}</span>
        <span class="text-right">Box</span>
      </div>

      <!-- Rows -->
      <div
        v-for="row in rows"
        :key="row.position.box.boxId"
        class="pos-grid grid grid-cols-2 items-center gap-x-3 gap-y-2 px-4 py-3 text-[12.5px] transition-colors hover:bg-[color:var(--sf-well-soft)] lg:grid-cols-none"
      >
        <!-- Window + Side Pill (if owned) -->
        <div class="col-span-2 min-w-0 lg:col-span-1">
          <div class="flex flex-wrap items-center gap-1.5">
            <span
              v-if="row.mySide"
              class="sf-mono rounded-[5px] border px-1.5 py-[1px] text-[10px] font-bold"
              :class="
                row.mySide === 'long'
                  ? 'border-[color:var(--sf-line-bid)] bg-[color:var(--sf-bid-soft)] text-[color:var(--sf-bid)]'
                  : row.mySide === 'short'
                    ? 'border-[color:var(--sf-line-ask)] bg-[color:var(--sf-ask-soft)] text-[color:var(--sf-ask)]'
                    : 'border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt-soft)] text-[color:var(--sf-cobalt)]'
              "
            >
              {{ row.mySide === "both" ? "↕ Both" : row.mySide === "long" ? "▲ Long" : "▼ Short" }}
            </span>
            <span class="sf-mono font-semibold text-[color:var(--sf-ink)]">
              {{ formatWindow(row.position.terms, blocks) }}
            </span>
            <span class="sf-mono text-[10.5px] text-[color:var(--sf-muted)]">
              {{ formatEpochsCount(row.position.terms.length, blocks, true) }}
            </span>
          </div>

          <div
            v-if="row.mark && !row.mark.refund"
            class="mt-1.5 flex items-center gap-2"
            :title="`${row.mark.count} of ${row.position.terms.length} epochs recorded`"
          >
            <div class="h-1.5 w-28 overflow-hidden rounded-full bg-[color:var(--sf-well-inset)]">
              <div
                class="h-full rounded-full bg-[color:var(--sf-cobalt)] transition-all duration-500"
                :style="{ width: `${row.pctDone}%` }"
              />
            </div>
            <span class="sf-mono text-[10px] text-[color:var(--sf-dim)]">
              {{ row.mark.count }}/{{ row.position.terms.length }} ep
            </span>
          </div>
        </div>

        <!-- Status Chip -->
        <div>
          <span class="mobile-label">Status</span>
          <span
            class="sf-mono inline-flex items-center rounded-[6px] border px-2 py-0.5 text-[10.5px] font-semibold"
            :class="badgeClass(row.meta.tone)"
            :title="row.meta.hint"
          >
            {{ row.meta.label }}
          </span>
        </div>

        <!-- Strike -->
        <div class="sf-mono font-bold text-[color:var(--sf-ink)] lg:text-right">
          <span class="mobile-label">Strike</span>
          {{ formatDifficulty(row.position.terms.strike, 2) }}
        </div>

        <!-- Margin / Side -->
        <div class="sf-mono font-semibold text-[color:var(--sf-ink)] lg:text-right">
          <span class="mobile-label">Margin / side</span>
          {{ formatLitCompact(row.stake, 1) }}
          <span class="text-[10.5px] font-normal text-[color:var(--sf-muted)]">LIT</span>
        </div>

        <!-- Recorded Avg -->
        <div class="sf-mono lg:text-right">
          <span class="mobile-label">Recorded avg</span>
          <template v-if="row.mark?.average != null">
            <span class="font-semibold text-[color:var(--sf-ink)]">
              {{ formatDifficulty(row.mark.average, 2) }}
            </span>
            <span
              v-if="row.move !== null"
              class="ml-1 text-[11px] font-semibold"
              :class="
                row.move >= 0 ? 'text-[color:var(--sf-bid)]' : 'text-[color:var(--sf-ask)]'
              "
            >
              {{ formatMove(row.move, 1) }}
            </span>
          </template>
          <span v-else class="text-[color:var(--sf-dim)]">—</span>
        </div>

        <!-- Estimated Transfer (if wallet-owned) OR Progress % -->
        <div class="sf-mono lg:text-right">
          <span class="mobile-label">{{ ownedTrees ? "Est. transfer" : "Progress" }}</span>
          <template v-if="ownedTrees">
            <span
              v-if="row.myPnl !== null"
              class="font-semibold"
              :class="
                row.myPnl === 0n
                  ? 'text-[color:var(--sf-ink-2)]'
                  : row.myPnl > 0n
                    ? 'text-[color:var(--sf-bid)]'
                    : 'text-[color:var(--sf-ask)]'
              "
              :title="marginShareText(row.myPnl, row.stake)"
            >
              {{ formatAmountSigned(row.myPnl, 2) }} LIT
            </span>
            <span v-else class="text-[color:var(--sf-dim)]">—</span>
          </template>
          <template v-else>
            <span
              v-if="row.mark && !row.mark.refund"
              class="font-semibold text-[color:var(--sf-ink-2)]"
              :title="`Long shift so far: ${formatAmountSigned(row.mark.shift, 2)} LIT`"
            >
              {{ row.pctDone }}%
              <span class="text-[10.5px] font-normal text-[color:var(--sf-muted)]">
                ({{ formatAmount(row.mark.shift < 0n ? -row.mark.shift : row.mark.shift, 1) }} LIT)
              </span>
            </span>
            <span v-else class="text-[color:var(--sf-dim)]">—</span>
          </template>
        </div>

        <!-- Explorer Link -->
        <div class="flex justify-end">
          <a
            class="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-transparent text-[color:var(--sf-muted)] transition-colors hover:border-[color:var(--sf-line)] hover:bg-[color:var(--sf-card)] hover:text-[color:var(--sf-cobalt)]"
            :href="boxUrlFor(row.position.box.boxId, row.position.box.transactionId, 'lithos')"
            aria-label="View position in explorer"
            title="Inspect position box in explorer"
            target="_blank"
            rel="noopener noreferrer"
          >
            <external-link-icon class="h-3.5 w-3.5" />
          </a>
        </div>
      </div>
    </div>

    <p v-else class="px-4 py-8 text-center text-[12.5px] text-[color:var(--sf-muted)]">
      {{ live ? emptyText : "Waiting for positions from Hergmes…" }}
    </p>
  </section>
</template>

<style scoped>
.mobile-label {
  display: block;
  font-size: 9.5px;
  font-weight: 600;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--sf-dim);
}

@media (min-width: 1024px) {
  .mobile-label {
    display: none;
  }
  .pos-grid {
    display: grid;
    grid-template-columns: minmax(170px, 1.5fr) 112px 92px 116px minmax(120px, 1.15fr) 128px 44px;
  }
}
</style>
