import { assertSameLithosTip, LithosExplorerClient } from "./client";
import { isCollateralBox, isQueueBox } from "./codec";
import {
  LITHOS_COLLATERAL_TOKEN_ID,
  LITHOS_LIT_DECIMALS,
  LITHOS_LIT_TOKEN_ID,
  LITHOS_QUEUE_TOKEN_ID
} from "./contracts";
import { ERG_DECIMALS } from "@/constants";
import { withTimeoutSignal } from "@/services/zc/chainClient";
import { getSelectedExplorerEndpoint } from "@/utils/explorerUtils";

const LITHOS_STATS_URL = "https://lithosprotocol.org/api/v1/stats";

interface LithosPrices {
  status?: string;
  prices?: { ergUsd?: number | null };
  lit?: { priceUsd?: number | null };
}

function valueInUsd(amount: bigint, decimals: number, price?: number | null): number | null {
  if (amount === 0n) return 0;
  if (typeof price !== "number" || !Number.isFinite(price) || price <= 0) return null;
  return (Number(amount) / 10 ** decimals) * price;
}

async function fetchConfirmedBalances(explorer: LithosExplorerClient, signal: AbortSignal) {
  const before = await explorer.fetchHeight(signal);
  const [queue, collateral] = await Promise.all([
    explorer.fetchUnspentByTokenIdExhaustive(LITHOS_QUEUE_TOKEN_ID, signal),
    explorer.fetchUnspentByTokenIdExhaustive(LITHOS_COLLATERAL_TOKEN_ID, signal)
  ]);
  assertSameLithosTip(before, await explorer.fetchHeight(signal));

  let nanoErg = 0n;
  let rawLit = 0n;
  for (const box of [...queue.filter(isQueueBox), ...collateral.filter(isCollateralBox)]) {
    nanoErg += box.value;
    rawLit += box.assets.find((asset) => asset.tokenId === LITHOS_LIT_TOKEN_ID)?.amount ?? 0n;
  }
  return { nanoErg, rawLit };
}

async function fetchPrices(signal: AbortSignal): Promise<LithosPrices | null> {
  const response = await fetch(LITHOS_STATS_URL, { signal });
  return response.ok ? response.json() : null;
}

export async function fetchLithosLiquidityUsd(signal: AbortSignal): Promise<number | null> {
  const explorer = new LithosExplorerClient(getSelectedExplorerEndpoint("lithos") || undefined);
  const request = withTimeoutSignal(signal, 15_000);
  try {
    const [prices, balances] = await Promise.allSettled([
      fetchPrices(request.signal),
      fetchConfirmedBalances(explorer, request.signal)
    ]);
    if (prices.status !== "fulfilled" || balances.status !== "fulfilled") return null;
    const stats = prices.value;
    if (!stats || stats.status === "unavailable") return null;

    const ergUsd = valueInUsd(balances.value.nanoErg, ERG_DECIMALS, stats.prices?.ergUsd);
    const litUsd = valueInUsd(balances.value.rawLit, LITHOS_LIT_DECIMALS, stats.lit?.priceUsd);
    if (ergUsd === null || litUsd === null) return null;

    const total = ergUsd + litUsd;
    return Number.isFinite(total) ? total : null;
  } finally {
    request.cleanup();
  }
}
