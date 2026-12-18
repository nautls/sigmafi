<script setup lang="ts">
import { Network } from "@fleet-sdk/core";
import { ArrowUpRightIcon, BarChart2Icon } from "@zhuowenli/vue-feather-icons";
import { computed, ref } from "vue";
import { DISABLE_LITHOS_TX_SIGNING } from "@/constants";
import { forwardSignerTrees } from "@/services/lithos/forwardWallet";
import {
  epochOf,
  fillIssue,
  forwardPositionProgress,
  lastFillHeight,
  margin
} from "@/services/lithos/forwards";
import type { ForwardOffer } from "@/services/lithos/forwards";
import { useWalletStore } from "@/stories";
import { boxUrlFor, explorerTxUrl, getNetworkType, shortenString } from "@/utils";
import ForwardTradeDialog from "@/views/lithos/components/ForwardTradeDialog.vue";
import {
  formatAmount,
  formatAmountSigned,
  formatDifficulty,
  formatInteger,
  formatMove,
  formatWindow
} from "@/views/lithos/forwardFormat";
import { useForwardsMarket } from "@/views/lithos/useForwardsMarket";

defineProps<{ showBlocks: boolean }>();
const mainnet = getNetworkType() === Network.Mainnet;
const wallet = useWalletStore();
const market = useForwardsMarket(() => mainnet && wallet.connected);
const { positions, positionLive, offers, offerLive, height, accumulator, issue } = market;
const owned = computed(() => forwardSignerTrees(wallet.allAddresses));
const currentEpoch = computed(() => (height.value === undefined ? null : epochOf(height.value)));
const tradeDialog = ref<InstanceType<typeof ForwardTradeDialog>>();
const submitted = ref("");
const canCancel = computed(
  () =>
    wallet.connected && offerLive.value && !DISABLE_LITHOS_TX_SIGNING && !tradeDialog.value?.busy
);

const myPositions = computed(() =>
  positions.value.flatMap(({ value: position, pending }) => {
    const { terms, longTree, shortTree } = position;
    const long = owned.value.has(longTree);
    const short = owned.value.has(shortTree);
    if (!long && !short) return [];
    const progress = forwardPositionProgress(terms, accumulator.value, currentEpoch.value, pending);
    const side = long ? (short ? "Both sides" : "Long") : "Short";
    const net = progress.mark
      ? long && short
        ? 0n
        : long
          ? progress.mark.shift
          : -progress.mark.shift
      : null;
    return [{ position, side, net, pending, ...progress }];
  })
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

const myOffers = computed(() =>
  offers.value.flatMap(({ value: offer, pending }) => {
    if (!owned.value.has(offer.makerTree)) return [];
    const reason = height.value ? fillIssue(offer, height.value) : undefined;
    const status = pending
      ? "Pending"
      : reason === "Offer expired."
        ? "Expired"
        : reason
          ? "Unavailable"
          : "Open";
    return [
      {
        offer,
        pending,
        status,
        reason,
        deadline: Math.min(offer.expiry, lastFillHeight(offer.terms.start))
      }
    ];
  })
);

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
        ? "Connect your wallet to view your difficulty forwards."
        : "Difficulty Forwards is available on Mainnet."
    }}
  </div>
  <div v-else>
    <div
      class="flex flex-wrap items-center justify-between gap-2 border-b border-[color:var(--sf-line)] px-4 py-3"
    >
      <h2 class="sf-display text-[16px] font-bold text-[color:var(--sf-ink)]">
        Difficulty Forwards
      </h2>
      <router-link
        :to="{ name: 'zc-lithos-forwards' }"
        class="sf-btn-outline inline-flex h-8 items-center gap-1.5 rounded-xl px-3 text-xs"
      >
        Browse forwards <arrow-up-right-icon class="h-3.5 w-3.5" />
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
      class="grid grid-cols-3 gap-2 border-b border-[color:var(--sf-line)] bg-[color:var(--sf-well-soft)]/40 px-4 py-2.5 text-[11.5px]"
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
            ? "You have no open difficulty forward positions."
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
        {{ offerLive ? "You have no open difficulty forward offers." : "Syncing your offers…" }}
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
  @apply grid grid-cols-2 items-center gap-3 px-4 py-3 transition-colors;
}
.item-row:hover {
  background: var(--sf-well-soft);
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
