import { Network, SignedTransaction } from "@fleet-sdk/common";
import { acceptHMRUpdate, defineStore } from "pinia";
import { computed, ref, shallowRef, watch } from "vue";
import { useWalletStore } from "./walletStore";
import { useZcStore } from "./zcStore";
import { ERG_TOKEN_ID } from "@/constants";
import {
  assembleLithosMarketFromHergmes,
  assertLithosJoinContext,
  assertSameLithosTip,
  buildLenderKeyInfoList,
  DEFAULT_LITHOS_EXPLORER_URL,
  EvaluatedWalletKey,
  evaluateWalletLenderKeys,
  ExclusionEntry,
  LITHOS_BLOCKS_PER_DAY,
  LITHOS_LIT_TOKEN_ID,
  LITHOS_RETIRING_HOLD_BLOCKS,
  LITHOS_SETTLED_BID_WINDOW_DAYS,
  LithosBlockFeeInfo,
  LithosCoinbaseBox,
  LithosCollateralBox,
  LithosConflictError,
  LithosExplorerClient,
  LithosFeeHistoryReport,
  LithosHergmesStream,
  LithosMarketSnapshot,
  LithosProofOfSpendBox,
  LithosQueueBox,
  LithosScanError,
  LithosTipChangedError,
  loadLithosFeeHistory,
  OFFICIAL_LITHOS_EXPLORER_URL,
  scanCoinbasesForLenderKeys,
  scanLithosMarketViaExplorer,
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
const MAX_REFRESH_DELAY_MS = 5 * 60_000;
const FEE_HISTORY_CACHE_TTL_MS = 5 * 60_000;
const FEE_HISTORY_RETRY_MS = 20_000;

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
  const marketBook = shallowRef<LithosMarketSnapshot | null>(null);
  const marketStale = ref(false);

  const coinbases = shallowRef<LithosCoinbaseBox[]>([]);
  const coinbasesLoading = ref<boolean>(false);
  const coinbasesError = ref<string | null>(null);

  const feeHistoryDays = ref<7 | 14 | 30>(7);
  const feeHistory = shallowRef<LithosFeeHistoryReport | null>(null);
  const feeHistoryLoading = ref<boolean>(false);
  const feeHistoryError = ref<string | null>(null);
  const verifiedRetirementHistory = shallowRef<Pick<LithosMarketSnapshot, "height" | "blockId" | "retiringPos50Blocks"> | null>(null);

  const snapshot = computed<LithosMarketSnapshot | null>(() => {
    const book = marketBook.value;
    if (!book) return null;
    const count = feeHistory.value?.recentLithosBlocks ?? 0;
    // Cached retirements are review hints. The executor gets its own complete live scan.
    const verified = verifiedRetirementHistory.value;
    const cachedProofs = verified && verified.height >= book.height && verified.blockId !== book.blockId
      ? []
      : verified?.retiringPos50Blocks ?? [];
    const retiring = new Map(book.retiringPos50Blocks.map((pos) => [pos.box.boxId, pos]));
    const excludedKeys = new Map(book.excludedKeys);
    for (const pos of [...cachedProofs, ...(feeHistory.value?.recentRetirementProofs ?? [])]) {
      if (pos.minedHeight > book.height || pos.minedHeight < book.height - LITHOS_RETIRING_HOLD_BLOCKS) continue;
      retiring.set(pos.box.boxId, pos);
      if (!excludedKeys.has(pos.retiredKeyHash)) {
        excludedKeys.set(pos.retiredKeyHash, {
          keyHash: pos.retiredKeyHash,
          reason: "pos_retiring_50blk",
          detail: `Recently retired at block #${pos.minedHeight}`
        });
      }
    }
    return {
      ...book,
      retiringPos50Blocks: Array.from(retiring.values()),
      excludedKeys,
      measuredBlocksPerDay: count > 0 ? count / LITHOS_SETTLED_BID_WINDOW_DAYS : null,
      recentBlocksCount: count,
      recentBlocksWindow: LITHOS_SETTLED_BID_WINDOW_DAYS * LITHOS_BLOCKS_PER_DAY
    };
  });

  const isMainnet = computed(() => getNetworkType() === Network.Mainnet);

  let subscribers = 0;
  let unsubStream: (() => void) | null = null;
  let marketTimer: number | undefined;
  let marketRead: AbortController | null = null;
  let marketPollDelay = EXPLORER_POLL_MS;
  let lastCoinbaseAttemptAt = 0;
  let lastCoinbaseBlockId: string | undefined;
  let coinbaseRead: AbortController | null = null;
  let feeHistoryTimer: number | undefined;
  let feeHistoryRetryDelay = FEE_HISTORY_RETRY_MS;
  let feeHistoryRead: { controller: AbortController; days: 7 | 14 | 30 } | null = null;
  let activeSafetyScans = 0;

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

  function marketUnavailable(message: string) {
    error.value = message;
    marketStale.value = marketBook.value !== null;
    loading.value = false;
  }

  function publishMarket(next: LithosMarketSnapshot, force: boolean) {
    if (next.pinsValid && !next.completenessOk && marketBook.value?.completenessOk) {
      marketUnavailable(next.completenessError || "Waiting for a complete market update.");
      return;
    }
    marketBook.value = next;
    marketStale.value = false;
    error.value = null;
    loading.value = false;
    if (wallet.connected) void refreshCoinbases(force);
  }

  function updateHergmesMarket(force = false) {
    try {
      const state = stream.getState();
      streamPhase.value = state.phase;
      if (state.phase !== "live" || !state.tip) {
        if (marketBook.value || state.phase === "rejected" || state.phase === "disconnected") {
          marketUnavailable(state.error?.message || "Waiting for Hergmes to reconnect.");
        }
        return;
      }
      publishMarket(assembleLithosMarketFromHergmes(state), force);
    } catch (err) {
      marketUnavailable(err instanceof Error ? err.message : "Failed to load the Lithos book.");
    }
  }

  async function refreshSnapshot(force = false) {
    if (!isMainnet.value) {
      marketUnavailable("Lithos Collateral Market is currently configured for Mainnet only.");
      return;
    }
    if (sourceMode.value === "hergmes") {
      try {
        attachHergmesIfNeeded();
        updateHergmesMarket(force);
      } catch (err) {
        marketUnavailable(err instanceof Error ? err.message : "Could not connect to Hergmes.");
      }
      return;
    }
    if (marketRead) return;

    window.clearTimeout(marketTimer);
    const controller = new AbortController();
    marketRead = controller;
    refreshing.value = true;
    try {
      const next = await scanLithosMarketViaExplorer(explorer, controller.signal);
      if (controller.signal.aborted) return;
      publishMarket(next, force);
      marketPollDelay = EXPLORER_POLL_MS;
    } catch (err) {
      if (controller.signal.aborted) return;
      marketUnavailable(err instanceof Error ? err.message : "Failed to load the Lithos book.");
      marketPollDelay = Math.min(marketPollDelay * 2, MAX_REFRESH_DELAY_MS);
    } finally {
      if (marketRead === controller) {
        marketRead = null;
        refreshing.value = false;
        if (subscribers > 0 && sourceMode.value === "explorer") {
          marketTimer = window.setTimeout(() => void refreshSnapshot(), marketPollDelay);
        }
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
    const mode = sourceMode.value;
    const safetyExplorer = new LithosExplorerClient(explorer.getEndpoint());
    const options = {
      rateWindowBlocks: LITHOS_RETIRING_HOLD_BLOCKS + 10,
      strictJoinSafety: true,
      signal
    };
    async function scan() {
      signal?.throwIfAborted();
      if (mode === "explorer") return scanLithosViaExplorerOnly(safetyExplorer, options);

      attachHergmesIfNeeded();
      const ready = await stream.waitUntilLive(12_000, signal);
      const next = await scanLithosViaHergmesAndExplorer(ready, safetyExplorer, options);
      const current = stream.getState();
      if (current.phase !== "live" || !current.tip) {
        throw new LithosScanError("Hergmes left live sync during the Join check. Retry once it reconnects.");
      }
      assertSameLithosTip(next, { height: current.tip.height, blockId: current.tip.headerId.toLowerCase() });
      return next;
    }
    activeSafetyScans++;
    stopFeeHistoryReads();
    try {
      const verified = await scan().catch((err) => {
        if (!(err instanceof LithosTipChangedError) || signal?.aborted) throw err;
        return scan();
      });
      verifiedRetirementHistory.value = {
        height: verified.height,
        blockId: verified.blockId,
        retiringPos50Blocks: verified.retiringPos50Blocks
      };
      return verified;
    } finally {
      activeSafetyScans--;
      if (activeSafetyScans === 0) scheduleFeeHistory(FEE_HISTORY_RETRY_MS);
    }
  }

  async function getAuthoritativeHeight(signal?: AbortSignal): Promise<number> {
    if (sourceMode.value === "hergmes") {
      const state = stream.getState();
      if (state.phase === "live" && state.tip && state.tip.height > 0) return state.tip.height;
    }
    const h = await explorer.fetchHeight(signal);
    return h.height;
  }

  async function getAuthoritativeJoinTip(
    reviewed: LithosMarketSnapshot,
    lenderKeyHash: string,
    signal?: AbortSignal
  ) {
    signal?.throwIfAborted();
    if (reviewed.sourceMode === "explorer" && sourceMode.value === "explorer") {
      return explorer.fetchHeight(signal);
    }
    if (reviewed.sourceMode !== "hergmes+explorer" || sourceMode.value !== "hergmes") {
      throw new LithosConflictError("The data source changed during Join. Review the updated quote.");
    }
    const state = stream.getState();
    if (state.phase !== "live" || !state.tip) {
      throw new LithosScanError("Hergmes disconnected during the Join safety check.");
    }
    const tip = { height: state.tip.height, blockId: state.tip.headerId.toLowerCase() };
    if (tip.height === reviewed.height && tip.blockId === reviewed.blockId) {
      // The strict history remains valid at this block. Check pending changes separately.
      assertLithosJoinContext(reviewed, assembleLithosMarketFromHergmes(state), lenderKeyHash);
    }
    return tip;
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
    const lenderKeys = wallet.connected ? buildLenderKeyInfoList(wallet.allAddresses) : [];
    if (lenderKeys.length === 0) {
      coinbaseRead?.abort();
      coinbaseRead = null;
      coinbases.value = [];
      coinbasesError.value = null;
      coinbasesLoading.value = false;
      lastCoinbaseBlockId = undefined;
      return;
    }

    const currentHeight = marketBook.value?.height || zc.height || 0;
    if (currentHeight <= 0) return;
    const blockId = marketBook.value?.blockId;
    if (!force && (
      coinbaseRead ||
      (blockId && lastCoinbaseBlockId === blockId) ||
      Date.now() - lastCoinbaseAttemptAt < COINBASE_REFRESH_MIN_MS
    )) return;

    coinbaseRead?.abort();
    const controller = new AbortController();
    coinbaseRead = controller;
    lastCoinbaseAttemptAt = Date.now();
    coinbasesLoading.value = true;
    try {
      const walletTrees = new Set(lenderKeys.map((k) => `0008cd${k.pubKeyHex}`));
      const found = await scanCoinbasesForLenderKeys({
        lenderKeys,
        currentHeight,
        walletP2pkTrees: walletTrees,
        hergmesStream: sourceMode.value === "hergmes" ? stream : null,
        explorer,
        signal: controller.signal
      });
      if (controller.signal.aborted) return;
      coinbases.value = found;
      coinbasesError.value = null;
      lastCoinbaseBlockId = blockId;
    } catch (err) {
      if (controller.signal.aborted) return;
      coinbasesError.value =
        err instanceof Error ? err.message : "Failed to scan miner-reward coinbase boxes.";
    } finally {
      if (coinbaseRead === controller) {
        coinbaseRead = null;
        coinbasesLoading.value = false;
      }
    }
  }

  function scheduleFeeHistory(delay: number) {
    window.clearTimeout(feeHistoryTimer);
    if (subscribers > 0) {
      feeHistoryTimer = window.setTimeout(() => void refreshFeeHistory(undefined, !!feeHistoryError.value), delay);
    }
  }

  function stopFeeHistoryReads() {
    window.clearTimeout(feeHistoryTimer);
    feeHistoryRead?.controller.abort();
    feeHistoryRead = null;
    feeHistoryLoading.value = false;
  }

  async function refreshFeeHistory(days?: 7 | 14 | 30, force = false) {
    if (!isMainnet.value || activeSafetyScans > 0) return;
    const targetDays = days ?? feeHistoryDays.value;
    feeHistoryDays.value = targetDays;
    if (feeHistoryRead?.days === targetDays) return;
    if (feeHistoryRead) stopFeeHistoryReads();

    const existing = feeHistory.value;
    const age = existing ? Date.now() - existing.fetchedAt : Infinity;
    if (
      !force &&
      existing &&
      existing.windowDays === targetDays &&
      existing.txFeesComplete &&
      age < FEE_HISTORY_CACHE_TTL_MS
    ) {
      scheduleFeeHistory(FEE_HISTORY_CACHE_TTL_MS - age);
      return;
    }

    window.clearTimeout(feeHistoryTimer);
    const ctrl = new AbortController();
    feeHistoryRead = { controller: ctrl, days: targetDays };

    feeHistoryLoading.value = true;
    feeHistoryError.value = null;
    let nextRefreshDelay = FEE_HISTORY_CACHE_TTL_MS;
    try {
      const report = await loadLithosFeeHistory({
        explorer,
        windowDays: targetDays,
        blockFeeCache,
        signal: ctrl.signal,
        onUpdate(partial) {
          if (!ctrl.signal.aborted && (!existing?.txFeesComplete || existing.windowDays !== targetDays)) {
            feeHistory.value = partial;
          }
        }
      });
      if (!ctrl.signal.aborted) {
        feeHistory.value = report;
        feeHistoryRetryDelay = FEE_HISTORY_RETRY_MS;
      }
    } catch (err) {
      if (!ctrl.signal.aborted) {
        feeHistoryError.value =
          err instanceof Error ? err.message : "Failed to load Lithos settlement & fee history.";
        nextRefreshDelay = feeHistoryRetryDelay;
        feeHistoryRetryDelay = Math.min(feeHistoryRetryDelay * 2, MAX_REFRESH_DELAY_MS);
      }
    } finally {
      if (feeHistoryRead?.controller === ctrl) {
        feeHistoryRead = null;
        feeHistoryLoading.value = false;
        scheduleFeeHistory(nextRefreshDelay);
      }
    }
  }

  function setFeeHistoryDays(days: 7 | 14 | 30) {
    if (feeHistoryDays.value === days && feeHistory.value?.windowDays === days) return;
    void refreshFeeHistory(days, true);
  }

  function setSourceMode(mode: LithosSourceMode) {
    if (sourceMode.value === mode) return;
    sourceMode.value = mode;
    try {
      localStorage.setItem(LITHOS_SOURCE_KEY, mode);
    } catch {
      // ignore
    }
    configureFeed();
  }

  function setExplorerUrl(url: string) {
    explorer.setEndpoint(url);
    if (explorerUrl.value === explorer.getEndpoint()) return;
    explorerUrl.value = explorer.getEndpoint();
    try {
      localStorage.setItem(LITHOS_EXPLORER_KEY, explorerUrl.value);
    } catch {
      // ignore
    }
    stopFeeHistoryReads();
    coinbaseRead?.abort();
    coinbaseRead = null;
    coinbasesLoading.value = false;
    lastCoinbaseBlockId = undefined;
    if (sourceMode.value === "explorer") configureFeed();
    if (subscribers > 0) void refreshFeeHistory(undefined, true);
  }

  function stopMarketReads() {
    window.clearTimeout(marketTimer);
    marketRead?.abort();
    marketRead = null;
    refreshing.value = false;
    unsubStream?.();
    unsubStream = null;
  }

  function configureFeed() {
    stopMarketReads();
    marketPollDelay = EXPLORER_POLL_MS;
    marketStale.value = marketBook.value !== null;
    if (subscribers === 0) return;
    if (sourceMode.value === "hergmes") {
      unsubStream = stream.onUpdate(() => {
        updateHergmesMarket();
      });
    } else {
      stream.stop();
      streamPhase.value = "idle";
    }
    void refreshSnapshot();
  }

  function start() {
    subscribers += 1;
    if (subscribers > 1) return;

    configureFeed();
    void refreshFeeHistory();
  }

  function stop() {
    subscribers = Math.max(0, subscribers - 1);
    if (subscribers > 0) return;
    stopMarketReads();
    marketStale.value = marketBook.value !== null;
    stopFeeHistoryReads();
    coinbaseRead?.abort();
    coinbaseRead = null;
    coinbasesLoading.value = false;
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
    [() => wallet.connected, () => wallet.allAddresses.join("\n")],
    () => {
      coinbases.value = [];
      lastCoinbaseBlockId = undefined;
      if (subscribers > 0) void refreshCoinbases(true);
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
    marketStale,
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
    getAuthoritativeJoinTip,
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
