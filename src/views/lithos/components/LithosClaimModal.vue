<script setup lang="ts">
import {
  AlertTriangleIcon,
  CheckCircleIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ExternalLinkIcon,
  LockIcon,
  RefreshCwIcon,
  ShieldIcon,
  XIcon
} from "@zhuowenli/vue-feather-icons";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import {
  DISABLE_LITHOS_TX_SIGNING,
  LITHOS_TX_SIGNING_DISABLED_MESSAGE
} from "@/constants";
import {
  buildLithosClaimTx,
  BuiltLithosClaimTx,
  LITHOS_CLAIM_TX_FEE,
  LithosCoinbaseBox
} from "@/services/lithos";
import { createLithosExecDeps, executeLithosClaim, formatLithosError } from "@/services/lithosTx";
import { indexWalletAddresses, normalizeWalletUtxo } from "@/services/zc/tx/funding";
import { explorerTxUrl } from "@/services/zcTx";
import { useLithosStore, useWalletStore } from "@/stories";
import { getNetworkType, shortenString, showToast } from "@/utils";
import { formatNumber } from "@/utils/zcMath";

const props = defineProps<{
  readonly coinbases: readonly LithosCoinbaseBox[];
}>();

const emit = defineEmits<{
  (e: "close"): void;
  (e: "submitted", txId: string): void;
}>();

const lithos = useLithosStore();
const wallet = useWalletStore();

const phase = ref<"ready" | "signing" | "submitted" | "error">("ready");
const errorMsg = ref<string | null>(null);
const submittedTxId = ref<string | null>(null);
const auditOpen = ref(false);
const auditLoading = ref(false);
const auditError = ref<string | null>(null);
const dryRun = ref<BuiltLithosClaimTx | null>(null);

const totalGross = computed(() =>
  props.coinbases.reduce((acc, c) => acc + c.grossNanoErg, 0n)
);
const totalReemission = computed(() =>
  props.coinbases.reduce((acc, c) => acc + c.reemissionOwedNanoErg, 0n)
);
const estimatedNet = computed(
  () => totalGross.value - totalReemission.value - LITHOS_CLAIM_TX_FEE
);

const canSign = computed(
  () =>
    !DISABLE_LITHOS_TX_SIGNING &&
    wallet.connected &&
    props.coinbases.length > 0 &&
    props.coinbases.every((c) => c.matured && c.ownedByWallet) &&
    (phase.value === "ready" || phase.value === "error")
);

function fmtErg(nano: bigint): string {
  return formatNumber(Number(nano) / 1e9, 4, 3);
}

async function toggleAudit() {
  auditOpen.value = !auditOpen.value;
  if (!auditOpen.value || dryRun.value) return;
  auditLoading.value = true;
  auditError.value = null;
  try {
    const [changeAddress, usedAddresses, unusedAddresses, rawUtxos, height] = await Promise.all([
      wallet.getChangeAddress(),
      wallet.getUsedAddresses(),
      wallet.getUnusedAddresses(),
      wallet.getBoxes(true),
      lithos.getAuthoritativeHeight()
    ]);
    const walletBook = indexWalletAddresses(
      { changeAddress, usedAddresses, unusedAddresses },
      getNetworkType()
    );
    dryRun.value = buildLithosClaimTx({
      coinbases: props.coinbases,
      walletBook,
      walletUtxos: rawUtxos.map(normalizeWalletUtxo),
      currentHeight: height
    });
  } catch (err) {
    auditError.value = formatLithosError(err);
  } finally {
    auditLoading.value = false;
  }
}

async function handleClaim() {
  if (!canSign.value) return;
  phase.value = "signing";
  errorMsg.value = null;
  try {
    const deps = createLithosExecDeps(wallet, lithos);
    const res = await executeLithosClaim({ coinbases: props.coinbases }, deps);
    submittedTxId.value = res.txId;
    phase.value = "submitted";
    showToast("EIP-27 coinbase claim submitted.", "alert-success");
    emit("submitted", res.txId);
    void lithos.refreshCoinbases(true);
  } catch (err) {
    errorMsg.value = formatLithosError(err);
    phase.value = "error";
  }
}

function onKey(e: KeyboardEvent) {
  if (e.key === "Escape" && phase.value !== "signing") emit("close");
}

onMounted(() => document.addEventListener("keydown", onKey));
onBeforeUnmount(() => document.removeEventListener("keydown", onKey));
</script>

<template>
  <div
    class="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-4 backdrop-blur-md"
    role="dialog"
    aria-modal="true"
    aria-label="Claim Lithos Coinbase (EIP-27)"
    @click.self="phase !== 'signing' && emit('close')"
  >
    <div
      class="sf-modal-card sf-action-dock flex max-h-[90vh] w-full max-w-lg flex-col overflow-hidden rounded-[24px] rounded-tr-[8px]"
      data-tone="bid"
    >
      <div class="sf-panel-head flex shrink-0 items-start justify-between gap-3 px-5 py-4">
        <div class="flex items-start gap-3">
          <span
            class="mt-0.5 grid h-9 w-9 shrink-0 place-items-center rounded-xl border border-[color:var(--sf-line-bid)] bg-[color:var(--sf-bid-soft)] text-[color:var(--sf-bid)]"
          >
            <shield-icon class="h-4 w-4" />
          </span>
          <div>
            <span
              class="sf-mono inline-block rounded-[4px] border border-[color:var(--sf-line-bid)] bg-[color:var(--sf-bid-soft)] px-1.5 py-0.5 text-[9.5px] font-semibold uppercase tracking-[0.11em] text-[color:var(--sf-bid)]"
            >
              EIP-27 Coinbase Claim · {{ coinbases.length }} Box{{ coinbases.length === 1 ? "" : "es" }}
            </span>
            <h2 class="sf-display mt-1 text-[19px] font-bold leading-tight text-[color:var(--sf-ink)]">
              Claim Matured Miner Rewards
            </h2>
          </div>
        </div>

        <button
          v-if="phase !== 'signing'"
          type="button"
          class="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-[color:var(--sf-muted)] transition-all hover:bg-[color:var(--sf-well-soft)] hover:text-[color:var(--sf-ink)]"
          aria-label="Close modal"
          @click="emit('close')"
        >
          <x-icon class="h-4 w-4" />
        </button>
      </div>

      <div class="sf-scroll min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 text-[12.5px]">
        <div
          v-if="DISABLE_LITHOS_TX_SIGNING"
          class="flex items-start gap-2.5 rounded-2xl border border-amber-500/40 bg-amber-500/10 p-3 text-amber-700 dark:text-amber-300"
        >
          <lock-icon class="mt-0.5 h-4 w-4 shrink-0" />
          <p class="text-[12px] leading-snug">
            {{ LITHOS_TX_SIGNING_DISABLED_MESSAGE }}
          </p>
        </div>

        <div
          v-if="phase === 'submitted' && submittedTxId"
          class="space-y-2.5 rounded-2xl border border-[color:var(--sf-line-bid)] bg-[color:var(--sf-bid-soft)]/50 p-4"
        >
          <div class="flex items-center gap-2 text-[color:var(--sf-bid)]">
            <check-circle-icon class="h-5 w-5" />
            <span class="sf-display text-[15px] font-bold">Coinbase Claim Submitted</span>
          </div>
          <a
            :href="explorerTxUrl(submittedTxId)"
            target="_blank"
            rel="noopener noreferrer"
            class="sf-mono inline-flex items-center gap-1.5 text-[11.5px] font-semibold text-[color:var(--sf-cobalt)] hover:underline"
          >
            <span>View Transaction {{ shortenString(submittedTxId, 16) }}</span>
            <external-link-icon class="h-3.5 w-3.5" />
          </a>
        </div>

        <div
          v-if="errorMsg"
          class="flex items-start gap-2.5 rounded-2xl border border-[color:var(--sf-line-ask)] bg-[color:var(--sf-ask-soft)]/70 p-3 text-[color:var(--sf-ask)]"
        >
          <alert-triangle-icon class="mt-0.5 h-4 w-4 shrink-0" />
          <p class="text-[12px] text-[color:var(--sf-ink)]">{{ errorMsg }}</p>
        </div>

        <!-- EIP-27 Settlement Breakdown -->
        <div class="rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-card)] p-4">
          <div class="sf-mono mb-2.5 text-[10px] font-semibold uppercase tracking-[0.11em] text-[color:var(--sf-muted)]">
            EIP-27 Re-Emission Settlement
          </div>
          <dl class="space-y-2 text-[12px]">
            <div class="flex items-center justify-between">
              <dt class="text-[color:var(--sf-muted)]">Gross Coinbase &amp; Block Fees</dt>
              <dd class="sf-mono font-semibold text-[color:var(--sf-ink)]">
                {{ fmtErg(totalGross) }} ERG
              </dd>
            </div>
            <div v-if="totalReemission > 0n" class="flex items-center justify-between">
              <dt class="text-[color:var(--sf-muted)]">
                EIP-27 Re-Emission Paid &amp; Burned
              </dt>
              <dd class="sf-mono font-semibold text-[color:var(--sf-ask)]">
                -{{ fmtErg(totalReemission) }} ERG
              </dd>
            </div>
            <div class="flex items-center justify-between">
              <dt class="text-[color:var(--sf-muted)]">Network Miner Fee</dt>
              <dd class="sf-mono text-[color:var(--sf-ink-2)]">
                -{{ fmtErg(LITHOS_CLAIM_TX_FEE) }} ERG
              </dd>
            </div>
            <div
              class="flex items-center justify-between border-t border-[color:var(--sf-line)] pt-2"
            >
              <dt class="font-semibold text-[color:var(--sf-ink)]">Net ERG to Your Wallet</dt>
              <dd class="sf-mono text-[15px] font-bold text-[color:var(--sf-bid)]">
                +{{ fmtErg(estimatedNet) }} ERG
              </dd>
            </div>
          </dl>
          <div
            v-if="wallet.changeAddress"
            class="mt-2.5 border-t border-[color:var(--sf-line)] pt-2 text-[11px] text-[color:var(--sf-muted)]"
          >
            Destination:
            <span class="sf-mono text-[color:var(--sf-ink-2)]">
              {{ shortenString(wallet.changeAddress, 20) }}
            </span>
          </div>
        </div>

        <!-- Included Boxes -->
        <div class="rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] p-3">
          <div class="sf-mono mb-2 text-[10px] font-semibold uppercase tracking-[0.1em] text-[color:var(--sf-muted)]">
            Matured Boxes Included
          </div>
          <div class="space-y-1.5">
            <div
              v-for="cb in coinbases"
              :key="cb.box.boxId"
              class="sf-mono flex items-center justify-between gap-2 rounded-xl border border-[color:var(--sf-line)] bg-[color:var(--sf-card)] px-3 py-2 text-[11px]"
            >
              <div>
                <div class="font-semibold text-[color:var(--sf-ink)]">
                  {{ cb.kind === "reward" ? "Block Reward" : "Block Fees" }} · #{{
                    cb.box.creationHeight.toLocaleString("en-US")
                  }}
                </div>
                <div class="text-[10px] text-[color:var(--sf-muted)]">
                  Key {{ shortenString(cb.lenderAddress, 14) }}
                </div>
              </div>
              <div class="text-right">
                <div class="font-semibold text-[color:var(--sf-bid)]">
                  {{ fmtErg(cb.netNanoErg) }} ERG net
                </div>
                <div v-if="cb.reemissionOwedNanoErg > 0n" class="text-[10px] text-[color:var(--sf-muted)]">
                  {{ fmtErg(cb.grossNanoErg) }} gross
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- Expandable Dry-Run Audit -->
        <div class="rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-card)]">
          <button
            type="button"
            class="flex w-full items-center justify-between px-3.5 py-2.5 text-left text-[11.5px] font-semibold text-[color:var(--sf-ink-2)]"
            @click="toggleAudit"
          >
            <span>Inspect Dry-Run EIP-27 Transaction</span>
            <chevron-up-icon v-if="auditOpen" class="h-4 w-4" />
            <chevron-down-icon v-else class="h-4 w-4" />
          </button>
          <div
            v-if="auditOpen"
            class="space-y-1.5 border-t border-[color:var(--sf-line)] px-3.5 py-3 text-[11px]"
          >
            <div v-if="auditLoading" class="sf-mono text-[color:var(--sf-muted)]">Building...</div>
            <div v-else-if="auditError" class="text-[color:var(--sf-ask)]">{{ auditError }}</div>
            <template v-else-if="dryRun">
              <div
                v-for="s in dryRun.signerAudit"
                :key="s.index"
                class="sf-mono flex items-center justify-between rounded-lg bg-[color:var(--sf-well-inset)] px-2.5 py-1.5"
              >
                <span>#{{ s.index }} {{ s.contractLabel }}</span>
                <span class="text-[color:var(--sf-muted)]">
                  {{ shortenString(s.signerAddress || "", 12) }}
                </span>
              </div>
            </template>
          </div>
        </div>
      </div>

      <div
        class="flex shrink-0 items-center justify-between gap-3 border-t border-[color:var(--sf-line)] bg-[color:var(--sf-card)] px-5 py-3.5"
      >
        <button
          type="button"
          class="sf-btn-outline h-10 rounded-xl px-4 text-[12.5px]"
          :disabled="phase === 'signing'"
          @click="emit('close')"
        >
          {{ phase === "submitted" ? "Done" : "Cancel" }}
        </button>

        <button
          v-if="phase !== 'submitted'"
          type="button"
          class="sf-btn-cobalt inline-flex h-10 flex-1 items-center justify-center gap-2 rounded-xl px-5 text-[13px] disabled:cursor-not-allowed disabled:opacity-45"
          :disabled="!canSign"
          @click="handleClaim"
        >
          <lock-icon v-if="DISABLE_LITHOS_TX_SIGNING" class="h-4 w-4" />
          <refresh-cw-icon v-else-if="phase === 'signing'" class="h-4 w-4 animate-spin" />
          <span>
            <template v-if="DISABLE_LITHOS_TX_SIGNING">Signing Disabled (Preview Mode)</template>
            <template v-else-if="phase === 'signing'">Signing in Nautilus...</template>
            <template v-else>Sign &amp; Claim +{{ fmtErg(estimatedNet) }} ERG</template>
          </span>
        </button>
      </div>
    </div>
  </div>
</template>
