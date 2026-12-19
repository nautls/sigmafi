<script setup lang="ts">
import { ArrowUpRightIcon, BarChart2Icon } from "@zhuowenli/vue-feather-icons";
import { computed, ref } from "vue";
import type { usePortfolioFutures } from "../usePortfolioFutures";
import { DISABLE_LITHOS_TX_SIGNING } from "@/constants";
import { margin } from "@/services/lithos/forwards";
import type { ForwardOffer } from "@/services/lithos/forwards";
import { useWalletStore } from "@/stories";
import { boxUrlFor, explorerTxUrl, shortenString } from "@/utils";
import ForwardTradeDialog from "@/views/lithos/components/ForwardTradeDialog.vue";
import {
  formatAmount,
  formatAmountSigned,
  formatDifficulty,
  formatInteger,
  formatMove,
  formatWindow
} from "@/views/lithos/forwardFormat";

const props = defineProps<{
  showBlocks: boolean;
  futures: ReturnType<typeof usePortfolioFutures>;
}>();
const wallet = useWalletStore();
const { mainnet, market, myPositions, myOffers } = props.futures;
const { positionLive, offerLive, issue } = market;
const tradeDialog = ref<InstanceType<typeof ForwardTradeDialog>>();
const submitted = ref("");
const canCancel = computed(
  () =>
    wallet.connected && offerLive.value && !DISABLE_LITHOS_TX_SIGNING && !tradeDialog.value?.busy
);

const positionTotals = computed(() => {
  let stake = 0n;
  let transfer: bigint | null = null;
  let ready = 0;
  for (const { position, side, net, status } of myPositions.value) {
    stake += margin(position.terms) * (side === "Both sides" ? 2n : 1n);
    if (net !== null) transfer = (transfer ?? 0n) + net;
    if (status === "Awaiting settlement" || status === "Awaiting refund") ready++;
  }
  return { stake, transfer, ready };
});

function cancelOffer(offer: ForwardOffer) {
  submitted.value = "";
  void tradeDialog.value?.open({ kind: "cancel", offer });
}
</script>

<template>
  <div
    v-if="!mainnet || !wallet.connected"
    class="p-10 text-center text-[13px] text-[color:var(--sf-muted)]"
  >
    {{
      mainnet
        ? "Connect your wallet to view your difficulty futures."
        : "Difficulty Futures is available on Mainnet."
    }}
  </div>
  <div v-else>
    <div
      class="flex flex-wrap items-center justify-between gap-2 border-b border-[color:var(--sf-line)] px-4 py-3"
    >
      <h2 class="sf-display text-[16px] font-bold text-[color:var(--sf-ink)]">
        Difficulty Futures
      </h2>
      <router-link
        :to="{ name: 'zc-lithos-forwards' }"
        class="browse-link sf-btn-outline inline-flex h-8 items-center gap-1.5 rounded-xl px-3 text-xs"
      >
        Browse futures <arrow-up-right-icon class="h-3.5 w-3.5" />
      </router-link>
    </div>
    <p
      v-if="issue"
      class="border-b border-[color:var(--sf-line)] px-4 py-2 text-xs text-[color:var(--sf-warn)]"
      role="status"
    >
      {{ issue }}
    </p>
    <p
      v-if="submitted"
      class="border-b border-[color:var(--sf-line)] px-4 py-2 text-xs text-[color:var(--sf-bid)]"
      role="status"
    >
      Cancellation submitted.
      <a
        :href="explorerTxUrl(submitted, 'lithos')"
        target="_blank"
        rel="noopener noreferrer"
        class="underline"
        >View in explorer</a
      >
    </p>

    <dl
      v-if="positionLive && myPositions.length"
      class="position-summary grid grid-cols-3 gap-2 border-b border-[color:var(--sf-line)] bg-[color:var(--sf-well-soft)]/40 px-4 py-2.5 text-[11.5px]"
    >
      <div>
        <dt class="text-[color:var(--sf-muted)]">Margin at stake</dt>
        <dd class="sf-mono font-semibold text-[color:var(--sf-ink)]">
          {{ formatAmount(positionTotals.stake, 2) }} LIT
        </dd>
      </div>
      <div>
        <dt class="text-[color:var(--sf-muted)]" title="Based on recorded epochs, before fees">
          Est. transfer
        </dt>
        <dd class="sf-mono font-semibold text-[color:var(--sf-ink)]">
          {{ positionTotals.transfer === null ? "—" : `${formatAmountSigned(positionTotals.transfer, 2)} LIT` }}
        </dd>
      </div>
      <div>
        <dt class="text-[color:var(--sf-muted)]">Ready to settle or refund</dt>
        <dd class="sf-mono font-semibold text-[color:var(--sf-ink)]">{{ positionTotals.ready }}</dd>
      </div>
    </dl>

    <section aria-labelledby="forward-portfolio-positions">
      <h3 id="forward-portfolio-positions" class="section-heading">
        Open positions <span v-if="positionLive">· {{ myPositions.length }}</span>
      </h3>
      <p v-if="!myPositions.length" class="empty-state">
        {{
          positionLive
            ? "You have no open difficulty futures positions."
            : "Syncing your positions…"
        }}
      </p>
      <div v-else class="divide-y divide-[color:var(--sf-line)]">
        <div class="forward-grid row-header">
          <span>Position</span><span>Window</span><span>Margin / side</span
          ><span>Recorded average</span
          ><span title="Estimated margin transfer based on recorded epochs, before fees"
            >Est. transfer</span
          ><span>Status</span><span class="text-right">Actions</span>
        </div>
        <div
          v-for="{ position, side, mark, net, move, pending, status } in myPositions"
          :key="position.box.boxId"
          class="forward-grid item-row"
          :class="side === 'Long' ? 'tone-long' : side === 'Short' ? 'tone-short' : 'tone-cobalt'"
        >
          <div class="flex min-w-0 items-center gap-2.5">
            <span class="order-mark" aria-hidden="true"><bar-chart2-icon class="h-4 w-4" /></span>
            <div>
              <div
                class="text-[13px] font-bold"
                :class="
                  side === 'Long'
                    ? 'text-[color:var(--sf-bid)]'
                    : side === 'Short'
                      ? 'text-[color:var(--sf-ask)]'
                      : ''
                "
              >
                {{ side }} · {{ formatDifficulty(position.terms.strike) }} strike
              </div>
              <div class="sf-mono text-[10.5px] text-[color:var(--sf-dim)]">
                {{ shortenString(position.box.boxId, 14) }}
              </div>
            </div>
          </div>
          <div>
            <div class="mobile-label">Window</div>
            <div class="value">{{ formatWindow(position.terms, showBlocks) }}</div>
            <div
              v-if="mark && !mark.refund"
              class="sf-mono text-[10.5px] text-[color:var(--sf-dim)]"
            >
              {{ mark.count }} / {{ position.terms.length }} epochs recorded
            </div>
          </div>
          <div>
            <div class="mobile-label">Margin / side</div>
            <div class="value">{{ formatAmount(margin(position.terms)) }} LIT</div>
          </div>
          <div>
            <div class="mobile-label">Recorded average</div>
            <div class="value">
              {{ mark?.average == null ? "—" : formatDifficulty(mark.average) }}
              <span v-if="move !== null" class="font-normal text-[color:var(--sf-muted)]">{{
                formatMove(move)
              }}</span>
            </div>
          </div>
          <div>
            <div class="mobile-label">Est. transfer</div>
            <div
              class="value"
              :class="
                net === null || net === 0n
                  ? ''
                  : net > 0n
                    ? 'text-[color:var(--sf-bid)]'
                    : 'text-[color:var(--sf-ask)]'
              "
            >
              {{ net === null ? "—" : `${net > 0n ? "+" : ""}${formatAmount(net)} LIT` }}
            </div>
          </div>
          <div>
            <div class="mobile-label">Status</div>
            <span class="state" :class="{ pending }">{{ status }}</span>
          </div>
          <div class="flex lg:justify-end">
            <a
              :href="boxUrlFor(position.box.boxId, position.box.transactionId, 'lithos')"
              class="explorer-link"
              target="_blank"
              rel="noopener noreferrer"
              >Explorer <arrow-up-right-icon class="h-3.5 w-3.5"
            /></a>
          </div>
        </div>
      </div>
    </section>

    <section
      class="border-t border-[color:var(--sf-line)]"
      aria-labelledby="forward-portfolio-offers"
    >
      <h3 id="forward-portfolio-offers" class="section-heading">
        Open offers <span v-if="offerLive">· {{ myOffers.length }}</span>
      </h3>
      <p v-if="!myOffers.length" class="empty-state">
        {{ offerLive ? "You have no open difficulty futures offers." : "Syncing your offers…" }}
      </p>
      <div v-else class="divide-y divide-[color:var(--sf-line)]">
        <div class="forward-grid row-header">
          <span>Offer</span><span>Window</span><span>Margin / side</span><span>LIT locked</span
          ><span>Fill by block</span><span>Status</span><span class="text-right">Actions</span>
        </div>
        <div
          v-for="{ offer, pending, status, reason, deadline } in myOffers"
          :key="offer.box.boxId"
          class="forward-grid item-row"
          :class="offer.makerLong ? 'tone-long' : 'tone-short'"
        >
          <div class="flex min-w-0 items-center gap-2.5">
            <span class="order-mark" aria-hidden="true"><bar-chart2-icon class="h-4 w-4" /></span>
            <div>
              <div
                class="text-[13px] font-bold"
                :class="
                  offer.makerLong ? 'text-[color:var(--sf-bid)]' : 'text-[color:var(--sf-ask)]'
                "
              >
                {{ offer.makerLong ? "Long" : "Short" }} ·
                {{ formatDifficulty(offer.terms.strike) }} strike
              </div>
              <div class="sf-mono text-[10.5px] text-[color:var(--sf-dim)]">
                {{ shortenString(offer.box.boxId, 14) }}
              </div>
            </div>
          </div>
          <div>
            <div class="mobile-label">Window</div>
            <div class="value">{{ formatWindow(offer.terms, showBlocks) }}</div>
          </div>
          <div>
            <div class="mobile-label">Margin / side</div>
            <div class="value">{{ formatAmount(margin(offer.terms)) }} LIT</div>
          </div>
          <div>
            <div class="mobile-label">LIT locked</div>
            <div class="value">{{ formatAmount(offer.lit) }} LIT</div>
          </div>
          <div>
            <div class="mobile-label">Fill by block</div>
            <div class="value">{{ formatInteger(deadline) }}</div>
          </div>
          <div>
            <div class="mobile-label">Status</div>
            <span class="state" :class="{ pending }" :title="reason">{{ status }}</span>
          </div>
          <div class="flex flex-wrap items-center gap-2 lg:justify-end">
            <button
              v-if="!pending"
              type="button"
              class="sf-btn-outline h-7 rounded-lg px-2.5 text-xs disabled:opacity-50"
              :disabled="!canCancel"
              @click="cancelOffer(offer)"
            >
              Cancel
            </button>
            <a
              :href="boxUrlFor(offer.box.boxId, offer.box.transactionId, 'lithos')"
              class="explorer-link"
              target="_blank"
              rel="noopener noreferrer"
              >Explorer <arrow-up-right-icon class="h-3.5 w-3.5"
            /></a>
          </div>
        </div>
      </div>
    </section>
    <forward-trade-dialog
      ref="tradeDialog"
      :market="market"
      :show-blocks="showBlocks"
      @submitted="submitted = $event"
    />
  </div>
</template>

<style scoped>
.section-heading,
.row-header,
.mobile-label,
.value,
.state {
  font-family: var(--sf-font-mono);
}
.position-summary dd {
  overflow-wrap: anywhere;
}
@media (max-width: 480px) {
  .position-summary {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .position-summary > :last-child {
    grid-column: 1 / -1;
    display: flex;
    gap: 6px;
  }
}
.section-heading {
  @apply border-b border-[color:var(--sf-line)] px-4 py-2.5 text-[10.5px] font-semibold uppercase tracking-[0.09em] text-[color:var(--sf-muted)];
}
.empty-state {
  @apply p-8 text-center text-[13px] text-[color:var(--sf-muted)];
}
.row-header {
  @apply hidden items-center gap-3 px-4 py-2 text-[10px] font-semibold uppercase tracking-[0.09em] text-[color:var(--sf-muted)] lg:grid;
  background: var(--sf-well-inset);
}
.item-row {
  @apply grid grid-cols-2 items-center gap-3 px-4 py-3;
  --row-accent: var(--sf-cobalt);
  --row-wash: var(--sf-cobalt-soft);
  box-shadow: inset 0 0 0 0 transparent;
  transition:
    background-color 0.2s var(--sf-ease),
    box-shadow 0.22s var(--sf-ease);
}
.item-row.tone-long {
  --row-accent: var(--sf-bid);
  --row-wash: var(--sf-bid-soft);
}
.item-row.tone-short {
  --row-accent: var(--sf-ask);
  --row-wash: var(--sf-ask-soft);
}
.item-row:hover {
  background-color: color-mix(in srgb, var(--row-wash) 40%, transparent);
  box-shadow: inset 3px 0 0 0 var(--row-accent);
}
.item-row > :first-child {
  @apply col-span-2 lg:col-span-1;
}
.mobile-label {
  @apply text-[9.5px] uppercase text-[color:var(--sf-dim)] lg:hidden;
}
.value {
  @apply text-[12.5px] font-semibold;
}
.order-mark {
  @apply grid h-8 w-8 shrink-0 place-items-center rounded-lg border border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt-soft)] text-[color:var(--sf-cobalt)];
}
.state {
  @apply inline-flex rounded-md bg-[color:var(--sf-well-inset)] px-1.5 py-1 text-[10.5px] text-[color:var(--sf-muted)];
}
.state.pending {
  @apply bg-[color:var(--sf-cobalt-soft)] text-[color:var(--sf-cobalt)];
}
.explorer-link {
  @apply inline-flex items-center gap-1 rounded-md text-xs text-[color:var(--sf-muted)] hover:text-[color:var(--sf-cobalt)];
  transition: color 0.18s var(--sf-ease);
}
.explorer-link svg,
.browse-link svg {
  transition: transform 0.2s var(--sf-ease);
}
.explorer-link:hover svg,
.browse-link:hover svg {
  transform: translate(1.5px, -1.5px);
}
@media (min-width: 1024px) {
  .forward-grid {
    grid-template-columns: minmax(0, 1.35fr) minmax(0, 1.2fr) repeat(3, minmax(0, 0.85fr)) minmax(
        0,
        0.85fr
      ) 132px;
  }
}
</style>
