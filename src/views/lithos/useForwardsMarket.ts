import { ErgoAddress } from "@fleet-sdk/core";
import { Relay } from "@hergmes/sdk";
import type { BoxView, SubscriptionState } from "@hergmes/sdk";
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

export function useForwardsMarket(enabled: MaybeRefOrGetter<boolean>) {
  const zc = useZcStore();
  const accumulatorState = shallowRef<SubscriptionState>();
  const offerState = shallowRef<SubscriptionState>();
  const positionState = shallowRef<SubscriptionState>();
  const relay = shallowRef<Relay>();
  const height = shallowRef<number>();
  const headerTipDifficulty = shallowRef<{ epoch: number; difficulty: bigint; height: number } | null>(
    null
  );
  let stop: (() => void) | undefined;

  onMounted(() => {
    stop = watch(
      [() => toValue(enabled), () => zc.hergmesUrl, () => zc.hergmesRelay, () => zc.dataSource],
      ([isEnabled, configured, shared, source], _, onCleanup) => {
        // The app validates the shared relay's network before publishing it.
        if (!isEnabled || (source === "hergmes" && !shared)) return;
        const url = isValidHergmesUrl(configured) ? configured : DEFAULT_MAINNET_HERGMES_URL;
        const active = shared ?? new Relay(url);
        relay.value = active;
        height.value = active.tip?.height;

        let disposed = false;
        let fetchedHeaderEpoch: number | null = null;
        let headerAbort: AbortController | null = null;

        const syncTipHeaderDifficulty = (tipHeight: number | undefined) => {
          if (!tipHeight) return;
          const targetEpoch = epochOf(tipHeight);
          if (fetchedHeaderEpoch === targetEpoch && headerTipDifficulty.value?.epoch === targetEpoch) {
            return;
          }
          fetchedHeaderEpoch = targetEpoch;
          headerAbort?.abort();
          const ac = new AbortController();
          headerAbort = ac;
          void active.rest
            .headers({ limit: 1, signal: ac.signal })
            .then((page) => {
              if (disposed || ac.signal.aborted) return;
              const top = page.items[0];
              const diffStr = top?.difficulty != null ? String(top.difficulty).trim() : "";
              if (top && /^\d+$/.test(diffStr)) {
                const diff = BigInt(diffStr);
                if (diff > 0n) {
                  headerTipDifficulty.value = {
                    epoch: epochOf(top.height),
                    difficulty: diff,
                    height: top.height
                  };
                }
              }
            })
            .catch(() => {
              if (!ac.signal.aborted && fetchedHeaderEpoch === targetEpoch) {
                fetchedHeaderEpoch = null;
              }
            });
        };

        if (active.tip?.height) {
          syncTipHeaderDifficulty(active.tip.height);
        }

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
        const stopTip = active.onTip((tip) => {
          height.value = tip.height;
          syncTipHeaderDifficulty(tip.height);
        });
        onCleanup(() => {
          disposed = true;
          headerAbort?.abort();
          stopTip();
          listeners.forEach((remove) => remove());
          subs.forEach(([subscription, target]) => {
            subscription.close();
            target.value = undefined;
          });
          if (!shared) active.close();
          height.value = undefined;
          headerTipDifficulty.value = null;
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
  const live = computed(() => offerLive.value && accumulatorLive.value && positionLive.value);

  const lastRecordedDifficulty = computed(() =>
    accumulator.value ? recordedDifficulty(accumulator.value, accumulator.value.lastEpoch) : null
  );

  /**
   * Live current-epoch difficulty: uses the chain tip header when available for the current epoch,
   * otherwise falls back to the latest epoch recorded in the accumulator.
   */
  const currentDifficulty = computed(() => {
    const tip = headerTipDifficulty.value;
    const tipEpoch = height.value ? epochOf(height.value) : null;
    if (tip && (tipEpoch === null || tip.epoch >= tipEpoch)) {
      return tip.difficulty;
    }
    return lastRecordedDifficulty.value ?? tip?.difficulty ?? null;
  });

  const currentDifficultyFromHeader = computed(() => {
    const tip = headerTipDifficulty.value;
    const tipEpoch = height.value ? epochOf(height.value) : null;
    return !!tip && (tipEpoch === null || tip.epoch >= tipEpoch);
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
    live,
    height,
    relay,
    issue,
    headerTipDifficulty,
    lastRecordedDifficulty,
    currentDifficulty,
    currentDifficultyFromHeader
  };
}
