import { Network } from "@fleet-sdk/core";
import { computed, ref, watch } from "vue";
import { forwardSignerTrees } from "@/services/lithos/forwardWallet";
import {
  epochOf,
  fillIssue,
  forwardPositionProgress,
  lastFillHeight
} from "@/services/lithos/forwards";
import { useWalletStore } from "@/stories";
import { getNetworkType } from "@/utils";
import { useForwardsMarket } from "@/views/lithos/useForwardsMarket";

// Share one wallet-filtered snapshot between the portfolio tab and its detail panel.
export function usePortfolioFutures() {
  const mainnet = getNetworkType() === Network.Mainnet;
  const wallet = useWalletStore();
  const trackAccumulator = ref(false);
  const market = useForwardsMarket(() => mainnet && wallet.connected, {
    projectNext: false,
    trackAccumulator
  });
  const { positions, positionLive, offers, offerLive, height, accumulator } = market;
  const owned = computed(() => forwardSignerTrees(wallet.allAddresses));
  const currentEpoch = computed(() => (height.value === undefined ? null : epochOf(height.value)));

  const myPositions = computed(() =>
    positions.value.flatMap(({ value: position, pending }) => {
      const { terms, longTree, shortTree } = position;
      const long = owned.value.has(longTree);
      const short = owned.value.has(shortTree);
      if (!long && !short) return [];
      const progress = forwardPositionProgress(
        terms,
        accumulator.value,
        currentEpoch.value,
        pending
      );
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

  // Only subscribe to the accumulator once the wallet actually holds a forward position.
  watch(
    () => myPositions.value.length > 0,
    (hasPositions) => {
      trackAccumulator.value = hasPositions;
    },
    { immediate: true }
  );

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

  const count = computed(() =>
    positionLive.value && offerLive.value ? myPositions.value.length + myOffers.value.length : null
  );
  return { mainnet, market, myPositions, myOffers, count };
}
