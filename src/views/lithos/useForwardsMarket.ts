import { ErgoAddress } from "@fleet-sdk/core";
import { Relay } from "@hergmes/sdk";
import type { BlockRef, BoxView, SubscriptionState } from "@hergmes/sdk";
import { computed, onMounted, onUnmounted, shallowRef, toValue, watch } from "vue";
import type { MaybeRefOrGetter } from "vue";
import { mapHergmesLithosBox } from "@/services/lithos/client";
import { DF_ACCUMULATOR_NFT, DF_TREES } from "@/services/lithos/forwardContracts";
import {
  epochOf,
  readForwardAccumulator,
  readForwardOffer,
  readForwardPosition,
  recordedDifficulty
} from "@/services/lithos/forwards";
import {
  type DifficultyHeader,
  estimateNextDifficulty,
  type NextDifficulty,
  readEpochEnds
} from "@/services/lithos/nextDifficulty";
import { withTimeoutSignal } from "@/services/zc/chainClient";
import { DEFAULT_MAINNET_HERGMES_URL, isValidHergmesUrl } from "@/services/zcApi";
import { useZcStore } from "@/stories";

const offerKey = { address: ErgoAddress.fromErgoTree(DF_TREES.offer).toString() };
const positionKey = { address: ErgoAddress.fromErgoTree(DF_TREES.position).toString() };

function marketRows<T>(
  boxes: BoxView | undefined,
  read: (box: ReturnType<typeof mapHergmesLithosBox>) => T | null
) {
  if (!boxes) return [];
  const confirmed = new Set(boxes.confirmed.map(({ boxId }) => boxId));
  return boxes.spendable.flatMap((raw) => {
    const value = read(mapHergmesLithosBox(raw));
    return value ? [{ value, pending: !confirmed.has(raw.boxId) }] : [];
  });
}

export function useForwardsMarket(enabled: MaybeRefOrGetter<boolean>, projectNext = false) {
  const zc = useZcStore();
  const accumulatorState = shallowRef<SubscriptionState>();
  const offerState = shallowRef<SubscriptionState>();
  const positionState = shallowRef<SubscriptionState>();
  const relay = shallowRef<Relay>();
  const tip = shallowRef<BlockRef>();
  const height = computed(() => tip.value?.height);
  const header = shallowRef<DifficultyHeader>();
  const nextDifficulty = shallowRef<NextDifficulty | null>(null);
  const estimating = shallowRef(false);
  let stop: (() => void) | undefined;

  // The portfolio only needs difficulty once per epoch. The market refreshes the
  // projection on every tip, including a replacement block at the same height.
  let cached: { url: string; epoch: number; ends: DifficultyHeader[] } | undefined;
  watch([relay, tip, () => zc.graphqlUrl], async ([active, block, url], previous, cleanup) => {
    nextDifficulty.value = null;
    estimating.value = false;
    if (!active || !block) {
      header.value = undefined;
      cached = undefined;
      return;
    }
    const [lastRelay, lastBlock] = previous;
    const epoch = epochOf(block.height);
    if (
      active !== lastRelay ||
      (lastBlock && block.height <= lastBlock.height && block.headerId !== lastBlock.headerId)
    ) {
      cached = undefined;
      header.value = undefined;
    }
    if (!projectNext && header.value && epochOf(header.value.height) === epoch) return;
    const abort = new AbortController();
    const request = withTimeoutSignal(abort.signal, 15_000);
    cleanup(() => abort.abort());
    estimating.value = projectNext;
    try {
      const { items } = await active.rest.headers({ limit: 1, signal: request.signal });
      const top = items[0];
      if (
        request.signal.aborted ||
        top?.height !== block.height ||
        (block.headerId && top.id !== block.headerId)
      )
        return;
      const difficulty = String(top.difficulty).trim();
      if (!/^\d{1,19}$/.test(difficulty) || BigInt(difficulty) <= 0n) return;
      const current = {
        height: block.height,
        timestamp: Number(top.timestamp),
        difficulty: BigInt(difficulty)
      };
      header.value = current;
      if (!projectNext || !url || !Number.isSafeInteger(current.timestamp)) return;
      if (!cached || cached.epoch !== epoch || cached.url !== url) {
        const ends = await readEpochEnds(url, epoch, request.signal);
        if (request.signal.aborted) return;
        cached = { url, epoch, ends };
      }
      nextDifficulty.value = estimateNextDifficulty(cached.ends, current);
      if (!nextDifficulty.value) cached = undefined;
    } catch {
      // Retry on the next tip. Neither header source gates subscriptions or settlement.
    } finally {
      request.cleanup();
      if (!abort.signal.aborted) estimating.value = false;
    }
  });

  onMounted(() => {
    stop = watch(
      [() => toValue(enabled), () => zc.hergmesUrl, () => zc.hergmesRelay, () => zc.dataSource],
      ([isEnabled, configured, shared, source], _, onCleanup) => {
        // The app validates the shared relay's network before publishing it.
        if (!isEnabled || (source === "hergmes" && !shared)) return;
        const url = isValidHergmesUrl(configured) ? configured : DEFAULT_MAINNET_HERGMES_URL;
        const active = shared ?? new Relay(url);
        relay.value = active;
        tip.value = active.tip;

        const subs = [
          [active.subscribe({ tokenId: DF_ACCUMULATOR_NFT }), accumulatorState],
          [active.subscribe(offerKey), offerState],
          [active.subscribe(positionKey), positionState]
        ] as const;
        const listeners = subs.map(([subscription, target]) =>
          subscription.subscribe((state) => {
            target.value = state;
          })
        );
        const stopTip = active.onTip((block) => (tip.value = block));
        onCleanup(() => {
          stopTip();
          listeners.forEach((remove) => remove());
          subs.forEach(([subscription, target]) => {
            subscription.close();
            target.value = undefined;
          });
          if (!shared) active.close();
          tip.value = undefined;
          relay.value = undefined;
        });
      },
      { immediate: true }
    );
  });
  onUnmounted(() => stop?.());

  const accumulator = computed(() => {
    const confirmed = accumulatorState.value?.boxes?.confirmed;
    return confirmed?.length === 1
      ? readForwardAccumulator(mapHergmesLithosBox(confirmed[0]))
      : null;
  });
  const offers = computed(() => marketRows(offerState.value?.boxes, readForwardOffer));
  const positions = computed(() => marketRows(positionState.value?.boxes, readForwardPosition));
  const offerLive = computed(() => offerState.value?.phase === "live");
  const accumulatorLive = computed(() => accumulatorState.value?.phase === "live");
  const positionLive = computed(() => positionState.value?.phase === "live");

  // A delayed record from an earlier epoch must not be quoted as current.
  const currentDifficulty = computed(() => {
    if (!height.value) return null;
    const epoch = epochOf(height.value);
    if (header.value && epochOf(header.value.height) === epoch) return header.value.difficulty;
    return accumulator.value ? recordedDifficulty(accumulator.value, epoch) : null;
  });

  const issue = computed(() => {
    if (!relay.value && zc.dataSource === "hergmes" && zc.streamError)
      return zc.streamError.message;
    if (accumulatorLive.value && !accumulator.value)
      return "The relay did not return a valid difficulty accumulator.";
    const unavailable = [accumulatorState.value, offerState.value, positionState.value].find(
      (state) =>
        state?.phase === "waiting" || state?.phase === "rejected" || state?.phase === "disconnected"
    );
    return unavailable ? "Hergmes market data is temporarily unavailable." : "";
  });

  return {
    accumulator,
    accumulatorLive,
    offers,
    offerLive,
    positions,
    positionLive,
    height,
    relay,
    issue,
    nextDifficulty,
    estimating,
    currentDifficulty
  };
}
