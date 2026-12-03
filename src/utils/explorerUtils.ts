import { Network } from "@fleet-sdk/core";
import { ref } from "vue";
import { getNetworkType } from "./otherUtils";
import { ERG_TOKEN_ID } from "@/constants";

type ExplorerSection = "sigmafi" | "lithos";

const OFFICIAL_EXPLORER = "https://explorer.ergoplatform.com/";
const TESTNET_EXPLORER = "https://testnet.ergoplatform.com/";
const ERGOSCAN = "https://ergoscan.me/";
const EXPLORER_KEYS = {
  sigmafi: "sigmafi.zc.explorerUrl",
  lithos: "sigmafi.lithos.explorerUrl"
};

function defaultExplorerHome(): string {
  try {
    return getNetworkType() === Network.Testnet ? TESTNET_EXPLORER : ERGOSCAN;
  } catch {
    return ERGOSCAN;
  }
}

function readExplorerEndpoint(section: ExplorerSection): string {
  try {
    return localStorage.getItem(EXPLORER_KEYS[section])?.trim() ?? "";
  } catch {
    return "";
  }
}

const selectedEndpoints = {
  sigmafi: ref(readExplorerEndpoint("sigmafi")),
  lithos: ref(readExplorerEndpoint("lithos"))
};

export function getSelectedExplorerEndpoint(section: ExplorerSection): string {
  return selectedEndpoints[section].value;
}

export function setSelectedExplorerEndpoint(section: ExplorerSection, endpoint: string): void {
  const clean = endpoint.trim();
  selectedEndpoints[section].value = clean;
  try {
    if (clean) localStorage.setItem(EXPLORER_KEYS[section], clean);
    else localStorage.removeItem(EXPLORER_KEYS[section]);
  } catch {
    // Keep the selection for this session when storage is unavailable.
  }
}

export function explorerHomeUrl(section: ExplorerSection = "sigmafi"): string {
  // Match Lithos's store fallback chain: explicit Lithos selection -> SigmaFi selection -> default ErgoScan.
  const endpoint =
    section === "lithos"
      ? getSelectedExplorerEndpoint("lithos") || getSelectedExplorerEndpoint("sigmafi")
      : getSelectedExplorerEndpoint(section);
  if (!endpoint) return defaultExplorerHome();

  try {
    const url = new URL(endpoint);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
      return defaultExplorerHome();
    }
    switch (url.hostname.toLowerCase()) {
      case "api.ergoscan.me":
      case "ergoscan.me":
        return ERGOSCAN;
      case "api.ergoplatform.com":
      case "explorer.ergoplatform.com":
        return OFFICIAL_EXPLORER;
      case "api-testnet.ergoplatform.com":
      case "testnet.ergoplatform.com":
        return TESTNET_EXPLORER;
    }
    const path = url.pathname.replace(/\/+$/, "").replace(/\/(?:api\/)?v\d+$|\/api$/, "");
    return `${url.origin}${path}/`;
  } catch {
    return defaultExplorerHome();
  }
}

export function tokenUrlFor(tokenId?: string, section: ExplorerSection = "sigmafi") {
  if (!tokenId || tokenId === ERG_TOKEN_ID) return;

  const base = explorerHomeUrl(section);
  const path = base === ERGOSCAN ? "token" : "en/token";
  return new URL(`${path}/${encodeURIComponent(tokenId)}`, base).href;
}

export function addressUrlFor(address?: string, section: ExplorerSection = "sigmafi") {
  if (!address) return;

  const base = explorerHomeUrl(section);
  const path = base === ERGOSCAN ? "address" : "en/addresses";
  return new URL(`${path}/${encodeURIComponent(address)}`, base).href;
}

export function explorerTxUrl(txId: string, section: ExplorerSection = "sigmafi"): string {
  const base = explorerHomeUrl(section);
  const path = base === ERGOSCAN ? "tx" : "en/transactions";
  return new URL(`${path}/${encodeURIComponent(txId)}`, base).href;
}

export function boxUrlFor(boxId: string, txId: string, section: ExplorerSection): string {
  const base = explorerHomeUrl(section);
  if (base === ERGOSCAN) return new URL(`box/${encodeURIComponent(boxId)}`, base).href;
  // The official explorer shows outputs on the transaction page.
  return txId ? explorerTxUrl(txId, section) : base;
}
