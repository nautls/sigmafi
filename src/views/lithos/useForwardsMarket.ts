import { ErgoAddress } from "@fleet-sdk/core";
import { checkpoint, Relay } from "@hergmes/sdk";
import type { BlockRef, BoxView, Checkpoint, Key, Subscription, SubscriptionState } from "@hergmes/sdk";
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

const offerKey: Key = { address: ErgoAddress.fromErgoTree(DF_TREES.offer).toString() };
const positionKey: Key = { address: ErgoAddress.fromErgoTree(DF_TREES.position).toString() };
const accumulatorKey: Key = { tokenId: DF_ACCUMULATOR_NFT };

const MAX_EPOCH_CACHE = 8;
const epochEndsCache = new Map<string, DifficultyHeader[]>();
const subscriptionCheckpoints = new Map<string, Checkpoint>();

function checkpointKey(active: Relay, slot: "accumulator" | "offer" | "position"): string {
  return `${active.rest.root.toString()}::${slot}`;
}

function subscribeWithResume(
  active: Relay,
  slot: "accumulator" | "offer" | "position",
  key: Key,
  target: { value: SubscriptionState | undefined }
) {
  const cpKey = checkpointKey(active, slot);
  const saved = subscriptionCheckpoints.get(cpKey);
  const subscription: Subscription =
    "address" in key
      ? active.subscribe(key, saved ? { resume: saved } : undefined)
      : active.subscribe(key, saved ? { resume: saved } : undefined);
  const remove = subscription.subscribe((state) => {
    target.value = state;
  });
  return () => {
    const cp = checkpoint(subscription.state);
    if (cp) subscriptionCheckpoints.set(cpKey, cp);
    remove();
    subscription.close();
    target.value = undefined;
  };
}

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

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("Aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface ForwardsMarketOptions {
  projectNext?: boolean;
  trackAccumulator?: MaybeRefOrGetter<boolean>;
}

export function useForwardsMarket(
  enabled: MaybeRefOrGetter<boolean>,
  options: boolean | ForwardsMarketOptions = false
) {
  const projectNext = typeof options === "boolean" ? options : (options.projectNext ?? false);
  const trackAccumulatorOption: MaybeRefOrGetter<boolean> =
    typeof options === "boolean" ? true : (options.trackAccumulator ?? true);

  const zc = useZcStore();
  const accumulatorState = shallowRef<SubscriptionState>();
  const offerState = shallowRef<SubscriptionState>();
  const positionState = shallowRef<SubscriptionState>();
  const relay = shallowRef<Relay>();
  const relayError = shallowRef("");
  const tip = shallowRef<BlockRef>();
  const height = computed(() => tip.value?.height);
  const header = shallowRef<DifficultyHeader>();
  const nextDifficulty = shallowRef<NextDifficulty | null>(null);
  const estimating = shallowRef(false);
  const stops: (() => void)[] = [];

  // Only the market view projects next-epoch difficulty; portfolio never reads headers or GraphQL.
  if (projectNext) {
    watch([relay, tip, () => zc.graphqlUrl], async ([active, block, url], previous, cleanup) => {
      if (!active || !block) {
        header.value = undefined;
        nextDifficulty.value = null;
        estimating.value = false;
        return;
      }
      const [lastRelay, lastBlock] = previous;
      const epoch = epochOf(block.height);
      const reorg =
        lastBlock != null &&
        block.height <= lastBlock.height &&
        block.headerId !== lastBlock.headerId;
      if (active !== lastRelay || reorg) {
        header.value = undefined;
        nextDifficulty.value = null;
        if (url) epochEndsCache.delete(`${url}\n${epoch}`);
      } else if (nextDifficulty.value && nextDifficulty.value.epoch !== epoch + 1) {
        nextDifficulty.value = null;
      }

      const abort = new AbortController();
      const request = withTimeoutSignal(abort.signal, 15_000);
      cleanup(() => abort.abort());
      estimating.value = nextDifficulty.value === null;
      try {
        let top: Awaited<ReturnType<Relay["rest"]["headers"]>>["items"][number] | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
          const { items } = await active.rest.headers({ limit: 1, signal: request.signal });
          if (request.signal.aborted) return;
          const candidate = items[0];
          if (
            candidate?.height === block.height &&
            (!block.headerId || candidate.id === block.headerId)
          ) {
            top = candidate;
            break;
          }
          if (attempt === 0) await waitAbortable(800, request.signal);
        }
        if (!top || request.signal.aborted) return;
        const difficulty = String(top.difficulty).trim();
        if (!/^\d{1,19}$/.test(difficulty) || BigInt(difficulty) <= 0n) return;
        const current = {
          height: block.height,
          timestamp: Number(top.timestamp),
          difficulty: BigInt(difficulty)
        };
        header.value = current;
        if (!url || !Number.isSafeInteger(current.timestamp)) return;
        const cacheKey = `${url}\n${epoch}`;
        let ends = epochEndsCache.get(cacheKey);
        if (!ends) {
          ends = await readEpochEnds(url, epoch, request.signal);
          if (request.signal.aborted) return;
          epochEndsCache.set(cacheKey, ends);
          if (epochEndsCache.size > MAX_EPOCH_CACHE) {
            const oldest = epochEndsCache.keys().next().value;
            if (oldest !== undefined) epochEndsCache.delete(oldest);
          }
        }
        const estimated = estimateNextDifficulty(ends, current);
        if (estimated) nextDifficulty.value = estimated;
      } catch {
        // Retry on the next tip. Neither header source gates subscriptions or settlement.
      } finally {
        request.cleanup();
        if (!abort.signal.aborted) estimating.value = false;
      }
    });
  }

  // Avoid tearing down shared-relay subscriptions when only the configured URL changes.
  const standaloneUrl = computed(() =>
    zc.dataSource === "hergmes"
      ? ""
      : isValidHergmesUrl(zc.hergmesUrl)
        ? zc.hergmesUrl
        : DEFAULT_MAINNET_HERGMES_URL
  );

  let stopAccumulator: (() => void) | undefined;
  const closeAccumulator = () => {
    stopAccumulator?.();
    stopAccumulator = undefined;
  };

  onMounted(() => {
    stops.push(
      watch(
        [() => toValue(enabled), standaloneUrl, () => zc.hergmesRelay, () => zc.dataSource],
        ([isEnabled, fallbackUrl, shared, source], _, onCleanup) => {
          relayError.value = "";
          // The app validates the shared relay's network before publishing it.
          if (!isEnabled || (source === "hergmes" && !shared)) return;

          let cancelled = false;
          let ownedRelay: Relay | undefined;
          const cleanups: (() => void)[] = [];

          const attach = (active: Relay) => {
            if (cancelled) return;
            relay.value = active;
            tip.value = active.tip;
            cleanups.push(
              subscribeWithResume(active, "offer", offerKey, offerState),
              subscribeWithResume(active, "position", positionKey, positionState),
              active.onTip((block) => (tip.value = block))
            );
          };

          if (shared) {
            attach(shared);
          } else {
            const candidate = new Relay(fallbackUrl);
            ownedRelay = candidate;
            const abort = new AbortController();
            const request = withTimeoutSignal(abort.signal, 15_000);
            cleanups.push(() => {
              abort.abort();
              request.cleanup();
            });
            void (async () => {
              try {
                const status = await candidate.rest.status({ signal: request.signal });
                if (cancelled) return;
                const net = String(status.network ?? "").trim().toLowerCase();
                if (net !== "mainnet") {
                  relayError.value = `Hergmes relay is on ${net || "unknown"}, expected mainnet.`;
                  candidate.close();
                  ownedRelay = undefined;
                  return;
                }
                attach(candidate);
              } catch {
                if (cancelled) return;
                relayError.value = "Hergmes relay is unreachable.";
                candidate.close();
                ownedRelay = undefined;
              } finally {
                request.cleanup();
              }
            })();
          }

          onCleanup(() => {
            cancelled = true;
            closeAccumulator();
            cleanups.forEach((fn) => fn());
            tip.value = undefined;
            relay.value = undefined;
            ownedRelay?.close();
          });
        },
        { immediate: true }
      )
    );

    stops.push(
      watch(
        [relay, () => toValue(trackAccumulatorOption)],
        ([active, shouldTrack], _, onCleanup) => {
          closeAccumulator();
          if (!active || !shouldTrack) return;
          stopAccumulator = subscribeWithResume(
            active,
            "accumulator",
            accumulatorKey,
            accumulatorState
          );
          onCleanup(closeAccumulator);
        },
        { immediate: true }
      )
    );
  });

  onUnmounted(() => {
    stops.forEach((stop) => stop());
    stops.length = 0;
  });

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
    if (relayError.value) return relayError.value;
    if (!relay.value && zc.dataSource === "hergmes" && zc.streamError)
      return zc.streamError.message;
    if (accumulatorLive.value && !accumulator.value)
      return "The relay did not return a valid difficulty accumulator.";
    const unavailable = [accumulatorState.value, offerState.value, positionState.value].find(
      (state) =>
        state?.phase === "waiting" || state?.phase === "rejected" || state?.phase === "disconnected"
    );
    return unavailable
      ? unavailable.error?.message || "Hergmes market data is temporarily unavailable."
      : "";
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
