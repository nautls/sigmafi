/**
 * SECURITY AUDIT BOUNDARY: Lithos chain transport layer (Hergmes live + Explorer API v1).
 *
 * Key safety properties:
 * 1. BigInt-safe JSON parsing (`parseBigIntSafeJson`) quotes raw integer fields before
 *    `JSON.parse` so `Long.MAX`-scale queue/collateral token amounts never round.
 * 2. Explorer paging strictly uses `limit = 100` (official Explorer rejects > 100 with 400)
 *    and NEVER caps unspent scans at a fixed page count (§4.4 Rule 1).
 * 3. Historical gate-box paging auto-detects descending (ErgoScan) vs ascending (Official
 *    Explorer) ordering so the 50-block retiring hold and live block rate `L` always cover
 *    the newest blocks without scanning thousands of older emission-box transitions.
 * 4. Hergmes tracks the 4 exact protocol keys (`GUARD_ADDRESS`, `GATE_ADDRESS`,
 *    `COLLATERAL_ADDRESS`, `CONFIG_NFT`) because Hergmes rejects `tokenId` queries for
 *    tokens with supply > 100 (`422 supply_too_large`).
 */
import type { Box, SignedTransaction } from "@fleet-sdk/common";
import {
  BlockRef,
  PendingTx,
  Phase,
  Relay,
  RelayError,
  Subscription,
  SubscriptionError,
  SubscriptionState
} from "@hergmes/sdk";
import type { ChainAsset, ChainBox } from "../zc/boxes";
import { withTimeoutSignal, ZcTxCheckResult } from "../zc/chainClient";
import {
  LITHOS_COLLATERAL_ADDRESS,
  LITHOS_COLLATERAL_TOKEN_ID,
  LITHOS_CONFIG_NFT,
  LITHOS_EMISSION_NFT,
  LITHOS_GATE_ADDRESS,
  LITHOS_GUARD_ADDRESS,
  LITHOS_MINER_FEE_ERGO_TREE,
  LITHOS_QUEUE_TOKEN_ID
} from "./contracts";

export const EXPLORER_MAX_PAGE_SIZE = 100;
export const DEFAULT_LITHOS_EXPLORER_URL = "https://api.ergoscan.me/v1";
export const OFFICIAL_LITHOS_EXPLORER_URL = "https://api.ergoplatform.com/api/v1";
const REQUEST_TIMEOUT_MS = 15_000;
const HERGMES_REST_PAGE_SIZE = 1000;

// ─── Typed Error Classes ─────────────────────────────────────────────────────

export class LithosScanError extends Error {
  readonly status: number;
  readonly causeDetail?: unknown;

  constructor(message: string, status = 0, causeDetail?: unknown) {
    super(message);
    this.name = "LithosScanError";
    this.status = status;
    this.causeDetail = causeDetail;
  }
}

export class LithosPinMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LithosPinMismatchError";
  }
}

export class LithosConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LithosConflictError";
  }
}

export class LithosRefusalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LithosRefusalError";
  }
}

export class LithosInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LithosInvariantError";
  }
}

// ─── Raw Explorer Shapes & BigInt-Safe Parser ────────────────────────────────

interface ExplorerRawAsset {
  tokenId: string;
  amount: string | number;
}

type ExplorerRawRegister = string | { serializedValue?: string } | null | undefined;

interface ExplorerRawBox {
  boxId: string;
  transactionId?: string | null;
  outputTransactionId?: string | null;
  blockId?: string | null;
  value: string | number;
  index?: number | null;
  outputIndex?: number | null;
  creationHeight?: number | null;
  outputCreatedAt?: number | null;
  settlementHeight?: number | null;
  outputSettledAt?: number | null;
  ergoTree?: string | null;
  assets?: ExplorerRawAsset[] | null;
  additionalRegisters?: Record<string, ExplorerRawRegister> | null;
  spentTransactionId?: string | null;
}

interface ExplorerRawBlockListItem {
  id?: string | null;
  height?: number | null;
  timestamp?: number | null;
  feeNano?: string | number | null;
}

interface ExplorerRawBlockTx {
  outputs?: { value?: string | number | null; ergoTree?: string | null }[] | null;
}

interface ExplorerRawBlockDetail {
  id?: string | null;
  height?: number | null;
  timestamp?: number | null;
  feeNano?: string | number | null;
  block?: {
    header?: {
      id?: string | null;
      height?: number | null;
      timestamp?: number | null;
    } | null;
    blockTransactions?: ExplorerRawBlockTx[] | null;
    transactions?: ExplorerRawBlockTx[] | null;
  } | null;
}

export interface LithosExplorerBoxWithBlock {
  readonly box: ChainBox;
  readonly blockId: string;
}

export interface LithosBlockFeeInfo {
  readonly blockId: string;
  readonly height: number;
  readonly timestampMs: number;
  readonly feeNano: bigint;
}

export interface LithosTipBlockSummary {
  readonly height: number;
  readonly blockId: string;
  readonly timestampMs: number;
}

interface ExplorerRawMempoolInput {
  boxId?: string;
  id?: string;
  transactionId?: string | null;
  outputTransactionId?: string | null;
  value?: string | number | null;
  index?: number | null;
  outputIndex?: number | null;
  creationHeight?: number | null;
  outputCreatedAt?: number | null;
  ergoTree?: string | null;
  assets?: ExplorerRawAsset[] | null;
  additionalRegisters?: Record<string, ExplorerRawRegister> | null;
}

interface ExplorerRawMempoolTx {
  id?: string;
  transactionId?: string;
  inputs?: ExplorerRawMempoolInput[] | null;
  outputs?: ExplorerRawBox[] | null;
}

interface ExplorerPage<T> {
  items?: T[] | null;
  total?: number | null;
}

interface ExplorerInfo {
  height?: number | null;
  fullHeight?: number | null;
  lastBlockId?: string | null;
  blockId?: string | null;
}

export interface LithosMempoolTx {
  readonly txId: string;
  readonly inputBoxIds: readonly string[];
  readonly inputBoxes: readonly ChainBox[];
  readonly outputs: readonly ChainBox[];
}

export interface LithosChainHeight {
  readonly height: number;
  readonly blockId: string;
}

export class LithosTipChangedError extends LithosConflictError {
  constructor(message: string) {
    super(message);
    this.name = "LithosTipChangedError";
  }
}

export function assertSameLithosTip(before: LithosChainHeight, after: LithosChainHeight): void {
  if (!/^[0-9a-f]{64}$/.test(before.blockId) || !/^[0-9a-f]{64}$/.test(after.blockId)) {
    throw new LithosScanError("Could not verify the chain tip block ID.");
  }
  if (before.height !== after.height || before.blockId !== after.blockId) {
    throw new LithosTipChangedError(
      `Chain tip changed or sources disagree (#${before.height} ${before.blockId.slice(0, 8)} to #${after.height} ${after.blockId.slice(0, 8)}). Retry the scan.`
    );
  }
}

/**
 * Quotes raw JSON integer literals for nanoERG and token amount fields before
 * `JSON.parse` so values near `Long.MAX` (`9223372036854775807`) never lose precision.
 */
export function parseBigIntSafeJson<T>(text: string): T {
  const safe = text.replace(
    /"(value|amount|emissionAmount|nanoErgs|feeNano)"\s*:\s*(-?\d+)/g,
    '"$1":"$2"'
  );
  return JSON.parse(safe) as T;
}

function normalizeExplorerUrl(raw: string): string {
  const clean = raw.trim().replace(/\/+$/, "");
  if (!clean) return DEFAULT_LITHOS_EXPLORER_URL;
  try {
    const parsed = new URL(clean);
    const p = parsed.pathname.replace(/\/+$/, "");
    if (!p) {
      if (parsed.hostname.includes("ergoscan")) return `${parsed.origin}/v1`;
      return `${parsed.origin}/api/v1`;
    }
    return `${parsed.origin}${p}`;
  } catch {
    return clean;
  }
}

function mapRegisters(
  raw: Record<string, ExplorerRawRegister> | null | undefined
): Record<string, string> {
  const regs: Record<string, string> = {};
  if (!raw) return regs;
  for (const [k, v] of Object.entries(raw)) {
    const hexVal = typeof v === "string" ? v : v?.serializedValue;
    if (typeof hexVal === "string" && hexVal.length > 0) regs[k] = hexVal.toLowerCase();
  }
  return regs;
}

function mapExplorerBox(raw: ExplorerRawBox): ChainBox {
  if (!raw.boxId) {
    throw new LithosScanError("Unparseable box from Explorer: missing boxId.", 502, raw);
  }
  const assets: ChainAsset[] = (raw.assets ?? []).map((a) => ({
    tokenId: String(a.tokenId).toLowerCase(),
    amount: BigInt(String(a.amount))
  }));
  const txId = raw.outputTransactionId || raw.transactionId || "";
  const created = Number(raw.outputCreatedAt ?? raw.creationHeight ?? 0);
  const settled = Number(raw.outputSettledAt ?? raw.settlementHeight ?? created);
  return {
    boxId: String(raw.boxId).toLowerCase(),
    transactionId: String(txId).toLowerCase(),
    value: BigInt(String(raw.value ?? "0")),
    index: Number(raw.outputIndex ?? raw.index ?? 0),
    creationHeight: created,
    settlementHeight: settled,
    ergoTree: String(raw.ergoTree ?? "").toLowerCase(),
    assets,
    additionalRegisters: mapRegisters(raw.additionalRegisters),
    spentTransactionId: raw.spentTransactionId
      ? String(raw.spentTransactionId).toLowerCase()
      : null,
    spendingHeight: null
  };
}

function mapExplorerMempoolTx(raw: ExplorerRawMempoolTx): LithosMempoolTx {
  const txId = String(raw.id || raw.transactionId || "").toLowerCase();
  if (!txId) {
    throw new LithosScanError("Unparseable mempool tx from Explorer: missing id.", 502, raw);
  }
  const inputBoxIds: string[] = [];
  const inputBoxes: ChainBox[] = [];
  for (const inp of raw.inputs ?? []) {
    const id = String(inp.boxId || inp.id || "").toLowerCase();
    if (!id) continue;
    inputBoxIds.push(id);
    if (typeof inp.ergoTree === "string" && inp.ergoTree.length > 0) {
      inputBoxes.push(
        mapExplorerBox({
          boxId: id,
          transactionId: inp.outputTransactionId || inp.transactionId,
          value: inp.value ?? "0",
          index: inp.outputIndex ?? inp.index ?? 0,
          creationHeight: inp.outputCreatedAt ?? inp.creationHeight ?? 0,
          ergoTree: inp.ergoTree,
          assets: inp.assets,
          additionalRegisters: inp.additionalRegisters
        })
      );
    }
  }
  const outputs: ChainBox[] = (raw.outputs ?? [])
    .map((o, idx) =>
      mapExplorerBox({
        ...o,
        transactionId: o.transactionId || txId,
        index: o.index ?? idx
      })
    )
    .sort((a, b) => a.index - b.index);

  return { txId, inputBoxIds, inputBoxes, outputs };
}

export function mapHergmesLithosBox(
  raw: Box<bigint | string> & { readonly inclusionHeight?: number }
): ChainBox {
  const assets: ChainAsset[] = (raw.assets ?? []).map((a) => ({
    tokenId: String(a.tokenId).toLowerCase(),
    amount: typeof a.amount === "bigint" ? a.amount : BigInt(String(a.amount))
  }));
  const regs: Record<string, string> = {};
  if (raw.additionalRegisters) {
    for (const [k, v] of Object.entries(raw.additionalRegisters)) {
      if (typeof v === "string" && v.length > 0) regs[k] = v.toLowerCase();
    }
  }
  return {
    boxId: String(raw.boxId).toLowerCase(),
    transactionId: String(raw.transactionId ?? "").toLowerCase(),
    value: typeof raw.value === "bigint" ? raw.value : BigInt(String(raw.value ?? "0")),
    index: Number(raw.index ?? 0),
    creationHeight: Number(raw.creationHeight ?? 0),
    settlementHeight:
      raw.inclusionHeight != null ? Number(raw.inclusionHeight) : Number(raw.creationHeight ?? 0),
    ergoTree: String(raw.ergoTree ?? "").toLowerCase(),
    assets,
    additionalRegisters: regs,
    spentTransactionId: null,
    spendingHeight: null
  };
}

// ─── Explorer API v1 Client (Retiring Hold + Pure-Explorer Fallback) ─────────

export interface LithosHistoricalClient {
  getEndpoint(): string;
  setEndpoint(url: string): void;
  fetchHeight(signal?: AbortSignal): Promise<LithosChainHeight>;
  /**
   * Fetches all gate-address boxes (spent & unspent) created or settled at or above
   * `minHeight`, failing closed on any network/parse error or height drift.
   */
  fetchRecentGateBoxes(
    minHeight: number,
    signal?: AbortSignal
  ): Promise<{ readonly height: number; readonly blockId: string; readonly boxes: readonly ChainBox[] }>;
  /** Gate history for callers already bracketing all reads with their own tip checks. */
  fetchGateHistory(minHeight: number, signal?: AbortSignal): Promise<readonly ChainBox[]>;
  fetchUnspentByTokenIdExhaustive(tokenId: string, signal?: AbortSignal): Promise<ChainBox[]>;
  fetchGuardMempoolTxs(signal?: AbortSignal): Promise<LithosMempoolTx[]>;
  fetchBoxById(boxId: string, signal?: AbortSignal): Promise<ChainBox | null>;
  fetchUnspentByErgoTreeExhaustive(ergoTreeHex: string, signal?: AbortSignal): Promise<ChainBox[]>;
  submitTransaction(signedTx: SignedTransaction, signal?: AbortSignal): Promise<string>;
}

export class LithosExplorerClient implements LithosHistoricalClient {
  private endpoint: string;

  constructor(endpoint = DEFAULT_LITHOS_EXPLORER_URL) {
    this.endpoint = normalizeExplorerUrl(endpoint);
  }

  getEndpoint(): string {
    return this.endpoint;
  }

  setEndpoint(url: string): void {
    this.endpoint = normalizeExplorerUrl(url);
  }

  private async getJson<T>(
    path: string,
    signal?: AbortSignal,
    allowNotFound = false,
    cache?: RequestCache
  ): Promise<T | null> {
    const url = `${this.endpoint}${path}`;
    const timeout = withTimeoutSignal(signal, REQUEST_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        cache,
        signal: timeout.signal
      });
    } catch (err) {
      timeout.cleanup();
      if (signal?.aborted) throw err;
      throw new LithosScanError(
        timeout.didTimeout()
          ? `Explorer API timed out (${this.endpoint})`
          : `Explorer API unreachable (${this.endpoint})`,
        0,
        err
      );
    }
    timeout.cleanup();

    if (res.status === 404 && allowNotFound) return null;

    const text = await res.text();
    if (!res.ok) {
      throw new LithosScanError(
        `Explorer API HTTP ${res.status} on ${path}`,
        res.status,
        text.slice(0, 300)
      );
    }
    if (!text) {
      throw new LithosScanError(`Empty response from Explorer API on ${path}`, 502);
    }
    try {
      return parseBigIntSafeJson<T>(text);
    } catch (err) {
      throw new LithosScanError(`Invalid JSON from Explorer API on ${path}`, 502, err);
    }
  }

  async fetchHeight(signal?: AbortSignal): Promise<LithosChainHeight> {
    const info =
      (await this.getJson<ExplorerInfo>("/info", signal, false, "no-store").catch((err) => {
        if (signal?.aborted || (err instanceof LithosScanError && err.status === 429)) throw err;
        return null;
      })) ??
      (await this.getJson<ExplorerInfo>("/networkState", signal, false, "no-store"));

    const height = Number(info?.height ?? info?.fullHeight ?? 0);
    if (!Number.isInteger(height) || height <= 0) {
      throw new LithosScanError("Explorer API returned an invalid chain height.", 502, info);
    }
    const blockId = String(info?.lastBlockId ?? info?.blockId ?? "").toLowerCase();
    return { height, blockId };
  }

  /**
   * Unbounded pagination to exhaustion (`limit = 100`) per §4.4 Rule 1 & §5.
   * Stops ONLY when a page returns fewer than 100 items.
   */
  async fetchUnspentByTokenIdExhaustive(
    tokenId: string,
    signal?: AbortSignal
  ): Promise<ChainBox[]> {
    const clean = tokenId.trim().toLowerCase();
    const out: ChainBox[] = [];
    const seen = new Set<string>();
    let offset = 0;

    for (;;) {
      const page = await this.getJson<ExplorerPage<ExplorerRawBox>>(
        `/boxes/unspent/byTokenId/${clean}?offset=${offset}&limit=${EXPLORER_MAX_PAGE_SIZE}`,
        signal
      );
      if (!page || !Array.isArray(page.items)) {
        throw new LithosScanError(`Malformed box page for token ${clean}`, 502, page);
      }
      for (const raw of page.items) {
        const box = mapExplorerBox(raw);
        if (!seen.has(box.boxId)) {
          seen.add(box.boxId);
          out.push(box);
        }
      }
      if (page.items.length < EXPLORER_MAX_PAGE_SIZE) break;
      offset += EXPLORER_MAX_PAGE_SIZE;
    }

    return out;
  }

  async fetchUnspentByErgoTreeExhaustive(
    ergoTreeHex: string,
    signal?: AbortSignal
  ): Promise<ChainBox[]> {
    const clean = ergoTreeHex.trim().toLowerCase();
    const out: ChainBox[] = [];
    const seen = new Set<string>();
    let offset = 0;

    for (;;) {
      const page = await this.getJson<ExplorerPage<ExplorerRawBox>>(
        `/boxes/unspent/byErgoTree/${clean}?offset=${offset}&limit=${EXPLORER_MAX_PAGE_SIZE}`,
        signal
      );
      if (!page || !Array.isArray(page.items)) {
        throw new LithosScanError("Malformed unspent-by-ErgoTree response from Explorer.", 502);
      }
      for (const raw of page.items) {
        const box = mapExplorerBox(raw);
        if (!seen.has(box.boxId)) {
          seen.add(box.boxId);
          out.push(box);
        }
      }
      if (page.items.length < EXPLORER_MAX_PAGE_SIZE) break;
      offset += EXPLORER_MAX_PAGE_SIZE;
    }

    return out;
  }

  async fetchGuardMempoolTxs(signal?: AbortSignal): Promise<LithosMempoolTx[]> {
    const out: LithosMempoolTx[] = [];
    const seen = new Set<string>();
    let offset = 0;

    for (;;) {
      const page = await this.getJson<ExplorerPage<ExplorerRawMempoolTx>>(
        `/mempool/transactions/byAddress/${encodeURIComponent(LITHOS_GUARD_ADDRESS)}?offset=${offset}&limit=${EXPLORER_MAX_PAGE_SIZE}`,
        signal
      );
      if (!page || !Array.isArray(page.items)) {
        throw new LithosScanError("Malformed guard mempool page from Explorer.", 502, page);
      }
      for (const raw of page.items) {
        const tx = mapExplorerMempoolTx(raw);
        if (!seen.has(tx.txId)) {
          seen.add(tx.txId);
          out.push(tx);
        }
      }
      if (page.items.length < EXPLORER_MAX_PAGE_SIZE) break;
      offset += EXPLORER_MAX_PAGE_SIZE;
    }

    return out;
  }

  async fetchBoxById(boxId: string, signal?: AbortSignal): Promise<ChainBox | null> {
    const raw = await this.getJson<ExplorerRawBox>(
      `/boxes/${encodeURIComponent(boxId.toLowerCase())}`,
      signal,
      true
    );
    return raw ? mapExplorerBox(raw) : null;
  }

  /**
   * Fetches all gate-address boxes (spent + unspent) with creation/settlement height
   * down to `minHeight` (with a 60-block safety cushion against creationHeight skew).
   *
   * Auto-detects whether the Explorer returns newest-first (ErgoScan) or oldest-first
   * (api.ergoplatform.com) so we always walk strictly from the newest end.
   * Brackets the scan with `heightBefore === heightAfter`.
   */
  async fetchRecentGateBoxes(
    minHeight: number,
    signal?: AbortSignal
  ): Promise<{ readonly height: number; readonly blockId: string; readonly boxes: readonly ChainBox[] }> {
    const hBefore = await this.fetchHeight(signal);
    const boxes = await this.fetchGateHistory(minHeight, signal);
    const hAfter = await this.fetchHeight(signal);
    assertSameLithosTip(hBefore, hAfter);
    return { ...hAfter, boxes };
  }

  async fetchGateHistory(minHeight: number, signal?: AbortSignal): Promise<readonly ChainBox[]> {
    const stopBelow = Math.max(0, minHeight - 60);
    const basePath = `/boxes/byAddress/${encodeURIComponent(LITHOS_GATE_ADDRESS)}`;

    const firstPage = await this.getJson<ExplorerPage<ExplorerRawBox>>(
      `${basePath}?offset=0&limit=${EXPLORER_MAX_PAGE_SIZE}`,
      signal
    );
    if (!firstPage || !Array.isArray(firstPage.items)) {
      throw new LithosScanError("Malformed historical gate-box page from Explorer.", 502);
    }

    const total = Number(firstPage.total ?? firstPage.items.length);
    const collected = new Map<string, ChainBox>();
    const addPage = (rows: readonly ExplorerRawBox[]): number => {
      let maxH = 0;
      for (const r of rows) {
        const b = mapExplorerBox(r);
        collected.set(b.boxId, b);
        const eff = Math.max(b.settlementHeight, b.creationHeight);
        if (eff > maxH) maxH = eff;
      }
      return maxH;
    };

    if (total <= EXPLORER_MAX_PAGE_SIZE || firstPage.items.length < EXPLORER_MAX_PAGE_SIZE) {
      addPage(firstPage.items);
    } else {
      // Probe tail page to detect descending (ErgoScan) vs ascending (api.ergoplatform.com)
      const tailOffset = Math.max(0, total - EXPLORER_MAX_PAGE_SIZE);
      const tailPage = await this.getJson<ExplorerPage<ExplorerRawBox>>(
        `${basePath}?offset=${tailOffset}&limit=${EXPLORER_MAX_PAGE_SIZE}`,
        signal
      );
      if (!tailPage || !Array.isArray(tailPage.items)) {
        throw new LithosScanError("Malformed historical gate tail page from Explorer.", 502);
      }

      const headMaxH = firstPage.items.reduce(
        (m, r) => Math.max(m, Number(r.settlementHeight ?? r.creationHeight ?? 0)),
        0
      );
      const tailMaxH = tailPage.items.reduce(
        (m, r) => Math.max(m, Number(r.settlementHeight ?? r.creationHeight ?? 0)),
        0
      );

      if (headMaxH >= tailMaxH) {
        // Descending order (newest at offset 0 — e.g. ErgoScan)
        let pageMax = addPage(firstPage.items);
        let offset = EXPLORER_MAX_PAGE_SIZE;
        while (pageMax >= stopBelow && offset < total) {
          const page = await this.getJson<ExplorerPage<ExplorerRawBox>>(
            `${basePath}?offset=${offset}&limit=${EXPLORER_MAX_PAGE_SIZE}`,
            signal
          );
          if (!page || !Array.isArray(page.items)) {
            throw new LithosScanError("Malformed historical gate page from Explorer.", 502);
          }
          if (page.items.length === 0) break;
          pageMax = addPage(page.items);
          if (page.items.length < EXPLORER_MAX_PAGE_SIZE) break;
          offset += EXPLORER_MAX_PAGE_SIZE;
        }
      } else {
        // Ascending order (newest at end — e.g. api.ergoplatform.com)
        let pageMax = addPage(tailPage.items);
        let nextEnd = tailOffset;
        while (pageMax >= stopBelow && nextEnd > 0) {
          const nextOffset = Math.max(0, nextEnd - EXPLORER_MAX_PAGE_SIZE);
          const nextLimit = nextEnd - nextOffset;
          const page = await this.getJson<ExplorerPage<ExplorerRawBox>>(
            `${basePath}?offset=${nextOffset}&limit=${nextLimit}`,
            signal
          );
          if (!page || !Array.isArray(page.items)) {
            throw new LithosScanError("Malformed historical gate page from Explorer.", 502);
          }
          if (page.items.length === 0) break;
          pageMax = addPage(page.items);
          nextEnd = nextOffset;
        }
      }
    }

    return Array.from(collected.values());
  }

  /**
   * Fetches the newest block's height, ID, and timestamp for historical analytics charts.
   */
  async fetchTipBlockSummary(signal?: AbortSignal): Promise<LithosTipBlockSummary> {
    const page = await this.getJson<ExplorerPage<ExplorerRawBlockListItem>>(
      "/blocks?offset=0&limit=1",
      signal
    );
    const first = page?.items?.[0];
    if (first && Number(first.height) > 0 && Number(first.timestamp) > 0) {
      return {
        height: Number(first.height),
        blockId: String(first.id ?? "").toLowerCase(),
        timestampMs: Number(first.timestamp)
      };
    }
    const h = await this.fetchHeight(signal);
    return {
      height: h.height,
      blockId: h.blockId,
      timestampMs: Date.now()
    };
  }

  /**
   * Fetches recent boxes (spent + unspent) for any protocol address down to `minHeight`,
   * preserving `blockId` for optional historical settlement analytics. Auto-detects
   * descending (ErgoScan) vs ascending (Official Explorer) page ordering.
   */
  async fetchRecentAddressBoxesWithBlock(
    address: string,
    minHeight: number,
    options?: { readonly maxPages?: number; readonly signal?: AbortSignal }
  ): Promise<LithosExplorerBoxWithBlock[]> {
    const signal = options?.signal;
    const maxPages = Math.max(1, options?.maxPages ?? 30);
    const stopBelow = Math.max(0, minHeight - 60);
    const basePath = `/boxes/byAddress/${encodeURIComponent(address)}`;

    const firstPage = await this.getJson<ExplorerPage<ExplorerRawBox>>(
      `${basePath}?offset=0&limit=${EXPLORER_MAX_PAGE_SIZE}`,
      signal
    );
    if (!firstPage || !Array.isArray(firstPage.items)) {
      throw new LithosScanError(`Malformed address box page for ${address.slice(0, 12)}`, 502);
    }

    const total = Number(firstPage.total ?? firstPage.items.length);
    const collected = new Map<string, LithosExplorerBoxWithBlock>();
    const addPage = (rows: readonly ExplorerRawBox[]): number => {
      let maxH = 0;
      for (const r of rows) {
        const box = mapExplorerBox(r);
        collected.set(box.boxId, {
          box,
          blockId: String(r.blockId ?? "").toLowerCase()
        });
        const eff = Math.max(box.settlementHeight, box.creationHeight);
        if (eff > maxH) maxH = eff;
      }
      return maxH;
    };

    if (total <= EXPLORER_MAX_PAGE_SIZE || firstPage.items.length < EXPLORER_MAX_PAGE_SIZE) {
      addPage(firstPage.items);
      return Array.from(collected.values());
    }

    const tailOffset = Math.max(0, total - EXPLORER_MAX_PAGE_SIZE);
    const tailPage = await this.getJson<ExplorerPage<ExplorerRawBox>>(
      `${basePath}?offset=${tailOffset}&limit=${EXPLORER_MAX_PAGE_SIZE}`,
      signal
    );
    if (!tailPage || !Array.isArray(tailPage.items)) {
      throw new LithosScanError(`Malformed address tail page for ${address.slice(0, 12)}`, 502);
    }

    const headMaxH = firstPage.items.reduce(
      (m, r) => Math.max(m, Number(r.settlementHeight ?? r.creationHeight ?? 0)),
      0
    );
    const tailMaxH = tailPage.items.reduce(
      (m, r) => Math.max(m, Number(r.settlementHeight ?? r.creationHeight ?? 0)),
      0
    );

    let pagesFetched = 1;
    if (headMaxH >= tailMaxH) {
      // Descending (newest first — e.g. ErgoScan)
      let pageMax = addPage(firstPage.items);
      let offset = EXPLORER_MAX_PAGE_SIZE;
      while (pageMax >= stopBelow && offset < total && pagesFetched < maxPages) {
        const page = await this.getJson<ExplorerPage<ExplorerRawBox>>(
          `${basePath}?offset=${offset}&limit=${EXPLORER_MAX_PAGE_SIZE}`,
          signal
        );
        if (!page || !Array.isArray(page.items) || page.items.length === 0) break;
        pageMax = addPage(page.items);
        pagesFetched += 1;
        if (page.items.length < EXPLORER_MAX_PAGE_SIZE) break;
        offset += EXPLORER_MAX_PAGE_SIZE;
      }
    } else {
      // Ascending (newest at tail — e.g. Official Explorer)
      let pageMax = addPage(tailPage.items);
      let nextEnd = tailOffset;
      while (pageMax >= stopBelow && nextEnd > 0 && pagesFetched < maxPages) {
        const nextOffset = Math.max(0, nextEnd - EXPLORER_MAX_PAGE_SIZE);
        const nextLimit = nextEnd - nextOffset;
        const page = await this.getJson<ExplorerPage<ExplorerRawBox>>(
          `${basePath}?offset=${nextOffset}&limit=${nextLimit}`,
          signal
        );
        if (!page || !Array.isArray(page.items) || page.items.length === 0) break;
        pageMax = addPage(page.items);
        pagesFetched += 1;
        nextEnd = nextOffset;
      }
    }

    return Array.from(collected.values());
  }

  /**
   * Fetches one confirmed block's timestamp and total transaction fees (in nanoERG).
   * Reads `feeNano` directly on ErgoScan or sums `LITHOS_MINER_FEE_ERGO_TREE` outputs
   * across block transactions on Official Explorer.
   */
  async fetchBlockFeeInfo(
    blockId: string,
    signal?: AbortSignal
  ): Promise<LithosBlockFeeInfo | null> {
    const clean = blockId.trim().toLowerCase();
    if (!clean) return null;
    const raw = await this.getJson<ExplorerRawBlockDetail>(
      `/blocks/${encodeURIComponent(clean)}`,
      signal,
      true
    );
    if (!raw) return null;

    const header = raw.block?.header;
    const height = Number(raw.height ?? header?.height ?? 0);
    const timestampMs = Number(raw.timestamp ?? header?.timestamp ?? 0);

    let feeNano: bigint;
    if (raw.feeNano != null && String(raw.feeNano).trim() !== "") {
      feeNano = BigInt(String(raw.feeNano));
    } else {
      const feeTree = LITHOS_MINER_FEE_ERGO_TREE.toLowerCase();
      const txs = raw.block?.blockTransactions ?? raw.block?.transactions ?? [];
      let sum = 0n;
      for (const tx of txs) {
        for (const out of tx.outputs ?? []) {
          if ((out.ergoTree ?? "").toLowerCase() === feeTree && out.value != null) {
            sum += BigInt(String(out.value));
          }
        }
      }
      feeNano = sum;
    }

    return {
      blockId: clean,
      height,
      timestampMs,
      feeNano
    };
  }

  async submitTransaction(signedTx: SignedTransaction, signal?: AbortSignal): Promise<string> {
    const url = `${this.endpoint}/mempool/transactions/submit`;
    const timeout = withTimeoutSignal(signal, REQUEST_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json"
        },
        body: JSON.stringify(signedTx),
        signal: timeout.signal
      });
    } catch (err) {
      timeout.cleanup();
      if (signal?.aborted) throw err;
      throw new LithosScanError("Failed to reach Explorer submit endpoint.", 0, err);
    }
    timeout.cleanup();

    const text = await res.text();
    if (!res.ok) {
      throw new LithosScanError(
        `Explorer rejected transaction (HTTP ${res.status}): ${text.slice(0, 300)}`,
        res.status,
        text
      );
    }
    try {
      const parsed = JSON.parse(text) as { id?: string } | string;
      const id = typeof parsed === "string" ? parsed : parsed?.id;
      if (id && /^[0-9a-f]{64}$/i.test(id)) return id.toLowerCase();
    } catch {
      // Fall through to raw string check
    }
    const clean = text.replace(/"/g, "").trim();
    if (/^[0-9a-f]{64}$/i.test(clean)) return clean.toLowerCase();
    throw new LithosScanError(`Unexpected submit response from Explorer: ${text.slice(0, 120)}`, 502);
  }
}

// ─── Hergmes Live Protocol Provider (4 Keys: Guard, Gate, Collateral, Config) ─

export interface LithosHergmesLiveState {
  readonly phase: Phase | "idle";
  readonly tip: BlockRef | null;
  readonly error: SubscriptionError | null;
  readonly guardConfirmed: readonly ChainBox[];
  readonly guardPending: readonly PendingTx[];
  readonly gateConfirmed: readonly ChainBox[];
  readonly gatePending: readonly PendingTx[];
  readonly collateralConfirmed: readonly ChainBox[];
  readonly collateralPending: readonly PendingTx[];
  readonly configConfirmed: readonly ChainBox[];
}

interface LithosSubSlot {
  readonly name: "guard" | "gate" | "collateral" | "config";
  readonly sub: Subscription;
  readonly unsub: () => void;
  state: SubscriptionState;
}

/**
 * Multiplexes Lithos's 4 live protocol subscriptions over an existing shared `@hergmes/sdk`
 * `Relay` (or opens a dedicated `Relay` when SigmaFi V2 is not using Hergmes).
 */
export class LithosHergmesStream {
  private relay: Relay | null = null;
  private ownsRelay = false;
  private endpoint = "";
  private slots: LithosSubSlot[] = [];
  private unsubTip: (() => void) | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly listeners = new Set<() => void>();

  attach(relay: Relay | null, fallbackUrl?: string): void {
    const cleanFallback = (fallbackUrl ?? "").trim();
    if (relay && this.relay === relay && !this.ownsRelay) return;
    if (!relay && this.ownsRelay && this.endpoint === cleanFallback && this.relay) return;

    this.stop();

    if (relay) {
      this.relay = relay;
      this.ownsRelay = false;
      this.endpoint = relay.rest.root.toString();
    } else if (cleanFallback) {
      this.relay = new Relay(cleanFallback);
      this.ownsRelay = true;
      this.endpoint = cleanFallback;
    } else {
      return;
    }

    const r = this.relay;
    this.unsubTip = r.onTip(() => this.scheduleEmit());

    const defs: {
      name: LithosSubSlot["name"];
      sub: Subscription;
    }[] = [
      { name: "guard", sub: r.subscribe({ address: LITHOS_GUARD_ADDRESS }) },
      { name: "gate", sub: r.subscribe({ address: LITHOS_GATE_ADDRESS }) },
      { name: "collateral", sub: r.subscribe({ address: LITHOS_COLLATERAL_ADDRESS }) },
      { name: "config", sub: r.subscribe({ tokenId: LITHOS_CONFIG_NFT }) }
    ];

    this.slots = defs.map(({ name, sub }) => {
      const slot: LithosSubSlot = {
        name,
        sub,
        state: sub.state,
        unsub: () => undefined
      };
      const unsub = sub.subscribe((next) => {
        slot.state = next;
        this.scheduleEmit();
      });
      (slot as { unsub: () => void }).unsub = unsub;
      return slot;
    });
  }

  onUpdate(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private scheduleEmit(): void {
    if (this.debounceTimer !== null) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      for (const fn of this.listeners) {
        try {
          fn();
        } catch {
          // isolate listener errors
        }
      }
    }, 120);
  }

  getRelay(): Relay | null {
    return this.relay;
  }

  getState(): LithosHergmesLiveState {
    if (!this.relay || this.slots.length < 4) {
      return {
        phase: "idle",
        tip: null,
        error: null,
        guardConfirmed: [],
        guardPending: [],
        gateConfirmed: [],
        gatePending: [],
        collateralConfirmed: [],
        collateralPending: [],
        configConfirmed: []
      };
    }

    const byName = new Map(this.slots.map((s) => [s.name, s.state]));
    const guard = byName.get("guard")!;
    const gate = byName.get("gate")!;
    const collat = byName.get("collateral")!;
    const config = byName.get("config")!;
    const all = [guard, gate, collat, config];

    let phase: Phase = "live";
    let error: SubscriptionError | null = null;
    for (const st of all) {
      if (st.error && !error) error = st.error;
      if (st.phase === "rejected") {
        phase = "rejected";
        break;
      }
      if (st.phase === "disconnected") phase = "disconnected";
      else if (st.phase === "waiting" && phase !== "disconnected") phase = "waiting";
      else if (
        (st.phase === "snapshot" || st.phase === "catching_up") &&
        phase === "live"
      ) {
        phase = st.phase;
      }
    }

    const tip = this.relay.tip ?? null;
    if (phase === "live" && !tip) {
      phase = "catching_up";
    }

    return {
      phase,
      tip,
      error,
      guardConfirmed: (guard.boxes?.confirmed ?? []).map(mapHergmesLithosBox),
      guardPending: guard.boxes?.pending ?? [],
      gateConfirmed: (gate.boxes?.confirmed ?? []).map(mapHergmesLithosBox),
      gatePending: gate.boxes?.pending ?? [],
      collateralConfirmed: (collat.boxes?.confirmed ?? []).map(mapHergmesLithosBox),
      collateralPending: collat.boxes?.pending ?? [],
      configConfirmed: (config.boxes?.confirmed ?? []).map(mapHergmesLithosBox)
    };
  }

  async waitUntilLive(timeoutMs = 15_000, signal?: AbortSignal): Promise<LithosHergmesLiveState> {
    const cur = this.getState();
    if (cur.phase === "live" && cur.tip) return cur;
    if (cur.phase === "rejected") {
      throw new LithosScanError(
        cur.error?.message || "Hergmes relay rejected Lithos subscriptions.",
        cur.error?.status ?? 403,
        cur.error
      );
    }

    return new Promise<LithosHergmesLiveState>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        unsub();
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(signal?.reason ?? new Error("Aborted"));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        const latest = this.getState();
        reject(
          new LithosScanError(
            latest.error?.message
              ? `Hergmes timed out syncing Lithos keys (${latest.error.message})`
              : "Hergmes timed out syncing Lithos subscriptions.",
            504
          )
        );
      }, timeoutMs);

      const unsub = this.onUpdate(() => {
        if (settled) return;
        const st = this.getState();
        if (st.phase === "live" && st.tip) {
          settled = true;
          cleanup();
          resolve(st);
        } else if (st.phase === "rejected") {
          settled = true;
          cleanup();
          reject(
            new LithosScanError(
              st.error?.message || "Hergmes relay rejected Lithos subscriptions.",
              st.error?.status ?? 403
            )
          );
        }
      });

      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * Fetches confirmed unspent boxes for any P2S/P2PK address (used for coinbase discovery)
   * via Hergmes REST, paged to exhaustion.
   */
  async fetchUnspentByAddress(address: string, signal?: AbortSignal): Promise<ChainBox[]> {
    if (!this.relay) {
      throw new LithosScanError("Hergmes relay is not connected.");
    }
    const out: ChainBox[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (;;) {
      const page = await this.relay.rest.boxes(
        { address },
        { limit: HERGMES_REST_PAGE_SIZE, ...(cursor ? { cursor } : {}), signal }
      );
      for (const raw of page.items) {
        const mapped = mapHergmesLithosBox(raw);
        if (!seen.has(mapped.boxId)) {
          seen.add(mapped.boxId);
          out.push(mapped);
        }
      }
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    return out;
  }

  async checkTransaction(
    signedTx: SignedTransaction,
    signal?: AbortSignal
  ): Promise<ZcTxCheckResult> {
    if (!this.relay) {
      return { ok: true, txId: signedTx.id ?? "" };
    }
    const timeout = withTimeoutSignal(signal, REQUEST_TIMEOUT_MS);
    try {
      const res = await this.relay.rest.submitTransaction(signedTx, {
        broadcast: false,
        signal: timeout.signal
      });
      return { ok: true, txId: String(res.transactionId).toLowerCase() };
    } catch (err) {
      if (signal?.aborted) throw err;
      if (err instanceof RelayError) {
        return {
          ok: false,
          reason: err.reason || err.code || `http_${err.status}`,
          message: err.message || `Hergmes check failed (HTTP ${err.status})`
        };
      }
      throw new LithosScanError("Hergmes dry-run check failed.", 0, err);
    } finally {
      timeout.cleanup();
    }
  }

  async submitTransaction(signedTx: SignedTransaction, signal?: AbortSignal): Promise<string> {
    if (!this.relay) {
      throw new LithosScanError("Hergmes relay is not connected.");
    }
    const timeout = withTimeoutSignal(signal, REQUEST_TIMEOUT_MS);
    try {
      const res = await this.relay.rest.submitTransaction(signedTx, {
        broadcast: true,
        signal: timeout.signal
      });
      return String(res.transactionId).toLowerCase();
    } catch (err) {
      if (signal?.aborted) throw err;
      if (err instanceof RelayError) {
        throw new LithosConflictError(
          `Transaction rejected (${err.reason || err.code || err.status}): ${err.message}`
        );
      }
      throw new LithosScanError("Hergmes submit failed.", 0, err);
    } finally {
      timeout.cleanup();
    }
  }

  stop(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    for (const slot of this.slots) {
      try {
        slot.unsub();
        slot.sub.close();
      } catch {
        // ignore
      }
    }
    this.slots = [];
    if (this.unsubTip) {
      this.unsubTip();
      this.unsubTip = null;
    }
    if (this.ownsRelay && this.relay) {
      try {
        this.relay.close();
      } catch {
        // ignore
      }
    }
    this.relay = null;
    this.ownsRelay = false;
    this.endpoint = "";
  }
}

export const LITHOS_SCAN_TOKEN_IDS = {
  emissionNft: LITHOS_EMISSION_NFT,
  configNft: LITHOS_CONFIG_NFT,
  queueToken: LITHOS_QUEUE_TOKEN_ID,
  collateralToken: LITHOS_COLLATERAL_TOKEN_ID
} as const;
