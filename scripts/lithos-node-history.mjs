import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const pageSize = 500;

export async function fetchNodeJson(base, path, read = JSON.parse) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(new URL(path, base), {
        signal: AbortSignal.timeout(30000),
        headers: { connection: "close" }
      });
      if (!response.ok) throw new Error(`Node returned HTTP ${response.status} for ${path}`);
      return read(await response.text());
    } catch (error) {
      if (attempt >= 2 || !["ECONNRESET", "UND_ERR_SOCKET"].includes(error.cause?.code)) throw error;
      await new Promise((done) => setTimeout(done, 250 * (attempt + 1)));
    }
  }
}

export async function readTokenHistory(base, tokenId, parse) {
  const path = `/blockchain/box/byTokenId/${tokenId}`;
  const getPage = (offset) => fetchNodeJson(
    base, `${path}?offset=${offset}&limit=${pageSize}&sortDirection=asc`, parse
  );
  const first = await getPage(0);
  const relevantFields = ({
    assets, boxId, creationHeight, additionalRegisters, ergoTree, globalIndex, inclusionHeight,
    index, spentTransactionId, transactionId, value
  }) => ({
    assets, boxId, creationHeight, additionalRegisters, ergoTree, globalIndex, inclusionHeight,
    index, spentTransactionId, transactionId, value
  });
  const boxes = first.items.map(relevantFields);
  for (let offset = pageSize; offset < first.total; offset += 4 * pageSize) {
    const offsets = Array.from({ length: 4 }, (_, i) => offset + i * pageSize)
      .filter((pageOffset) => pageOffset < first.total);
    const pages = await Promise.all(offsets.map(getPage));
    for (const page of pages) {
      if (page.total !== first.total) throw new Error("The index changed during pagination. Retry the capture.");
      boxes.push(...page.items.map(relevantFields));
    }
  }
  if (boxes.length !== first.total || new Set(boxes.map((box) => box.boxId)).size !== first.total) {
    throw new Error("Incomplete or duplicate token history.");
  }
  return boxes;
}

// Keep node data out of Git, but allow repeated calibration against the same canonical tip.
export async function loadNodeHistory(base, tokenIds, parse, cacheDir) {
  if (cacheDir) {
    try {
      const cached = await readFile(resolve(cacheDir, "history.json"), "utf8");
      return parse(cached);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const before = await fetchNodeJson(base, "/info");
  const index = await fetchNodeJson(base, "/blockchain/indexedHeight");
  if (before.network !== "mainnet" || index.indexedHeight !== before.fullHeight) {
    throw new Error("The backtest needs a fully indexed Ergo mainnet node.");
  }
  const [emission, queueCarriers, collateralCarriers] = await Promise.all(
    tokenIds.map((tokenId) => readTokenHistory(base, tokenId, parse))
  );
  const after = await fetchNodeJson(base, "/info");
  if (after.bestFullHeaderId !== before.bestFullHeaderId) {
    throw new Error("The mainnet tip moved during capture. Retry the capture.");
  }
  const emissionIds = new Set(emission.map(({ boxId }) => boxId));
  const captured = {
    tip: before.fullHeight,
    blockId: before.bestFullHeaderId,
    emission,
    queue: queueCarriers.filter(({ boxId }) => !emissionIds.has(boxId)),
    collateral: collateralCarriers.filter(({ boxId }) => !emissionIds.has(boxId))
  };
  if (cacheDir) {
    await mkdir(cacheDir, { recursive: true });
    await writeFile(resolve(cacheDir, "history.json"), JSON.stringify(captured));
  }
  return captured;
}

export async function loadBlockFees(base, history, heights, feeTree, parse, cacheDir) {
  const cacheFile = resolve(cacheDir, "fees.json");
  try {
    const cached = JSON.parse(await readFile(cacheFile, "utf8"));
    if (cached.tipId === history.blockId && heights.every((height) => cached.fees[height] !== undefined)) {
      return new Map(heights.map((height) => [height, BigInt(cached.fees[height])]));
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  const heightsByRange = new Map();
  for (const height of heights) {
    const key = Math.floor(height / 500);
    const group = heightsByRange.get(key) ?? [];
    group.push(height);
    heightsByRange.set(key, group);
  }
  const blockIds = new Map();
  for (const range of heightsByRange.values()) {
    const fromHeight = Math.min(...range) - 1;
    const toHeight = Math.max(...range);
    const headers = await fetchNodeJson(base, `/blocks/chainSlice?fromHeight=${fromHeight}&toHeight=${toHeight}`);
    for (const header of headers) blockIds.set(header.height, header.id);
  }
  const fees = new Map();
  let next = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < heights.length) {
      const height = heights[next++];
      const id = blockIds.get(height);
      if (!id) throw new Error(`Missing canonical header at ${height}`);
      const block = await fetchNodeJson(base, `/blocks/${id}/transactions`, parse);
      if (!Array.isArray(block.transactions)) throw new Error(`Missing transactions for block ${id}`);
      let total = 0n;
      for (const tx of block.transactions) {
        for (const output of tx.outputs) {
          if (output.ergoTree === feeTree) total += BigInt(output.value);
        }
      }
      fees.set(height, total);
    }
  }));
  await writeFile(cacheFile, JSON.stringify({
    tipId: history.blockId, fees: Object.fromEntries([...fees].map(([height, total]) => [height, total.toString()]))
  }));
  return fees;
}
