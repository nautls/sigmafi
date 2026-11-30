<script setup lang="ts">
import {
  AlertTriangleIcon,
  CheckCircleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CopyIcon,
  ExternalLinkIcon,
  LockIcon,
  RefreshCwIcon,
  ShieldIcon,
  XIcon
} from "@zhuowenli/vue-feather-icons";
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import {
  DISABLE_LITHOS_TX_SIGNING,
  LITHOS_TX_SIGNING_DISABLED_MESSAGE
} from "@/constants";
import {
  buildLithosJoinTx,
  BuiltLithosJoinTx,
  computePositionEconomics,
  computePriorityFeeBreakdown,
  computeSteppedPermits,
  LITHOS_JOIN_TX_FEE,
  LithosMarketSnapshot,
  minerRewardAddressFromPubKey
} from "@/services/lithos";
import { createLithosExecDeps, executeLithosJoin, formatLithosError } from "@/services/lithosTx";
import { indexWalletAddresses, normalizeWalletUtxo } from "@/services/zc/tx/funding";
import { explorerTxUrl } from "@/services/zcTx";
import { useLithosStore, useWalletStore } from "@/stories";
import { getNetworkType, shortenString, showToast } from "@/utils";
import { formatNumber } from "@/utils/zcMath";

const props = defineProps<{
  readonly lenderAddresses: readonly string[];
  readonly priorityFeeNanoErg: bigint;
}>();

const emit = defineEmits<{
  (e: "close"): void;
  (e: "submitted", txIds: string[]): void;
}>();

const lithos = useLithosStore();
const wallet = useWalletStore();

type ModalPhase = "ready" | "executing" | "submitted" | "partial" | "error";

const phase = ref<ModalPhase>("ready");
const acknowledgeNoWithdrawal = ref(false);
const acknowledgeNotLithosClientWallet = ref(false);
const errorMsg = ref<string | null>(null);
const stepProgress = ref<{ current: number; total: number } | null>(null);
const submittedTxs = ref<{ txId: string; position: string; address: string }[]>([]);
const approvedQuote = shallowRef<{
  readonly snapshot: LithosMarketSnapshot;
  readonly lenderAddresses: readonly string[];
  readonly priorityFeeNanoErg: bigint;
  readonly permits: ReturnType<typeof computeSteppedPermits>;
} | null>(null);

const auditOpen = ref(false);
const auditLoading = ref(false);
const auditError = ref<string | null>(null);
const dryRunTx = ref<BuiltLithosJoinTx | null>(null);
const copiedJson = ref(false);

const snap = computed(() => approvedQuote.value?.snapshot ?? lithos.snapshot);
const lenderAddresses = computed(() => approvedQuote.value?.lenderAddresses ?? props.lenderAddresses);
const positionCount = computed(() => lenderAddresses.value.length);
const priorityFeeNanoErg = computed(() => approvedQuote.value?.priorityFeeNanoErg ?? props.priorityFeeNanoErg);

const breakdown = computed(() => computePriorityFeeBreakdown(priorityFeeNanoErg.value));

const stepped = computed(() => {
  if (approvedQuote.value) return approvedQuote.value.permits;
  if (!snap.value) return { perPosition: [] as bigint[], totalPermit: 0n };
  return computeSteppedPermits(
    snap.value.config.permit,
    snap.value.tipEmission.backlog,
    positionCount.value
  );
});

const perPositionErg = computed(() => breakdown.value.queueBoxValue + LITHOS_JOIN_TX_FEE);
const totalErgRequired = computed(() => perPositionErg.value * BigInt(positionCount.value));

const firstEconomics = computed(() => {
  if (!snap.value) return null;
  const permit = stepped.value.perPosition[0] ?? snap.value.nextPermitLit;
  return computePositionEconomics({
    priorityFee: priorityFeeNanoErg.value,
    permitLit: permit,
    backlogAtJoin: snap.value.tipEmission.backlog,
    activeSetCount: snap.value.tipEmission.activeKeyHashes.length,
    blocksPerDay: snap.value.measuredBlocksPerDay
  });
});

const firstLenderRewardAddr = computed(() => {
  const first = lenderAddresses.value[0];
  if (!first) return null;
  const evalItem = lithos.evaluatedWalletKeys.find((k) => k.address === first);
  if (!evalItem) return null;
  return minerRewardAddressFromPubKey(evalItem.pubKeyHex);
});

const hasEnoughErg = computed(() => lithos.walletErgNano >= totalErgRequired.value);
const hasEnoughLit = computed(() => lithos.walletLitRaw >= stepped.value.totalPermit);

const allKeysFree = computed(() => {
  if (lenderAddresses.value.length === 0) return false;
  const byAddr = new Map(lithos.evaluatedWalletKeys.map((k) => [k.address, k]));
  return lenderAddresses.value.every((addr) => byAddr.get(addr)?.available === true);
});

const checklist = computed(() => {
  const s = snap.value;
  return [
    {
      label: "Contract Hashes Pinned",
      ok: !!s?.pinsValid,
      detail: s?.pinsValid ? "Guard, Gate, Var 64, Config R5 verified" : s?.pinError || "Unverified"
    },
    {
      label: "Market snapshot",
      ok: !!s?.completenessOk && !s.mempoolFork,
      detail: s?.completenessOk && !s.mempoolFork
        ? `Book at block #${s.height.toLocaleString("en-US")}`
        : s?.completenessError || s?.joinBlockReason || "Market data unavailable"
    },
    {
      label: "Available Lender Key(s)",
      ok: allKeysFree.value,
      detail: allKeysFree.value
        ? `${positionCount.value} key${positionCount.value === 1 ? " appears" : "s appear"} free in the market book`
        : "Selected key is currently in use — close and refresh"
    },
    {
      label: "ERG & LIT Balances",
      ok: hasEnoughErg.value && hasEnoughLit.value,
      detail:
        hasEnoughErg.value && hasEnoughLit.value
          ? `${formatNanoErg(totalErgRequired.value)} ERG + ${formatLit(stepped.value.totalPermit)} LIT ready`
          : !hasEnoughErg.value
            ? `Need ${formatNanoErg(totalErgRequired.value)} ERG`
            : `Need ${formatLit(stepped.value.totalPermit)} LIT`
    }
  ];
});

const allChecksPass = computed(() => checklist.value.every((c) => c.ok));

const canExecute = computed(
  () =>
    !DISABLE_LITHOS_TX_SIGNING &&
    wallet.connected &&
    acknowledgeNoWithdrawal.value &&
    acknowledgeNotLithosClientWallet.value &&
    allChecksPass.value &&
    (phase.value === "ready" || phase.value === "error")
);

function formatNanoErg(nano: bigint): string {
  return formatNumber(Number(nano) / 1e9, 4, 3);
}

function formatLit(raw: bigint): string {
  return formatNumber(Number(raw) / 1e9, 2, 0);
}

async function toggleAudit() {
  auditOpen.value = !auditOpen.value;
  if (!auditOpen.value || dryRunTx.value) return;
  await buildDryRunAudit();
}

async function buildDryRunAudit() {
  const lenderAddress = lenderAddresses.value[0];
  const priorityFee = priorityFeeNanoErg.value;
  if (!snap.value || !wallet.connected || !lenderAddress) return;
  auditLoading.value = true;
  auditError.value = null;
  try {
    const [verifiedSnapshot, changeAddress, usedAddresses, unusedAddresses, rawUtxos] = await Promise.all([
      lithos.scanStrictForJoin(),
      wallet.getChangeAddress(),
      wallet.getUsedAddresses(),
      wallet.getUnusedAddresses(),
      wallet.getBoxes(true)
    ]);
    const walletBook = indexWalletAddresses(
      { changeAddress, usedAddresses, unusedAddresses },
      getNetworkType()
    );
    const walletUtxos = rawUtxos.map(normalizeWalletUtxo);

    dryRunTx.value = buildLithosJoinTx({
      snapshot: verifiedSnapshot,
      exclusionMap: verifiedSnapshot.excludedKeys,
      lenderAddress,
      priorityFeeNanoErg: priorityFee,
      walletBook,
      walletUtxos,
      creationHeight: verifiedSnapshot.height
    });
  } catch (err) {
    auditError.value = formatLithosError(err);
  } finally {
    auditLoading.value = false;
  }
}

async function copyUnsignedJson() {
  if (!dryRunTx.value) return;
  try {
    await navigator.clipboard.writeText(JSON.stringify(dryRunTx.value.unsignedTx, null, 2));
    copiedJson.value = true;
    showToast("Unsigned Join EIP-12 JSON copied.", "alert-info");
    window.setTimeout(() => {
      copiedJson.value = false;
    }, 1800);
  } catch {
    showToast("Could not copy to clipboard.", "alert-error");
  }
}

async function handleSignAndJoin() {
  const snapshot = snap.value;
  if (!canExecute.value || !snapshot) return;
  const quote = {
    snapshot,
    lenderAddresses: [...lenderAddresses.value],
    priorityFeeNanoErg: priorityFeeNanoErg.value,
    permits: stepped.value
  };
  approvedQuote.value = quote;
  phase.value = "executing";
  errorMsg.value = null;
  submittedTxs.value = [];

  const deps = createLithosExecDeps(wallet, lithos);
  const total = quote.lenderAddresses.length;

  try {
    for (let idx = 0; idx < total; idx++) {
      stepProgress.value = { current: idx + 1, total };
      const addr = quote.lenderAddresses[idx];
      const maxPermitLit = quote.permits.perPosition[idx];

      const res = await executeLithosJoin(
        {
          acknowledgeNoWithdrawal: acknowledgeNoWithdrawal.value,
          acknowledgeNotLithosClientWallet: acknowledgeNotLithosClientWallet.value,
          lenderAddress: addr,
          priorityFeeNanoErg: quote.priorityFeeNanoErg,
          maxPermitLit
        },
        deps
      );

      submittedTxs.value.push({
        txId: res.txId,
        position: res.built.position.toString(),
        address: addr
      });
    }

    phase.value = "submitted";
    showToast(
      `Lithos Join${total > 1 ? "s" : ""} submitted (${total} position${total > 1 ? "s" : ""}).`,
      "alert-success"
    );
    emit(
      "submitted",
      submittedTxs.value.map((t) => t.txId)
    );
    void lithos.refreshSnapshot(true);
  } catch (err) {
    errorMsg.value = formatLithosError(err);
    phase.value = submittedTxs.value.length > 0 ? "partial" : "error";
    if (phase.value === "error") approvedQuote.value = null;
    // Refresh snapshot so any race/permit movement is immediately reflected
    void lithos.refreshSnapshot(true);
    if (submittedTxs.value.length > 0) {
      emit(
        "submitted",
        submittedTxs.value.map((t) => t.txId)
      );
    }
  } finally {
    stepProgress.value = null;
  }
}

function onKey(e: KeyboardEvent) {
  if (e.key === "Escape" && phase.value !== "executing") emit("close");
}

onMounted(() => document.addEventListener("keydown", onKey));
onBeforeUnmount(() => document.removeEventListener("keydown", onKey));
</script>

<template>
  <div
    class="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-4 backdrop-blur-md"
    role="dialog"
    aria-modal="true"
    aria-label="Review Lithos Collateral Join"
    @click.self="phase !== 'executing' && emit('close')"
  >
    <div
      class="sf-modal-card sf-action-dock flex max-h-[92vh] w-full max-w-xl flex-col overflow-hidden rounded-[24px] rounded-tr-[8px]"
      data-tone="cobalt"
    >
      <!-- Header -->
      <div class="sf-panel-head flex shrink-0 items-start justify-between gap-3 px-5 py-4">
        <div class="flex items-start gap-3">
          <span
            class="mt-0.5 grid h-9 w-9 shrink-0 place-items-center rounded-xl border border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt-soft)] text-[color:var(--sf-cobalt)]"
          >
            <shield-icon class="h-4 w-4" />
          </span>
          <div>
            <span
              class="sf-mono inline-block rounded-[4px] border border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt-soft)] px-1.5 py-0.5 text-[9.5px] font-semibold uppercase tracking-[0.11em] text-[color:var(--sf-cobalt)]"
            >
              Lithos Join · {{ positionCount }} Position{{ positionCount === 1 ? "" : "s" }}
            </span>
            <h2 class="sf-display mt-1 text-[19px] font-bold leading-tight text-[color:var(--sf-ink)]">
              Confirm Collateral Queue Join
            </h2>
          </div>
        </div>

        <button
          v-if="phase !== 'executing'"
          type="button"
          class="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-[color:var(--sf-muted)] transition-all hover:bg-[color:var(--sf-well-soft)] hover:text-[color:var(--sf-ink)]"
          aria-label="Close modal"
          @click="emit('close')"
        >
          <x-icon class="h-4 w-4" />
        </button>
      </div>

      <!-- Body -->
      <div class="sf-scroll min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 text-[12.5px]">
        <!-- Preview Mode Banner -->
        <div
          v-if="DISABLE_LITHOS_TX_SIGNING"
          class="flex items-start gap-2.5 rounded-2xl border border-amber-500/40 bg-amber-500/10 p-3 text-amber-700 dark:text-amber-300"
        >
          <lock-icon class="mt-0.5 h-4 w-4 shrink-0" />
          <div class="space-y-0.5">
            <div class="sf-mono text-[10.5px] font-semibold uppercase tracking-[0.08em]">
              Preview Mode Active
            </div>
            <p class="text-[12px] leading-snug opacity-90">
              {{ LITHOS_TX_SIGNING_DISABLED_MESSAGE }} You can still inspect the live pre-flight
              checks and dry-run unsigned transaction below.
            </p>
          </div>
        </div>

        <!-- Submitted State -->
        <div
          v-if="phase === 'submitted' || phase === 'partial'"
          class="space-y-3 rounded-2xl border border-[color:var(--sf-line-bid)] bg-[color:var(--sf-bid-soft)]/50 p-4"
        >
          <div class="flex items-center gap-2 text-[color:var(--sf-bid)]">
            <check-circle-icon class="h-5 w-5 shrink-0" />
            <span class="sf-display text-[15px] font-bold">
              {{
                phase === "submitted"
                  ? "Join Broadcast to Ergo Network"
                  : `Partially Submitted (${submittedTxs.length} of ${positionCount})`
              }}
            </span>
          </div>
          <p class="text-[12px] text-[color:var(--sf-ink-2)]">
            Your position{{ submittedTxs.length > 1 ? "s are" : " is" }} now in the FIFO queue.
            Track activation and claim matured EIP-27 coinbases under <strong>My Positions</strong>.
          </p>
          <div class="space-y-1.5">
            <div
              v-for="item in submittedTxs"
              :key="item.txId"
              class="sf-mono flex items-center justify-between gap-2 rounded-xl border border-[color:var(--sf-line)] bg-[color:var(--sf-card)] px-3 py-2 text-[11px]"
            >
              <span>Pos #{{ item.position }} · {{ shortenString(item.address, 12) }}</span>
              <a
                :href="explorerTxUrl(item.txId)"
                target="_blank"
                rel="noopener noreferrer"
                class="inline-flex items-center gap-1 font-semibold text-[color:var(--sf-cobalt)] hover:underline"
              >
                <span>{{ shortenString(item.txId, 12) }}</span>
                <external-link-icon class="h-3 w-3" />
              </a>
            </div>
          </div>
        </div>

        <!-- Error Banner -->
        <div
          v-if="errorMsg"
          class="flex items-start gap-2.5 rounded-2xl border border-[color:var(--sf-line-ask)] bg-[color:var(--sf-ask-soft)]/70 p-3 text-[color:var(--sf-ask)]"
        >
          <alert-triangle-icon class="mt-0.5 h-4 w-4 shrink-0" />
          <div class="min-w-0 flex-1 space-y-1">
            <div class="font-semibold">Join Halted</div>
            <p class="text-[12px] text-[color:var(--sf-ink)]">{{ errorMsg }}</p>
          </div>
        </div>

        <!-- Join review -->
        <div class="rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-well-inset)] p-3.5">
          <div class="mb-2 flex items-center justify-between">
            <span class="sf-mono text-[10px] font-semibold uppercase tracking-[0.11em] text-[color:var(--sf-muted)]">
              Join Readiness
            </span>
            <button
              type="button"
              class="inline-flex items-center gap-1 text-[11px] font-medium text-[color:var(--sf-cobalt)] hover:underline"
              :disabled="lithos.refreshing || phase === 'executing'"
              @click="lithos.refreshSnapshot(true)"
            >
              <refresh-cw-icon class="h-3 w-3" :class="lithos.refreshing ? 'animate-spin' : ''" />
              <span>Refresh book</span>
            </button>
          </div>
          <ul class="space-y-1.5">
            <li
              v-for="item in checklist"
              :key="item.label"
              class="flex items-start justify-between gap-2 text-[11.5px]"
            >
              <span class="flex items-center gap-1.5 font-medium text-[color:var(--sf-ink)]">
                <span
                  class="inline-block h-2 w-2 rounded-full"
                  :class="item.ok ? 'bg-[color:var(--sf-bid)]' : 'bg-[color:var(--sf-danger)]'"
                />
                <span>{{ item.label }}</span>
              </span>
              <span
                class="sf-mono text-right text-[11px]"
                :class="item.ok ? 'text-[color:var(--sf-muted)]' : 'text-[color:var(--sf-ask)]'"
              >
                {{ item.detail }}
              </span>
            </li>
          </ul>
          <p class="mt-2 text-[11px] text-[color:var(--sf-muted)]">
            Before each signature, SigmaFi rechecks the live queue, mempool and 50-block retiring-key hold.
          </p>
        </div>

        <!-- Position Terms Disclosure (§3) -->
        <div v-if="snap" class="rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-card)] p-3.5">
          <div class="sf-mono mb-2.5 text-[10px] font-semibold uppercase tracking-[0.11em] text-[color:var(--sf-muted)]">
            Position Terms &amp; Economics
          </div>
          <dl class="grid grid-cols-2 gap-x-4 gap-y-2 text-[12px]">
            <div>
              <dt class="text-[10.5px] text-[color:var(--sf-muted)]">Queue Position(s)</dt>
              <dd class="sf-mono font-semibold text-[color:var(--sf-ink)]">
                #{{ snap.tipEmission.tail.toString() }}
                <template v-if="positionCount > 1">
                  – #{{ (snap.tipEmission.tail + BigInt(positionCount - 1)).toString() }}
                </template>
                <span class="ml-1 text-[10.5px] font-normal text-[color:var(--sf-muted)]">
                  (head #{{ snap.tipEmission.head.toString() }})
                </span>
              </dd>
            </div>
            <div>
              <dt class="text-[10.5px] text-[color:var(--sf-muted)]">Total ERG Committed</dt>
              <dd class="sf-mono font-semibold text-[color:var(--sf-ink)]">
                {{ formatNanoErg(totalErgRequired) }} ERG
                <span class="ml-1 text-[10.5px] font-normal text-[color:var(--sf-muted)]">
                  (incl. fee)
                </span>
              </dd>
            </div>
            <div>
              <dt class="text-[10.5px] text-[color:var(--sf-muted)]">Returnable LIT Permit Limit</dt>
              <dd class="sf-mono font-semibold text-[color:var(--sf-cobalt)]">
                {{ formatLit(stepped.totalPermit) }} LIT
              </dd>
            </div>
            <div>
              <dt class="text-[10.5px] text-[color:var(--sf-muted)]">Priority Fee (p)</dt>
              <dd
                class="sf-mono font-semibold"
                :class="breakdown.exceedsBreakeven ? 'text-[color:var(--sf-ask)]' : 'text-[color:var(--sf-ink)]'"
              >
                {{ formatNanoErg(priorityFeeNanoErg) }} ERG
                <span class="ml-1 text-[10px] font-normal text-[color:var(--sf-muted)]">
                  / pos
                </span>
              </dd>
            </div>
            <div>
              <dt class="text-[10.5px] text-[color:var(--sf-muted)]">Estimated Wait / Cycle</dt>
              <dd class="sf-mono font-semibold text-[color:var(--sf-ink)]">
                <template v-if="firstEconomics?.estimatedWaitDays != null">
                  ~{{ formatNumber(firstEconomics.estimatedWaitDays, 1, 1) }}d wait ·
                  ~{{ formatNumber(firstEconomics.estimatedCycleDays ?? 0, 1, 1) }}d cycle
                </template>
                <template v-else>Unmeasurable (0 blocks found)</template>
              </dd>
            </div>
            <div>
              <dt class="text-[10.5px] text-[color:var(--sf-muted)]">Est. Net / Cycle</dt>
              <dd
                class="sf-mono font-semibold"
                :class="
                  (firstEconomics?.expectedNetErg ?? 0n) >= 0n
                    ? 'text-[color:var(--sf-bid)]'
                    : 'text-[color:var(--sf-ask)]'
                "
              >
                {{ (firstEconomics?.expectedNetErg ?? 0n) >= 0n ? "+" : "" }}{{
                  formatNanoErg(firstEconomics?.expectedNetErg ?? 0n)
                }}
                ERG + block fees
              </dd>
            </div>
          </dl>

          <div class="mt-2.5 border-t border-[color:var(--sf-line)] pt-2 text-[11px] text-[color:var(--sf-muted)]">
            <div class="flex flex-wrap items-center justify-between gap-1">
              <span>Lender EIP-3 Key{{ positionCount > 1 ? " #1" : "" }}:</span>
              <span class="sf-mono text-[color:var(--sf-ink-2)]">
                {{ shortenString(lenderAddresses[0], 18) }}
              </span>
            </div>
            <div
              v-if="firstLenderRewardAddr"
              class="mt-0.5 flex flex-wrap items-center justify-between gap-1"
            >
              <span>Coinbase Reward P2S:</span>
              <span class="sf-mono text-[color:var(--sf-ink-2)]">
                {{ shortenString(firstLenderRewardAddr, 18) }}
              </span>
            </div>
          </div>
        </div>

        <!-- Over Break-Even Priority Bid Warning -->
        <div
          v-if="breakdown.exceedsBreakeven"
          class="flex items-start gap-2.5 rounded-2xl border border-amber-500/45 bg-amber-500/12 p-3 text-[12px] text-amber-800 dark:text-amber-200"
        >
          <alert-triangle-icon class="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-300" />
          <div class="space-y-0.5">
            <div class="font-semibold">Priority Bid Exceeds 0.085 ERG Break-Even</div>
            <p class="leading-snug opacity-90">
              At {{ formatNanoErg(priorityFeeNanoErg) }} ERG, the 3 ERG coinbase no longer covers
              your 2.915 ERG principal plus priority bid — this position can only gain net ERG
              value from block transaction fees.
            </p>
          </div>
        </div>

        <!-- Non-Withdrawal & Protocol Risks Disclosure -->
        <div
          class="space-y-2 rounded-2xl border border-[color:var(--sf-line-ask)] bg-[color:var(--sf-ask-soft)]/55 p-3.5 text-[11.5px] leading-relaxed text-[color:var(--sf-ink-2)]"
        >
          <div class="flex items-center gap-1.5 font-semibold text-[color:var(--sf-ask)]">
            <alert-triangle-icon class="h-4 w-4 shrink-0" />
            <span>Critical Disclosures — Read Before Signing</span>
          </div>
          <ul class="list-disc space-y-1 pl-4">
            <li>
              <strong class="text-[color:var(--sf-ink)]">No withdrawal, cancellation, or refund:</strong>
              once confirmed, your ERG principal and LIT permit cannot be recovered by you — the
              position exits only when mined into a Lithos block.
            </li>
            <li>
              <strong class="text-[color:var(--sf-ink)]">Indefinite lock &amp; variable wait:</strong>
              exit time depends on Lithos's share of Ergo hashrate
              <template v-if="snap?.measuredBlocksPerDay != null">
                (est. assumes {{ formatNumber(snap.measuredBlocksPerDay, 1, 1) }} Lithos blocks/day)
              </template>
              and nothing times out if mining stops.
            </li>
            <li>
              <strong class="text-[color:var(--sf-ink)]">Coinbase custody &amp; EIP-27:</strong>
              the 3 ERG net coinbase (+ block fees) pays to a P2S miner-reward script locked for 720
              blocks (~1 day) and requires an EIP-27-compliant claim.
            </li>
            <li>
              <strong class="text-[color:var(--sf-ink)]">Separate wallet from Lithos Client:</strong>
              do not use a wallet shared with a Lithos Client — concurrent joins on the same seed
              can race on the same lender address, causing duplicate-key forfeiture. Addresses can
              be safely reused here once they have exited the queue, active set, and 50-block PoS
              hold.
            </li>
          </ul>
        </div>

        <!-- Two Mandatory Explicit Acknowledgements -->
        <div v-if="phase !== 'submitted'" class="space-y-2">
          <label
            class="flex cursor-pointer items-start gap-2.5 rounded-2xl border p-3 transition-colors"
            :class="
              acknowledgeNoWithdrawal
                ? 'border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt-soft)]/40'
                : 'border-[color:var(--sf-line-strong)] bg-[color:var(--sf-card)]'
            "
          >
            <input
              v-model="acknowledgeNoWithdrawal"
              type="checkbox"
              class="mt-0.5 h-4 w-4 shrink-0 accent-[color:var(--sf-cobalt)]"
            />
            <span class="text-[12px] font-medium leading-snug text-[color:var(--sf-ink)]">
              I understand that once a join is made, this position
              <strong>cannot be withdrawn, cancelled, or refunded</strong> — funds only return when
              mined into a Lithos block.
            </span>
          </label>

          <label
            class="flex cursor-pointer items-start gap-2.5 rounded-2xl border p-3 transition-colors"
            :class="
              acknowledgeNotLithosClientWallet
                ? 'border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt-soft)]/40'
                : 'border-[color:var(--sf-line-strong)] bg-[color:var(--sf-card)]'
            "
          >
            <input
              v-model="acknowledgeNotLithosClientWallet"
              type="checkbox"
              class="mt-0.5 h-4 w-4 shrink-0 accent-[color:var(--sf-cobalt)]"
            />
            <span class="text-[12px] font-medium leading-snug text-[color:var(--sf-ink)]">
              I confirm that the wallet I am using is
              <strong>not associated with a Lithos Client</strong> (to prevent key-selection race
              conditions).
            </span>
          </label>
        </div>

        <!-- Expandable Dry-Run Signing Audit -->
        <div class="rounded-2xl border border-[color:var(--sf-line)] bg-[color:var(--sf-card)]">
          <button
            type="button"
            class="flex w-full items-center justify-between px-3.5 py-2.5 text-left text-[11.5px] font-semibold text-[color:var(--sf-ink-2)] hover:text-[color:var(--sf-ink)]"
            @click="toggleAudit"
          >
            <span>Inspect Dry-Run EIP-12 Transaction &amp; Signer Audit</span>
            <chevron-up-icon v-if="auditOpen" class="h-4 w-4" />
            <chevron-down-icon v-else class="h-4 w-4" />
          </button>

          <div
            v-if="auditOpen"
            class="space-y-2.5 border-t border-[color:var(--sf-line)] px-3.5 py-3 text-[11px]"
          >
            <div v-if="auditLoading" class="sf-mono text-[color:var(--sf-muted)]">
              Building &amp; verifying dry-run transaction...
            </div>
            <div v-else-if="auditError" class="text-[color:var(--sf-ask)]">
              {{ auditError }}
            </div>
            <template v-else-if="dryRunTx">
              <div class="flex items-center justify-between">
                <span class="sf-mono text-[10px] uppercase tracking-[0.08em] text-[color:var(--sf-muted)]">
                  Input 0 Extension Keys: [{{ Object.keys(dryRunTx.unsignedTx.inputs[0].extension).join(", ") }}]
                </span>
                <button
                  type="button"
                  class="sf-mono inline-flex items-center gap-1 text-[10.5px] text-[color:var(--sf-cobalt)] hover:underline"
                  @click="copyUnsignedJson"
                >
                  <check-icon v-if="copiedJson" class="h-3 w-3" />
                  <copy-icon v-else class="h-3 w-3" />
                  <span>{{ copiedJson ? "Copied" : "Copy EIP-12 JSON" }}</span>
                </button>
              </div>
              <div class="space-y-1">
                <div
                  v-for="s in dryRunTx.signerAudit"
                  :key="s.index"
                  class="sf-mono flex items-center justify-between gap-2 rounded-lg bg-[color:var(--sf-well-inset)] px-2.5 py-1.5"
                >
                  <span>#{{ s.index }} {{ s.contractLabel }}</span>
                  <span class="text-[color:var(--sf-muted)]">
                    {{ s.signerAddress ? shortenString(s.signerAddress, 12) : "null (v3 blind)" }}
                  </span>
                </div>
              </div>
            </template>
          </div>
        </div>
      </div>

      <!-- Footer -->
      <div
        class="flex shrink-0 items-center justify-between gap-3 border-t border-[color:var(--sf-line)] bg-[color:var(--sf-card)] px-5 py-3.5"
      >
        <button
          type="button"
          class="sf-btn-outline h-10 rounded-xl px-4 text-[12.5px]"
          :disabled="phase === 'executing'"
          @click="emit('close')"
        >
          {{ phase === "submitted" ? "Done" : "Cancel" }}
        </button>

        <button
          v-if="phase !== 'submitted'"
          type="button"
          class="sf-btn-cobalt inline-flex h-10 flex-1 items-center justify-center gap-2 rounded-xl px-5 text-[13px] disabled:cursor-not-allowed disabled:opacity-45"
          :disabled="!canExecute"
          @click="handleSignAndJoin"
        >
          <lock-icon v-if="DISABLE_LITHOS_TX_SIGNING" class="h-4 w-4" />
          <refresh-cw-icon v-else-if="phase === 'executing'" class="h-4 w-4 animate-spin" />
          <span>
            <template v-if="DISABLE_LITHOS_TX_SIGNING">
              Signing Disabled (Preview Mode)
            </template>
            <template v-else-if="phase === 'executing' && stepProgress">
              Checking and signing {{ stepProgress.current }} of {{ stepProgress.total }}…
            </template>
            <template v-else>
              Sign &amp; Join{{ positionCount > 1 ? ` (${positionCount} Positions)` : "" }}
            </template>
          </span>
        </button>
      </div>
    </div>
  </div>
</template>
