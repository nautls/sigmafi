<script setup lang="ts">
import {
  AlertTriangleIcon,
  CheckCircleIcon,
  ClockIcon,
  CopyIcon,
  ExternalLinkIcon,
  RefreshCwIcon
} from "@zhuowenli/vue-feather-icons";
import { computed, ref } from "vue";
import LithosClaimModal from "./LithosClaimModal.vue";
import {
  LITHOS_AGE_PRIORITY_THRESHOLD,
  LITHOS_RETIRING_HOLD_BLOCKS,
  LithosCoinbaseBox
} from "@/services/lithos";
import { explorerTxUrl } from "@/services/zcTx";
import { LithosPositionStage, useLithosStore, useWalletStore } from "@/stories";
import { shortenString, showToast } from "@/utils";
import { formatNumber } from "@/utils/zcMath";

const lithos = useLithosStore();
const wallet = useWalletStore();

const claimingBoxes = ref<LithosCoinbaseBox[] | null>(null);

const currentHeight = computed(() => lithos.snapshot?.height ?? 0);

function fmtErg(nano: bigint): string {
  return formatNumber(Number(nano) / 1e9, 4, 3);
}

function fmtLit(raw: bigint): string {
  return formatNumber(Number(raw) / 1e9, 2, 0);
}

function stageMeta(stage: LithosPositionStage): { label: string; cls: string } {
  switch (stage) {
    case "coinbase_claimable":
      return {
        label: "Coinbase Ready",
        cls: "border-[color:var(--sf-line-bid)] bg-[color:var(--sf-bid-soft)] text-[color:var(--sf-bid)]"
      };
    case "coinbase_locked":
      return {
        label: "Coinbase Locked",
        cls: "border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt-soft)] text-[color:var(--sf-cobalt)]"
      };
    case "retiring":
      return {
        label: "Mined · Retiring",
        cls: "border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt-soft)] text-[color:var(--sf-cobalt)]"
      };
    case "active":
      return {
        label: "Active Collateral",
        cls: "border-[color:var(--sf-line-bid)] bg-[color:var(--sf-bid-soft)] text-[color:var(--sf-bid)]"
      };
    case "mempool_active":
      return {
        label: "Activating (Mempool)",
        cls: "border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt-soft)] text-[color:var(--sf-cobalt)]"
      };
    case "queued":
      return {
        label: "In FIFO Queue",
        cls: "border-[color:var(--sf-line-strong)] bg-[color:var(--sf-well)] text-[color:var(--sf-ink-2)]"
      };
    case "mempool_join":
    default:
      return {
        label: "Joining (Mempool)",
        cls: "border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt-soft)] text-[color:var(--sf-cobalt)]"
      };
  }
}

async function copyText(val: string, label: string) {
  try {
    await navigator.clipboard.writeText(val);
    showToast(`${label} copied.`, "alert-info");
  } catch {
    showToast("Clipboard copy failed.", "alert-error");
  }
}

function openClaimAll() {
  if (lithos.claimableCoinbases.length === 0) return;
  claimingBoxes.value = [...lithos.claimableCoinbases];
}

function openClaimForBoxes(boxes: readonly LithosCoinbaseBox[]) {
  const maturedOwned = boxes.filter((b) => b.matured && b.ownedByWallet);
  if (maturedOwned.length === 0) return;
  claimingBoxes.value = maturedOwned;
}
</script>

<template>
  <div class="space-y-4">
    <!-- Matured Claimable Coinbases Banner -->
    <div
      v-if="lithos.claimableCoinbases.length > 0"
      class="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[color:var(--sf-line-bid)] bg-[color:var(--sf-bid-soft)]/60 px-4 py-3.5"
    >
      <div class="flex items-start gap-2.5">
        <check-circle-icon class="mt-0.5 h-5 w-5 shrink-0 text-[color:var(--sf-bid)]" />
        <div>
          <div class="sf-display text-[14.5px] font-bold text-[color:var(--sf-ink)]">
            {{ lithos.claimableCoinbases.length }} Matured Coinbase Box{{
              lithos.claimableCoinbases.length === 1 ? "" : "es"
            }}
            Ready to Claim
          </div>
          <p class="text-[12px] text-[color:var(--sf-ink-2)]">
            Estimated net payout:
            <strong class="sf-mono text-[color:var(--sf-bid)]">
              {{ fmtErg(lithos.claimableNetNanoErg) }} ERG
            </strong>
            (after EIP-27 re-emission repayment). Most wallets do not show miner-reward scripts.
          </p>
        </div>
      </div>

      <button
        type="button"
        class="sf-btn-cobalt inline-flex h-9 items-center gap-1.5 rounded-full px-4 text-[12px]"
        @click="openClaimAll"
      >
        <span>Claim All (EIP-27)</span>
      </button>
    </div>

    <!-- Header bar -->
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="text-[12px] text-[color:var(--sf-muted)]">
        <template v-if="wallet.connected">
          Scanning {{ wallet.allAddresses.length }} wallet address{{
            wallet.allAddresses.length === 1 ? "" : "es"
          }}
          for queue, active collateral, retiring PoS, and miner-reward coinbase boxes.
        </template>
        <template v-else>
          Connect Nautilus to track your Lithos queue, active collateral, and claimable coinbases.
        </template>
      </div>
      <button
        type="button"
        class="sf-mono inline-flex items-center gap-1.5 rounded-lg border border-[color:var(--sf-line)] bg-[color:var(--sf-card)] px-2.5 py-1 text-[11px] font-medium text-[color:var(--sf-ink-2)] hover:border-[color:var(--sf-line-cobalt)] hover:text-[color:var(--sf-ink)]"
        :disabled="lithos.coinbasesLoading"
        @click="lithos.refreshCoinbases(true)"
      >
        <refresh-cw-icon class="h-3 w-3" :class="lithos.coinbasesLoading ? 'animate-spin' : ''" />
        <span>Scan Coinbases</span>
      </button>
    </div>

    <div
      v-if="lithos.coinbasesError"
      class="flex items-center gap-2 rounded-xl border border-[color:var(--sf-line-ask)] bg-[color:var(--sf-ask-soft)]/50 px-3 py-2 text-[11.5px] text-[color:var(--sf-ask)]"
    >
      <alert-triangle-icon class="h-4 w-4 shrink-0" />
      <span>{{ lithos.coinbasesError }}</span>
    </div>

    <!-- Positions List -->
    <div v-if="lithos.trackedPositions.length > 0" class="space-y-2.5">
      <article
        v-for="pos in lithos.trackedPositions"
        :key="pos.keyHash"
        class="rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-card)] p-3.5 transition-colors hover:border-[color:var(--sf-line-strong)]"
      >
        <div class="flex flex-wrap items-start justify-between gap-2">
          <div class="flex flex-wrap items-center gap-2">
            <span
              class="sf-mono rounded-[5px] border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.08em]"
              :class="stageMeta(pos.stage).cls"
            >
              {{ stageMeta(pos.stage).label }}
            </span>
            <button
              type="button"
              class="sf-mono inline-flex items-center gap-1 text-[11.5px] font-medium text-[color:var(--sf-ink)] hover:text-[color:var(--sf-cobalt)]"
              title="Copy lender P2PK address"
              @click="copyText(pos.lenderAddress, 'Lender address')"
            >
              <span>{{ shortenString(pos.lenderAddress, 18) }}</span>
              <copy-icon class="h-3 w-3 opacity-55" />
            </button>
          </div>

          <div class="flex items-center gap-2">
            <a
              v-if="pos.queueBox?.box.transactionId || pos.collateralBox?.box.transactionId"
              :href="
                explorerTxUrl(
                  (pos.queueBox?.box.transactionId || pos.collateralBox?.box.transactionId) as string
                )
              "
              target="_blank"
              rel="noopener noreferrer"
              class="sf-mono inline-flex items-center gap-1 text-[11px] text-[color:var(--sf-cobalt)] hover:underline"
            >
              <span>Box Tx</span>
              <external-link-icon class="h-3 w-3" />
            </a>
            <button
              v-if="pos.coinbases.some((c) => c.matured && c.ownedByWallet)"
              type="button"
              class="sf-btn-cobalt rounded-full px-3 py-1 text-[11px]"
              @click="openClaimForBoxes(pos.coinbases)"
            >
              Claim Coinbase
            </button>
          </div>
        </div>

        <!-- Stage Details -->
        <div class="mt-2.5 grid grid-cols-2 gap-2 text-[11.5px] sm:grid-cols-4">
          <template v-if="pos.queueBox">
            <div>
              <div class="text-[10px] text-[color:var(--sf-muted)]">Queue Position</div>
              <div class="sf-mono font-semibold text-[color:var(--sf-ink)]">
                #{{ pos.queueBox.position.toString() }}
                <span v-if="pos.positionsAhead !== null" class="font-normal text-[color:var(--sf-muted)]">
                  ({{ pos.positionsAhead }} ahead)
                </span>
              </div>
            </div>
            <div>
              <div class="text-[10px] text-[color:var(--sf-muted)]">Principal Locked</div>
              <div class="sf-mono font-semibold text-[color:var(--sf-ink)]">
                {{ fmtErg(pos.queueBox.box.value) }} ERG
              </div>
            </div>
            <div>
              <div class="text-[10px] text-[color:var(--sf-muted)]">Priority Fee</div>
              <div class="sf-mono text-[color:var(--sf-ink-2)]">
                {{ fmtErg(pos.queueBox.priorityFee) }} ERG
              </div>
            </div>
            <div>
              <div class="text-[10px] text-[color:var(--sf-muted)]">Permit LIT</div>
              <div class="sf-mono font-semibold text-[color:var(--sf-cobalt)]">
                {{ fmtLit(pos.queueBox.permitLit) }} LIT
              </div>
            </div>
          </template>

          <template v-else-if="pos.collateralBox">
            <div>
              <div class="text-[10px] text-[color:var(--sf-muted)]">Collateral ERG</div>
              <div class="sf-mono font-semibold text-[color:var(--sf-ink)]">
                {{ fmtErg(pos.collateralBox.box.value) }} ERG
              </div>
            </div>
            <div>
              <div class="text-[10px] text-[color:var(--sf-muted)]">Priority Fee</div>
              <div class="sf-mono text-[color:var(--sf-ink-2)]">
                {{ fmtErg(pos.collateralBox.priorityFee) }} ERG
              </div>
            </div>
            <div>
              <div class="text-[10px] text-[color:var(--sf-muted)]">Active Age</div>
              <div
                class="sf-mono font-semibold"
                :class="
                  (pos.ageBlocks ?? 0) >= LITHOS_AGE_PRIORITY_THRESHOLD
                    ? 'text-[color:var(--sf-bid)]'
                    : 'text-[color:var(--sf-ink-2)]'
                "
              >
                {{ (pos.ageBlocks ?? 0).toLocaleString("en-US") }} blk
                <span
                  v-if="(pos.ageBlocks ?? 0) >= LITHOS_AGE_PRIORITY_THRESHOLD"
                  class="text-[10px]"
                >
                  (aged priority)
                </span>
              </div>
            </div>
            <div>
              <div class="text-[10px] text-[color:var(--sf-muted)]">LIT in Box</div>
              <div class="sf-mono text-[color:var(--sf-cobalt)]">
                {{ fmtLit(pos.collateralBox.totalLitAmount) }} LIT
              </div>
            </div>
          </template>

          <template v-else-if="pos.posBox">
            <div>
              <div class="text-[10px] text-[color:var(--sf-muted)]">Mined at Block</div>
              <div class="sf-mono font-semibold text-[color:var(--sf-ink)]">
                #{{ pos.posBox.minedHeight.toLocaleString("en-US") }}
              </div>
            </div>
            <div>
              <div class="text-[10px] text-[color:var(--sf-muted)]">Retiring Hold</div>
              <div class="sf-mono text-[color:var(--sf-ink-2)]">
                {{
                  Math.max(
                    0,
                    pos.posBox.minedHeight + LITHOS_RETIRING_HOLD_BLOCKS - currentHeight
                  )
                }}
                blk left
              </div>
            </div>
            <div class="col-span-2">
              <div class="text-[10px] text-[color:var(--sf-muted)]">Permit Status</div>
              <div class="text-[11px] text-[color:var(--sf-bid)]">
                Permit LIT + 0.001 ERG returned directly to lender P2PK address
              </div>
            </div>
          </template>
        </div>

        <!-- Coinbase boxes attached to this key -->
        <div
          v-if="pos.coinbases.length > 0"
          class="mt-2.5 space-y-1.5 border-t border-[color:var(--sf-line)] pt-2.5"
        >
          <div
            v-for="cb in pos.coinbases"
            :key="cb.box.boxId"
            class="sf-mono flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[color:var(--sf-well-inset)] px-3 py-2 text-[11px]"
          >
            <div class="flex items-center gap-2">
              <clock-icon
                v-if="!cb.matured"
                class="h-3.5 w-3.5 text-[color:var(--sf-cobalt)]"
              />
              <check-circle-icon v-else class="h-3.5 w-3.5 text-[color:var(--sf-bid)]" />
              <span class="font-semibold text-[color:var(--sf-ink)]">
                {{ cb.kind === "reward" ? "Block Reward" : "Block Fees" }}
              </span>
              <span class="text-[color:var(--sf-muted)]">
                <template v-if="cb.matured">Unlocked at #{{ cb.unlockHeight.toLocaleString("en-US") }}</template>
                <template v-else>
                  Unlocks in {{ cb.blocksUntilUnlock }} blk (~{{
                    formatNumber((cb.blocksUntilUnlock * 2) / 60, 1, 1)
                  }}h)
                </template>
              </span>
            </div>
            <div class="flex items-center gap-2">
              <span class="font-semibold text-[color:var(--sf-bid)]">
                {{ fmtErg(cb.netNanoErg) }} ERG net
              </span>
              <span v-if="cb.reemissionOwedNanoErg > 0n" class="text-[10px] text-[color:var(--sf-muted)]">
                ({{ fmtErg(cb.reemissionOwedNanoErg) }} EIP-27)
              </span>
            </div>
          </div>
        </div>
      </article>
    </div>

    <!-- Empty state -->
    <div
      v-else
      class="rounded-2xl border border-dashed border-[color:var(--sf-line-strong)] bg-[color:var(--sf-well-inset)]/60 px-5 py-8 text-center"
    >
      <div class="sf-display text-[14px] font-semibold text-[color:var(--sf-ink)]">
        No Lithos Positions or Unclaimed Coinbases Found
      </div>
      <p class="mx-auto mt-1 max-w-md text-[12px] text-[color:var(--sf-muted)]">
        Active queue boxes, live collateral slots, retiring Proof-of-Spend holds, and
        locked/matured miner-reward coinbases for your wallet's addresses appear here automatically.
      </p>
    </div>

    <!-- Claim Modal -->
    <transition name="sf-modal">
      <lithos-claim-modal
        v-if="claimingBoxes && claimingBoxes.length > 0"
        :coinbases="claimingBoxes"
        @close="claimingBoxes = null"
        @submitted="claimingBoxes = null"
      />
    </transition>
  </div>
</template>
