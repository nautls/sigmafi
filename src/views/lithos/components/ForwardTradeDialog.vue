<script setup lang="ts">
import { Network } from "@fleet-sdk/core";
import {
  AlertTriangleIcon,
  LockIcon,
  ShieldIcon,
  XIcon
} from "@zhuowenli/vue-feather-icons";
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import {
  difficultyMove,
  epochEnd,
  epochStart,
  estimateHeightDate,
  formatDifficulty,
  formatInteger,
  formatMove,
  formatShortDate,
  formatWindow,
  perPercentLit,
  formatAmount as renderAmount
} from "../forwardFormat";
import type { useForwardsMarket } from "../useForwardsMarket";
import ForwardPayoutPreview from "./ForwardPayoutPreview.vue";
import { DISABLE_LITHOS_TX_SIGNING } from "@/constants";
import { formatLithosError } from "@/services/lithos/executor";
import {
  assertSignedForwardMatches,
  buildForwardTransaction,
  forwardSignerTrees
} from "@/services/lithos/forwardWallet";
import type { ForwardAction } from "@/services/lithos/forwardWallet";
import {
  createIssue,
  fillIssue,
  lastFillHeight,
  margin,
  POSITION_ERG,
  sideLit,
  TX_FEE,
  windowEnd
} from "@/services/lithos/forwards";
import { withTimeoutSignal } from "@/services/zc/chainClient";
import { useWalletStore } from "@/stories";
import { getNetworkType } from "@/utils";

const props = defineProps<{ market: ReturnType<typeof useForwardsMarket>; showBlocks: boolean }>();
const emit = defineEmits<{ submitted: [txId: string, kind: ForwardAction["kind"]] }>();
const { accumulator, accumulatorLive, offers, offerLive, relay, height, currentDifficulty } =
  props.market;
const wallet = useWalletStore();
const tradeReady = computed(
  () => getNetworkType() === Network.Mainnet && wallet.connected && !DISABLE_LITHOS_TX_SIGNING
);
const isOpen = ref(false);
const action = shallowRef<ForwardAction>();
const busy = ref(false);
const txError = ref("");
let mounted = true;

function onKeyDown(e: KeyboardEvent) {
  if (e.key === "Escape" && isOpen.value && !busy.value) {
    close();
  }
}

onMounted(() => document.addEventListener("keydown", onKeyDown));
onBeforeUnmount(() => {
  mounted = false;
  document.removeEventListener("keydown", onKeyDown);
});

const reviewTerms = computed(() =>
  action.value?.kind === "create" ? action.value.terms : action.value?.offer.terms
);
const reviewSide = computed(() =>
  action.value?.kind === "create" ? action.value.makerLong : !action.value?.offer.makerLong
);
const reviewStake = computed(() => (reviewTerms.value ? margin(reviewTerms.value) : 0n));
const reviewDeposit = computed(() => {
  const selected = action.value;
  if (!selected || selected.kind === "cancel") return 0n;
  if (selected.kind === "create") return sideLit(selected.terms);
  const net = 2n * sideLit(selected.offer.terms) - selected.offer.lit;
  return net > 0n ? net : 0n;
});
const reviewNanoErg = computed(() => {
  const selected = action.value;
  if (!selected || selected.kind === "cancel") return 0n;
  if (selected.kind === "create") return POSITION_ERG / 2n + TX_FEE;
  const net = POSITION_ERG + TX_FEE - selected.offer.box.value;
  return net > 0n ? net : 0n;
});

const modalTone = computed<"bid" | "ask" | "cobalt">(() => {
  if (!action.value || action.value.kind === "cancel") return "ask";
  return reviewSide.value ? "bid" : "ask";
});

const windowDates = computed(() => {
  if (!reviewTerms.value || !height.value) return null;
  const s = estimateHeightDate(epochStart(reviewTerms.value.start), height.value);
  const e = estimateHeightDate(epochEnd(windowEnd(reviewTerms.value)), height.value);
  return `${formatShortDate(s)} → ${formatShortDate(e)}`;
});

const strikeVsNow = computed(() =>
  reviewTerms.value && currentDifficulty.value
    ? difficultyMove(reviewTerms.value.strike, currentDifficulty.value)
    : null
);

const offMarketWarning = computed(() => {
  if (!action.value || action.value.kind === "cancel" || strikeVsNow.value === null) return "";
  // Long starts underwater when strike > spot; Short starts underwater when strike < spot.
  const adverse = reviewSide.value ? strikeVsNow.value : -strikeVsNow.value;
  if (adverse < 0.1) return "";
  const moveLabel = formatMove(strikeVsNow.value, 1);
  if (adverse >= 0.2) {
    return `Strike is ${moveLabel} vs current difficulty. At current difficulty, this ${
      reviewSide.value ? "Long" : "Short"
    } position starts at maximum loss (100% of margin). Double-check the strike before signing.`;
  }
  return `Strike is ${moveLabel} vs current difficulty. This ${
    reviewSide.value ? "Long" : "Short"
  } position starts ${Math.round(adverse * 100)}% out of the money before fees.`;
});

async function open(next: ForwardAction) {
  if (busy.value || (next.kind !== "fill" && !tradeReady.value)) return;
  action.value = next;
  txError.value = "";
  isOpen.value = true;
}

function close() {
  if (busy.value) return;
  isOpen.value = false;
}

async function confirm() {
  const selected = action.value;
  const active = relay.value;
  if (!selected || !active || !tradeReady.value || busy.value) return;
  const walletName = wallet.connectedWallet;
  busy.value = true;
  txError.value = "";
  try {
    const [change, used, unused, funding] = await Promise.all([
      wallet.getChangeAddress(),
      wallet.getUsedAddresses(),
      wallet.getUnusedAddresses(),
      wallet.getBoxes(!wallet.liveOverlayActive)
    ]);
    const validate = () => {
      const tip = active.tip;
      if (
        !mounted ||
        relay.value !== active ||
        !tip ||
        !offerLive.value ||
        !tradeReady.value ||
        change !== wallet.changeAddress ||
        walletName !== wallet.connectedWallet
      ) {
        throw new Error("The market or wallet changed. Reopen the transaction and try again.");
      }
      if (selected.kind === "create") {
        if (!accumulatorLive.value || !accumulator.value)
          throw new Error("Waiting for a fresh difficulty accumulator.");
        const reason = createIssue(selected.terms, selected.expiry, tip.height);
        if (reason) throw new Error(reason);
      } else {
        const entry = offers.value.find(
          ({ value, pending }) => !pending && value.box.boxId === selected.offer.box.boxId
        );
        if (!entry) throw new Error("This offer is no longer available.");
        if (selected.kind === "fill") {
          if (!accumulatorLive.value || !accumulator.value)
            throw new Error("Waiting for a fresh difficulty accumulator.");
          const reason = fillIssue(entry.value, tip.height);
          if (reason) throw new Error(reason);
        }
      }
      return tip.height;
    };
    const tipHeight = validate();
    const trees = forwardSignerTrees([change, ...used, ...unused]);
    const built = buildForwardTransaction(
      selected,
      tipHeight,
      change,
      trees,
      funding,
      BigInt(active.parameters?.minValuePerByte ?? 0)
    );
    const signed = await wallet.signTx(built.unsigned, { signers: built.signers });
    assertSignedForwardMatches(signed, built.id);
    validate();
    const dryRunTimeout = withTimeoutSignal(undefined, 20_000);
    let checked: Awaited<ReturnType<typeof active.rest.submitTransaction>>;
    try {
      checked = await active.rest.submitTransaction(signed, {
        broadcast: false,
        signal: dryRunTimeout.signal
      });
    } finally {
      dryRunTimeout.cleanup();
    }
    if (checked.transactionId.toLowerCase() !== built.id.toLowerCase())
      throw new Error("Hergmes returned a different transaction ID.");
    validate();
    const txId = await wallet.submitTx(signed);
    isOpen.value = false;
    emit("submitted", txId, selected.kind);
  } catch (error) {
    txError.value = formatLithosError(error);
  } finally {
    busy.value = false;
  }
}

defineExpose({ open, busy });
</script>

<template>
  <teleport to="body">
    <transition name="sf-modal">
      <div
        v-if="isOpen && action && reviewTerms"
        class="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-2 backdrop-blur-md sm:p-4"
        role="dialog"
        aria-modal="true"
        aria-labelledby="df-review-heading"
        @click.self="close"
      >
        <div
          class="sf-modal-card sf-action-dock flex max-h-[94dvh] w-full max-w-xl flex-col overflow-hidden rounded-[24px] rounded-tr-[8px] [overflow-wrap:anywhere]"
          :data-tone="modalTone"
        >
          <!-- Modal Header -->
          <div class="sf-panel-head flex shrink-0 items-start justify-between gap-3 px-5 py-4">
            <div class="flex items-start gap-3">
              <span
                class="mt-0.5 grid h-9 w-9 shrink-0 place-items-center rounded-xl border"
                :class="
                  modalTone === 'bid'
                    ? 'border-[color:var(--sf-line-bid)] bg-[color:var(--sf-bid-soft)] text-[color:var(--sf-bid)]'
                    : 'border-[color:var(--sf-line-ask)] bg-[color:var(--sf-ask-soft)] text-[color:var(--sf-ask)]'
                "
              >
                <shield-icon class="h-4 w-4" />
              </span>
              <div>
                <span
                  class="sf-mono inline-block rounded-[4px] border px-1.5 py-0.5 text-[9.5px] font-semibold uppercase tracking-[0.11em]"
                  :class="
                    modalTone === 'bid'
                      ? 'border-[color:var(--sf-line-bid)] bg-[color:var(--sf-bid-soft)] text-[color:var(--sf-bid)]'
                      : 'border-[color:var(--sf-line-ask)] bg-[color:var(--sf-ask-soft)] text-[color:var(--sf-ask)]'
                  "
                >
                  {{
                    action.kind === "cancel"
                      ? "Cancel Offer"
                      : action.kind === "create"
                        ? reviewSide
                          ? "New Long Offer"
                          : "New Short Offer"
                        : reviewSide
                          ? "Fill · Go Long"
                          : "Fill · Go Short"
                  }}
                </span>
                <h2
                  id="df-review-heading"
                  class="sf-display mt-1 text-[19px] font-bold leading-tight text-[color:var(--sf-ink)]"
                >
                  {{
                    action.kind === "create"
                      ? "Review your offer"
                      : action.kind === "fill"
                        ? "Review your trade"
                        : "Cancel and refund offer"
                  }}
                </h2>
              </div>
            </div>

            <button
              v-if="!busy"
              type="button"
              class="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-[color:var(--sf-muted)] transition-all hover:bg-[color:var(--sf-well-soft)] hover:text-[color:var(--sf-ink)]"
              aria-label="Close dialog"
              @click="close"
            >
              <x-icon class="h-4 w-4" />
            </button>
          </div>

          <!-- Modal Body -->
          <div class="sf-scroll min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-3 py-4 text-[12.5px] sm:px-5">
            <!-- Cancel Copy -->
            <div
              v-if="action.kind === 'cancel'"
              class="space-y-2 rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] p-4"
            >
              <div class="sf-mono text-[10px] font-semibold uppercase tracking-[0.1em] text-[color:var(--sf-muted)]">
                Refund to Maker Wallet
              </div>
              <div class="sf-serif text-[28px] font-semibold leading-none text-[color:var(--sf-ink)]">
                {{ renderAmount(action.offer.lit) }}
                <span class="sf-mono text-[13px] font-semibold text-[color:var(--sf-muted)]">LIT</span>
              </div>
              <p class="text-[12px] leading-relaxed text-[color:var(--sf-muted)]">
                Returns the locked LIT and remaining offer ERG to your maker address. Network fee is
                0.001 ERG. If a taker fills this offer before cancellation confirms, the cancellation
                is safely dropped.
              </p>
            </div>

            <!-- Create / Fill Terms -->
            <template v-else>
              <!-- Headline Commit Box -->
              <div
                class="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] p-4"
              >
                <div>
                  <div class="sf-mono text-[10px] font-semibold uppercase tracking-[0.1em] text-[color:var(--sf-muted)]">
                    Total to lock including fees
                  </div>
                  <div class="mt-1 flex items-baseline gap-1.5">
                    <span class="sf-serif text-[28px] font-semibold leading-none text-[color:var(--sf-ink)]">
                      {{ renderAmount(reviewDeposit) }}
                    </span>
                    <span class="sf-mono text-[12.5px] font-semibold text-[color:var(--sf-muted)]">
                      LIT
                    </span>
                  </div>
                </div>
                <div class="text-right">
                  <div class="sf-mono text-[10px] font-semibold uppercase tracking-[0.1em] text-[color:var(--sf-muted)]">
                    Strike difficulty
                  </div>
                  <div class="sf-serif mt-1 text-[24px] font-semibold leading-none text-[color:var(--sf-cobalt)]">
                    {{ formatDifficulty(reviewTerms.strike, 4) }}
                  </div>
                  <div class="sf-mono text-[11px] text-[color:var(--sf-muted)]">
                    {{ formatInteger(reviewTerms.strike)
                    }}<span v-if="strikeVsNow !== null"> · {{ formatMove(strikeVsNow, 1) }} vs now</span>
                  </div>
                </div>
              </div>

              <!-- Off-market strike warning -->
              <div
                v-if="offMarketWarning"
                class="flex items-start gap-2.5 rounded-2xl border border-amber-500/45 bg-amber-500/10 p-3 text-amber-700 dark:text-amber-300"
                role="alert"
              >
                <alert-triangle-icon class="mt-0.5 h-4 w-4 shrink-0" />
                <p class="text-[12px] leading-relaxed">{{ offMarketWarning }}</p>
              </div>

              <!-- Key Terms Grid -->
              <dl
                class="grid grid-cols-2 gap-x-4 gap-y-2.5 rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-card)] p-4 text-[12px]"
              >
                <div>
                  <dt class="text-[10.5px] text-[color:var(--sf-muted)]">Your side</dt>
                  <dd
                    class="sf-mono font-bold"
                    :class="reviewSide ? 'text-[color:var(--sf-bid)]' : 'text-[color:var(--sf-ask)]'"
                  >
                    {{ reviewSide ? "▲ Long Difficulty" : "▼ Short Difficulty" }}
                  </dd>
                </div>
                <div>
                  <dt class="text-[10.5px] text-[color:var(--sf-muted)]">
                    {{ showBlocks ? "Window blocks" : "Window epochs" }}
                  </dt>
                  <dd class="sf-mono font-semibold text-[color:var(--sf-ink)]">
                    {{ formatWindow(reviewTerms, showBlocks) }}
                  </dd>
                </div>
                <div v-if="windowDates" class="col-span-2">
                  <dt class="text-[10.5px] text-[color:var(--sf-muted)]">Estimated dates</dt>
                  <dd class="sf-mono font-semibold text-[color:var(--sf-ink-2)]">
                    {{ windowDates }}
                  </dd>
                </div>
                <div>
                  <dt class="text-[10.5px] text-[color:var(--sf-muted)]">Margin per side</dt>
                  <dd class="sf-mono font-semibold text-[color:var(--sf-ink)]">
                    {{ renderAmount(reviewStake) }} LIT
                  </dd>
                </div>
                <div>
                  <dt class="text-[10.5px] text-[color:var(--sf-muted)]">Each 1% move</dt>
                  <dd class="sf-mono font-semibold text-[color:var(--sf-ink)]">
                    ±{{ renderAmount(perPercentLit(reviewStake), 2) }} LIT
                  </dd>
                </div>
                <div>
                  <dt class="text-[10.5px] text-[color:var(--sf-muted)]">ERG commit (incl. fee)</dt>
                  <dd class="sf-mono font-semibold text-[color:var(--sf-ink)]">
                    {{ renderAmount(reviewNanoErg) }} ERG
                  </dd>
                </div>
                <div>
                  <dt class="text-[10.5px] text-[color:var(--sf-muted)]">Fill deadline</dt>
                  <dd class="sf-mono font-semibold text-[color:var(--sf-ink)]">
                    Block #{{
                      formatInteger(
                        action.kind === "create"
                          ? action.expiry
                          : Math.min(action.offer.expiry, lastFillHeight(reviewTerms.start))
                      )
                    }}
                  </dd>
                </div>
              </dl>

              <!-- Interactive SVG Payout Curve -->
              <div class="rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-card)] p-3.5">
                <forward-payout-preview
                  :key="action.kind === 'fill' ? action.offer.box.boxId : 'create'"
                  :terms="reviewTerms"
                  :long="reviewSide"
                  :fee="reviewDeposit > reviewStake ? reviewDeposit - reviewStake : 0n"
                  :reference-difficulty="currentDifficulty"
                  compact
                />
              </div>
            </template>

            <!-- Error / Wallet / Preview Banners -->
            <div
              v-if="txError"
              class="flex items-start gap-2.5 rounded-2xl border border-[color:var(--sf-line-ask)] bg-[color:var(--sf-ask-soft)]/70 p-3 text-[color:var(--sf-ask)]"
              role="alert"
            >
              <alert-triangle-icon class="mt-0.5 h-4 w-4 shrink-0" />
              <p class="break-words text-[12px] text-[color:var(--sf-ink)]">{{ txError }}</p>
            </div>
            <div
              v-else-if="!wallet.connected"
              class="rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] px-3.5 py-2.5 text-[12px] text-[color:var(--sf-muted)]"
            >
              Connect Nautilus to sign and submit this transaction.
            </div>
            <div
              v-else-if="DISABLE_LITHOS_TX_SIGNING"
              class="flex items-center gap-2 rounded-2xl border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-[12px] text-amber-700 dark:text-amber-300"
            >
              <lock-icon class="h-4 w-4 shrink-0" />
              <span>Transaction signing is currently disabled in Preview Mode.</span>
            </div>
          </div>

          <!-- Modal Footer -->
          <div
            class="flex shrink-0 flex-wrap items-center justify-end gap-2.5 border-t border-[color:var(--sf-line)] bg-[color:var(--sf-well-soft)]/40 px-5 py-3.5"
          >
            <button
              type="button"
              class="sf-btn-outline h-10 rounded-xl px-4 text-[12.5px] disabled:opacity-45"
              :disabled="busy"
              @click="close"
            >
              Cancel
            </button>
            <button
              v-if="!wallet.connected"
              type="button"
              class="sf-btn-cobalt h-10 rounded-xl px-5 text-[12.5px]"
              @click="wallet.connect('nautilus')"
            >
              Connect Nautilus
            </button>
            <button
              v-else
              type="button"
              class="h-10 rounded-xl px-5 text-[12.5px] disabled:cursor-not-allowed disabled:opacity-45"
              :class="modalTone === 'bid' ? 'sf-btn-bid' : 'sf-btn-ask'"
              :disabled="
                busy ||
                !tradeReady ||
                (action.kind !== 'cancel' && (!accumulatorLive || !accumulator))
              "
              @click="confirm"
            >
              {{ busy ? "Waiting for wallet or relay…" : "Sign & Submit" }}
            </button>
          </div>
        </div>
      </div>
    </transition>
  </teleport>
</template>
