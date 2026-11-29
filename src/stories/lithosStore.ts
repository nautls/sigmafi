import { Network, SignedTransaction } from "@fleet-sdk/common";
import { acceptHMRUpdate, defineStore } from "pinia";
import { computed, ref, shallowRef, watch } from "vue";
import { useWalletStore } from "./walletStore";
import { useZcStore } from "./zcStore";
import { ERG_TOKEN_ID } from "@/constants";
import {
  buildLenderKeyInfoList,
  DEFAULT_LITHOS_EXPLORER_URL,
  DEFAULT_RATE_WINDOW_BLOCKS,
  EvaluatedWalletKey,
  evaluateWalletLenderKeys,
  ExclusionEntry,
  LITHOS_LIT_TOKEN_ID,
  LITHOS_RETIRING_HOLD_BLOCKS,
  LithosBlockFeeInfo,
  LithosCoinbaseBox,
  LithosCollateralBox,
  LithosExplorerClient,
  LithosFeeHistoryReport,
  LithosHergmesStream,
  LithosMarketSnapshot,
  LithosProofOfSpendBox,
  LithosQueueBox,
  loadLithosFeeHistory,
  OFFICIAL_LITHOS_EXPLORER_URL,
  scanCoinbasesForLenderKeys,
  scanLithosViaExplorerOnly,
  scanLithosViaHergmesAndExplorer
} from "@/services/lithos";
import type { ZcTxCheckResult } from "@/services/zc/chainClient";
import {
  DEFAULT_MAINNET_HERGMES_URL,
  getZcExplorerUrl,
  getZcHergmesUrl,
  isValidHergmesUrl
} from "@/services/zcApi";
import { getNetworkType } from "@/utils";

export type LithosSourceMode = "hergmes" | "explorer";

export type LithosPositionStage =
  | "mempool_join"
  | "queued"
  | "mempool_active"
  | "active"
  | "retiring"
  | "coinbase_locked"
  | "coinbase_claimable";

export interface LithosTrackedPosition {
  readonly keyHash: string;
  readonly lenderAddress: string;
  readonly pubKeyHex: string;
  readonly rewardAddress: string;
  readonly stage: LithosPositionStage;
  readonly ownedByWallet: boolean;
  readonly queueBox: LithosQueueBox | null;
  readonly collateralBox: LithosCollateralBox | null;
  readonly posBox: LithosProofOfSpendBox | null;
  readonly coinbases: readonly LithosCoinbaseBox[];
  readonly positionsAhead: number | null;
  readonly ageBlocks: number | null;
}

const LITHOS_SOURCE_KEY = "sigmafi.lithos.sourceMode";
const LITHOS_EXPLORER_KEY = "sigmafi.lithos.explorerUrl";
const EXPLORER_POLL_MS = 20_000;
const COINBASE_REFRESH_MIN_MS = 12_000;
const FEE_HISTORY_CACHE_TTL_MS = 90_000;

// Confirmed Ergo blocks are immutable — cache block fee & timestamp across refreshes/windows
const blockFeeCache = new Map<string, LithosBlockFeeInfo>();

export const LITHOS_EXPLORER_PRESETS = [
  { label: "ErgoScan", url: DEFAULT_LITHOS_EXPLORER_URL },
  { label: "Ergo Explorer", url: OFFICIAL_LITHOS_EXPLORER_URL }
] as const;

function readSavedSource(): LithosSourceMode {
  try {
    const v = localStorage.getItem(LITHOS_SOURCE_KEY);
    if (v === "explorer" || v === "hergmes") return v;
  } catch {
    // ignore
  }
  return "hergmes";
}

function readSavedExplorerUrl(): string {
  try {
    const v = localStorage.getItem(LITHOS_EXPLORER_KEY);
    if (v && v.trim()) return v.trim();
  } catch {
    // ignore
  }
  return getZcExplorerUrl() || DEFAULT_LITHOS_EXPLORER_URL;
}

export const useLithosStore = defineStore("lithos", () => {
  const wallet = useWalletStore();
  const zc = useZcStore();

  const stream = new LithosHergmesStream();
  const explorer = new LithosExplorerClient(readSavedExplorerUrl());

  const sourceMode = ref<LithosSourceMode>(readSavedSource());
  const explorerUrl = ref<string>(explorer.getEndpoint());
  const streamPhase = ref<string>("idle");
  const loading = ref<boolean>(true);
  const refreshing = ref<boolean>(false);
  const error = ref<string | null>(null);
  const snapshot = shallowRef<LithosMarketSnapshot | null>(null);

  const coinbases = shallowRef<LithosCoinbaseBox[]>([]);
  const coinbasesLoading = ref<boolean>(false);
  const coinbasesError = ref<string | null>(null);

  const feeHistoryDays = ref<7 | 14 | 30>(7);
  const feeHistory = shallowRef<LithosFeeHistoryReport | null>(null);
  const feeHistoryLoading = ref<boolean>(false);
  const feeHistoryError = ref<string | null>(null);

  const isMainnet = computed(() => getNetworkType() === Network.Mainnet);

  let subscribers = 0;
  let unsubStream: (() => void) | null = null;
  let pollTimer: number | null = null;
  let scanInFlight = false;
  let scanPending = false;
  let lastCoinbaseScanAt = 0;
  let feeHistoryAbort: AbortController | null = null;

  function resolveHergmesUrl(): string {
    const zcUrl = getZcHergmesUrl();
    if (zcUrl && isValidHergmesUrl(zcUrl)) return zcUrl;
    return DEFAULT_MAINNET_HERGMES_URL;
  }

  function attachHergmesIfNeeded() {
    if (sourceMode.value !== "hergmes" || !isMainnet.value) {
      stream.stop();
      streamPhase.value = "idle";
      return;
    }
    const sharedRelay = zc.dataSource === "hergmes" ? zc.hergmesRelay : null;
    stream.attach(sharedRelay, resolveHergmesUrl());
    streamPhase.value = stream.getState().phase;
  }

  async function refreshSnapshot(force = false) {
    if (!isMainnet.value) {
      loading.value = false;
      error.value = "Lithos Collateral Market is currently configured for Mainnet only.";
      return;
    }
    if (scanInFlight) {
      if (force) scanPending = true;
      return;
    }
    scanInFlight = true;
    refreshing.value = true;
    try {
      let next: LithosMarketSnapshot;
      if (sourceMode.value === "hergmes") {
        attachHergmesIfNeeded();
        const st = stream.getState();
        streamPhase.value = st.phase;
        if (st.phase !== "live" || !st.tip) {
          const ready = await stream.waitUntilLive(12_000);
          streamPhase.value = ready.phase;
          next = await scanLithosViaHergmesAndExplorer(ready, explorer, {
            rateWindowBlocks: DEFAULT_RATE_WINDOW_BLOCKS,
            strictJoinSafety: false
          });
        } else {
          next = await scanLithosViaHergmesAndExplorer(st, explorer, {
            rateWindowBlocks: DEFAULT_RATE_WINDOW_BLOCKS,
            strictJoinSafety: false
          });
        }
      } else {
        next = await scanLithosViaExplorerOnly(explorer, {
          rateWindowBlocks: DEFAULT_RATE_WINDOW_BLOCKS,
          strictJoinSafety: false
        });
      }

      snapshot.value = next;
      error.value = null;
      loading.value = false;

      if (
        force ||
        Date.now() - lastCoinbaseScanAt > COINBASE_REFRESH_MIN_MS ||
        coinbases.value.length === 0
      ) {
        void refreshCoinbases(force);
      }
    } catch (err) {
      error.value = err instanceof Error ? err.message : "Failed to scan Lithos protocol state.";
      loading.value = false;
    } finally {
      scanInFlight = false;
      refreshing.value = false;
      if (scanPending) {
        scanPending = false;
        void refreshSnapshot(false);
      }
    }
  }

  /**
   * Authoritative strict scan immediately before Join building & signing (§8).
   * Always uses `strictJoinSafety: true` so Explorer retiring-hold lag, pin mismatch,
   * mempool fork, or completeness failure halts the Join cleanly.
   */
  async function scanStrictForJoin(signal?: AbortSignal): Promise<LithosMarketSnapshot> {
    if (!isMainnet.value) {
      throw new Error("Lithos Collateral Market Joins are currently Mainnet-only.");
    }
    if (sourceMode.value === "hergmes") {
      attachHergmesIfNeeded();
      const ready = await stream.waitUntilLive(12_000, signal);
      streamPhase.value = ready.phase;
      const snap = await scanLithosViaHergmesAndExplorer(ready, explorer, {
        rateWindowBlocks: LITHOS_RETIRING_HOLD_BLOCKS + 10,
        strictJoinSafety: true,
        signal
      });
      snapshot.value = snap;
      return snap;
    }
    const snap = await scanLithosViaExplorerOnly(explorer, {
      rateWindowBlocks: LITHOS_RETIRING_HOLD_BLOCKS + 10,
      strictJoinSafety: true,
      signal
    });
    snapshot.value = snap;
    return snap;
  }

  async function getAuthoritativeHeight(signal?: AbortSignal): Promise<number> {
    if (sourceMode.value === "hergmes") {
      const tip = stream.getState().tip;
      if (tip && tip.height > 0) return tip.height;
    }
    const h = await explorer.fetchHeight(signal);
    return h.height;
  }

  async function checkTransaction(
    signedTx: SignedTransaction,
    signal?: AbortSignal
  ): Promise<ZcTxCheckResult> {
    if (sourceMode.value === "hergmes" && stream.getRelay()) {
      return stream.checkTransaction(signedTx, signal);
    }
    return { ok: true, txId: signedTx.id ?? "" };
  }

  async function submitFallback(
    signedTx: SignedTransaction,
    signal?: AbortSignal
  ): Promise<string> {
    if (sourceMode.value === "hergmes" && stream.getRelay()) {
      try {
        return await stream.submitTransaction(signedTx, signal);
      } catch {
        // Fall through to Explorer submit
      }
    }
    return explorer.submitTransaction(signedTx, signal);
  }

  async function refreshCoinbases(force = false) {
    if (!isMainnet.value) return;
    if (coinbasesLoading.value && !force) return;

    const lenderKeys = buildLenderKeyInfoList(wallet.allAddresses);
    if (lenderKeys.length === 0) {
      coinbases.value = [];
      coinbasesError.value = null;
      return;
    }

    const currentHeight = snapshot.value?.height || zc.height || 0;
    if (currentHeight <= 0) return;

    coinbasesLoading.value = true;
    try {
      const walletTrees = new Set(
        buildLenderKeyInfoList(wallet.allAddresses).map((k) => `0008cd${k.pubKeyHex}`)
      );
      const found = await scanCoinbasesForLenderKeys({
        lenderKeys,
        currentHeight,
        walletP2pkTrees: walletTrees,
        hergmesStream: sourceMode.value === "hergmes" ? stream : null,
        explorer
      });
      coinbases.value = found;
      coinbasesError.value = null;
      lastCoinbaseScanAt = Date.now();
    } catch (err) {
      coinbasesError.value =
        err instanceof Error ? err.message : "Failed to scan miner-reward coinbase boxes.";
    } finally {
      coinbasesLoading.value = false;
    }
  }

  async function refreshFeeHistory(days?: 7 | 14 | 30, force = false) {
    if (!isMainnet.value) return;
    const targetDays = days ?? feeHistoryDays.value;
    feeHistoryDays.value = targetDays;

    const existing = feeHistory.value;
    if (
      !force &&
      existing &&
      existing.windowDays === targetDays &&
      existing.txFeesComplete &&
      Date.now() - existing.fetchedAt < FEE_HISTORY_CACHE_TTL_MS
    ) {
      return;
    }

    if (feeHistoryAbort) {
      feeHistoryAbort.abort();
      feeHistoryAbort = null;
    }
    const ctrl = new AbortController();
    feeHistoryAbort = ctrl;

    feeHistoryLoading.value = true;
    feeHistoryError.value = null;
    try {
      const report = await loadLithosFeeHistory({
        explorer,
        windowDays: targetDays,
        blockFeeCache,
        signal: ctrl.signal,
        onUpdate(partial) {
          if (!ctrl.signal.aborted) {
            feeHistory.value = partial;
          }
        }
      });
      if (!ctrl.signal.aborted) {
        feeHistory.value = report;
      }
    } catch (err) {
      if (!ctrl.signal.aborted) {
        feeHistoryError.value =
          err instanceof Error ? err.message : "Failed to load Lithos settlement & fee history.";
      }
    } finally {
      if (feeHistoryAbort === ctrl) {
        feeHistoryAbort = null;
        feeHistoryLoading.value = false;
      }
    }
  }

  function setFeeHistoryDays(days: 7 | 14 | 30) {
    if (feeHistoryDays.value === days && feeHistory.value?.windowDays === days) return;
    void refreshFeeHistory(days, true);
  }

  function setSourceMode(mode: LithosSourceMode) {
    sourceMode.value = mode;
    try {
      localStorage.setItem(LITHOS_SOURCE_KEY, mode);
    } catch {
      // ignore
    }
    configureFeed();
    void refreshSnapshot(true);
  }

  function setExplorerUrl(url: string) {
    explorer.setEndpoint(url);
    explorerUrl.value = explorer.getEndpoint();
    try {
      localStorage.setItem(LITHOS_EXPLORER_KEY, explorerUrl.value);
    } catch {
      // ignore
    }
    void refreshSnapshot(true);
  }

  function configureFeed() {
    if (pollTimer !== null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
    if (unsubStream) {
      unsubStream();
      unsubStream = null;
    }
    if (subscribers === 0 || !isMainnet.value) {
      stream.stop();
      return;
    }

    if (sourceMode.value === "hergmes") {
      attachHergmesIfNeeded();
      unsubStream = stream.onUpdate(() => {
        const st = stream.getState();
        streamPhase.value = st.phase;
        if (st.phase === "live" && st.tip) {
          void refreshSnapshot(false);
        }
      });
      // Periodic Explorer retiring-hold sync watchdog
      pollTimer = window.setInterval(() => {
        void refreshSnapshot(false);
      }, EXPLORER_POLL_MS);
    } else {
      stream.stop();
      streamPhase.value = "idle";
      pollTimer = window.setInterval(() => {
        void refreshSnapshot(false);
      }, EXPLORER_POLL_MS);
    }
  }

  function start() {
    subscribers += 1;
    if (subscribers > 1) return;

    configureFeed();
    void refreshSnapshot(true);
  }

  function stop() {
    subscribers = Math.max(0, subscribers - 1);
    if (subscribers > 0) return;
    if (pollTimer !== null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
    if (unsubStream) {
      unsubStream();
      unsubStream = null;
    }
    if (feeHistoryAbort) {
      feeHistoryAbort.abort();
      feeHistoryAbort = null;
    }
    stream.stop();
  }

  // Re-attach when ZC's shared Hergmes relay becomes available or changes
  watch(
    () => zc.hergmesRelay,
    () => {
      if (subscribers > 0 && sourceMode.value === "hergmes") {
        configureFeed();
      }
    }
  );

  // Refresh coinbases when wallet connects or address list updates
  watch(
    [() => wallet.connected, () => wallet.allAddresses.length],
    () => {
      if (subscribers > 0) {
        void refreshCoinbases(true);
      }
    }
  );

  // ─── Derived Selectors ────────────────────────────────────────────────────

  const fullExclusionMap = computed<ReadonlyMap<string, ExclusionEntry>>(() => {
    return snapshot.value?.excludedKeys ?? new Map();
  });

  const evaluatedWalletKeys = computed<EvaluatedWalletKey[]>(() => {
    if (!wallet.connected || !snapshot.value) return [];
    return evaluateWalletLenderKeys(
      {
        changeAddress: wallet.changeAddress ?? "",
        usedAddresses: wallet.usedAddresses,
        unusedAddresses: wallet.unusedAddresses
      },
      fullExclusionMap.value,
      Network.Mainnet
    );
  });

  const walletErgNano = computed<bigint>(() => {
    const found = wallet.balance.find((a) => a.tokenId === ERG_TOKEN_ID);
    return found ? found.amount : 0n;
  });

  const walletLitRaw = computed<bigint>(() => {
    const found = wallet.balance.find((a) => a.tokenId.toLowerCase() === LITHOS_LIT_TOKEN_ID);
    return found ? found.amount : 0n;
  });

  const claimableCoinbases = computed(() =>
    coinbases.value.filter((c) => c.matured && c.ownedByWallet)
  );

  const lockedCoinbases = computed(() => coinbases.value.filter((c) => !c.matured));

  const claimableCount = computed(() => claimableCoinbases.value.length);

  const claimableNetNanoErg = computed<bigint>(() =>
    claimableCoinbases.value.reduce((acc, c) => acc + c.netNanoErg, 0n)
  );

  const trackedPositions = computed<LithosTrackedPosition[]>(() => {
    const snap = snapshot.value;
    const allKeys = buildLenderKeyInfoList(wallet.allAddresses);

    const pendingQueueByHash = new Map(
      (snap?.pendingQueue ?? []).map((q) => [q.lenderKeyHash, q])
    );
    const confirmedQueueByHash = new Map(
      (snap?.confirmedQueue ?? []).map((q) => [q.lenderKeyHash, q])
    );
    const pendingCollatByHash = new Map(
      (snap?.pendingCollateral ?? []).map((c) => [c.lenderKeyHash, c])
    );
    const confirmedCollatByHash = new Map(
      (snap?.confirmedCollateral ?? []).map((c) => [c.lenderKeyHash, c])
    );
    const posByHash = new Map(
      [...(snap?.confirmedUnspentPos ?? []), ...(snap?.retiringPos50Blocks ?? [])].map((p) => [
        p.retiredKeyHash,
        p
      ])
    );
    const coinbasesByHash = new Map<string, LithosCoinbaseBox[]>();
    for (const cb of coinbases.value) {
      const list = coinbasesByHash.get(cb.lenderKeyHash) ?? [];
      list.push(cb);
      coinbasesByHash.set(cb.lenderKeyHash, list);
    }

    const head = snap?.tipEmission.head ?? 0n;
    const height = snap?.height ?? 0;
    const out: LithosTrackedPosition[] = [];

    for (const key of allKeys) {
      const pq = pendingQueueByHash.get(key.keyHash) ?? null;
      const cq = confirmedQueueByHash.get(key.keyHash) ?? null;
      const pc = pendingCollatByHash.get(key.keyHash) ?? null;
      const cc = confirmedCollatByHash.get(key.keyHash) ?? null;
      const pos = posByHash.get(key.keyHash) ?? null;
      const cbs = coinbasesByHash.get(key.keyHash) ?? [];

      // Only show keys that currently have an active, queued, retiring, or coinbase footprint
      if (!pq && !cq && !pc && !cc && !pos && cbs.length === 0) continue;

      let stage: LithosPositionStage = "queued";
      if (cbs.some((c) => c.matured)) stage = "coinbase_claimable";
      else if (cbs.length > 0) stage = "coinbase_locked";
      else if (pos) stage = "retiring";
      else if (cc) stage = "active";
      else if (pc) stage = "mempool_active";
      else if (cq) stage = "queued";
      else stage = "mempool_join";

      const qBox = cq ?? pq;
      const positionsAhead =
        qBox && qBox.position >= head ? Number(qBox.position - head) : null;
      const ageBlocks =
        cc && height > 0 ? Math.max(0, height - cc.box.creationHeight) : null;

      out.push({
        keyHash: key.keyHash,
        lenderAddress: key.address,
        pubKeyHex: key.pubKeyHex,
        rewardAddress: key.rewardAddress,
        stage,
        ownedByWallet: true,
        queueBox: qBox,
        collateralBox: cc ?? pc,
        posBox: pos,
        coinbases: cbs,
        positionsAhead,
        ageBlocks
      });
    }

    const order: Record<LithosPositionStage, number> = {
      coinbase_claimable: 0,
      coinbase_locked: 1,
      retiring: 2,
      active: 3,
      mempool_active: 4,
      queued: 5,
      mempool_join: 6
    };
    out.sort((a, b) => order[a.stage] - order[b.stage]);
    return out;
  });

  return {
    isMainnet,
    sourceMode,
    explorerUrl,
    streamPhase,
    loading,
    refreshing,
    error,
    snapshot,
    coinbases,
    coinbasesLoading,
    coinbasesError,
    feeHistoryDays,
    feeHistory,
    feeHistoryLoading,
    feeHistoryError,
    fullExclusionMap,
    evaluatedWalletKeys,
    walletErgNano,
    walletLitRaw,
    claimableCoinbases,
    lockedCoinbases,
    claimableCount,
    claimableNetNanoErg,
    trackedPositions,
    start,
    stop,
    refreshSnapshot,
    refreshCoinbases,
    refreshFeeHistory,
    setFeeHistoryDays,
    scanStrictForJoin,
    getAuthoritativeHeight,
    checkTransaction,
    submitFallback,
    setSourceMode,
    setExplorerUrl
  };
});

if (import.meta.hot) {
  import.meta.hot.accept(acceptHMRUpdate(useLithosStore, import.meta.hot));
}
