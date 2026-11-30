import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createServer } from "vite";
import { fetchNodeJson, loadBlockFees, loadNodeHistory } from "./lithos-node-history.mjs";

const validateOnly = process.argv.includes("--validate-only");
const [nodeUrl = "http://127.0.0.1:9053", cacheDir = ".cache/lithos-bids"] =
  process.argv.slice(2).filter((arg) => arg !== "--validate-only");
const vite = await createServer({
  configFile: false,
  optimizeDeps: { noDiscovery: true, entries: [] },
  server: { middlewareMode: true, hmr: false, ws: false },
  appType: "custom"
});

function chainBox(box) {
  return {
    ...box,
    value: BigInt(box.value),
    settlementHeight: box.inclusionHeight,
    assets: box.assets.map((asset) => ({ ...asset, amount: BigInt(asset.amount) }))
  };
}

function requireHistory(condition, message, event) {
  if (!condition) throw new Error(`${message} at ${event.inclusionHeight}/${event.transactionId}`);
}

function reconstruct(history, codec, model, fees) {
  const emissions = history.emission.map(chainBox).filter(codec.isEmissionBox);
  const queues = history.queue.map(chainBox).filter(codec.isQueueBox);
  const carriers = history.collateral.map(chainBox);
  const collateral = carriers.filter(codec.isCollateralBox);
  const proofs = carriers.filter(codec.isProofOfSpendBox);
  const byCreation = (boxes) => new Map(boxes.map((box) => [box.transactionId, box]));
  const bySpend = (boxes) => new Map(boxes.filter((b) => b.spentTransactionId).map((b) => [b.spentTransactionId, b]));
  const queueOutputs = byCreation(queues);
  const queueInputs = bySpend(queues);
  const collateralOutputs = byCreation(collateral);
  const collateralInputs = bySpend(collateral);
  const proofInputs = bySpend(proofs);
  const proofIds = new Set(proofs.map((box) => box.boxId));
  const oracle = new Map();
  const queue = new Map();
  const active = new Map();
  const retirements = new Map();
  const observations = [];
  const selections = [];
  const found = [];
  const totalFees = [0n];
  const joins = [];
  const events = [...emissions, ...proofs].sort((a, b) => a.globalIndex - b.globalIndex);
  let previousEmission;
  let shortIndex = 0, dayIndex = 0, weekIndex = 0, joinWeekIndex = 0;
  let clears = 0;

  function flowAt(height) {
    while (shortIndex < found.length && found[shortIndex] <= height - 180) shortIndex++;
    while (dayIndex < found.length && found[dayIndex] <= height - 720) dayIndex++;
    while (weekIndex < found.length && found[weekIndex] <= height - 5040) weekIndex++;
    while (joinWeekIndex < joins.length && joins[joinWeekIndex].height <= height - 5040) joinWeekIndex++;
    const blocksLastWeek = found.length - weekIndex;
    return {
      blocksLastSixHours: found.length - shortIndex,
      blocksLastDay: found.length - dayIndex,
      blocksLastWeek,
      joinsLastWeek: joins.slice(joinWeekIndex).map(({ bidTick }) => bidTick),
      averageFees: blocksLastWeek ? (totalFees.at(-1) - totalFees[weekIndex]) / BigInt(blocksLastWeek) : 0n
    };
  }

  for (const event of events) {
    const tx = event.transactionId;
    const height = event.inclusionHeight;
    if (proofIds.has(event.boxId)) {
      const spent = collateralInputs.get(tx);
      requireHistory(spent && active.has(spent.boxId), "Unmatched Proof-of-Spend", event);
      const live = active.get(spent.boxId);
      const proof = codec.decodeProofOfSpendBox(event);
      requireHistory(proof.retiredKeyHash === live.key, "Proof-of-Spend key mismatch", event);
      const eligible = [...active.values()].filter((box) => box.height < height);
      const overdue = eligible.filter((box) => height - box.height >= model.LITHOS_BID_SIMULATION_DEFAULTS.clearanceAge);
      const oldest = Math.min(...overdue.map((box) => box.height));
      const draw = overdue.length ? overdue.filter((box) => box.height === oldest) : eligible;
      const highest = Math.max(...draw.map((box) => box.bidTick));
      selections.push({ height, agrees: draw.includes(live) && live.bidTick === highest });
      active.delete(spent.boxId);
      retirements.set(event.boxId, { key: live.key, height });
      oracle.get(live.joinId).settledAt = height;
      found.push(height);
      totalFees.push(totalFees.at(-1) + fees.get(height));
      continue;
    }

    if (previousEmission) {
      requireHistory(previousEmission.spentTransactionId === tx, "Emission chain gap", event);
    }
    previousEmission = event;
    const join = queueOutputs.get(tx);
    const waiting = queueInputs.get(tx);
    const activated = collateralOutputs.get(tx);
    if (join) {
      const decoded = codec.decodeQueueBox(join);
      const entry = { key: decoded.lenderKeyHash, bidTick: model.lithosFinderBidTick(decoded.finderShare) };
      const flow = flowAt(height);
      const observed = {
        height, entry, flow, permit: decoded.permitLit > 0n, priorityFee: decoded.priorityFee,
        queue: [...queue.values()],
        active: [...active.values()],
        retirements: [...retirements.values()]
      };
      oracle.set(join.boxId, observed);
      observations.push(observed);
      queue.set(join.boxId, entry);
      joins.push({ height, bidTick: entry.bidTick });
    } else if (waiting) {
      const entry = queue.get(waiting.boxId);
      requireHistory(entry && queue.keys().next().value === waiting.boxId, "Non-FIFO queue spend", event);
      queue.delete(waiting.boxId);
      if (activated) {
        const decoded = codec.decodeCollateralBox(activated);
        requireHistory(decoded.lenderKeyHash === entry.key, "Wrong lender activated", event);
        const recycled = proofInputs.get(tx);
        if (recycled) requireHistory(retirements.delete(recycled.boxId), "Unmatched retirement recycle", event);
        active.set(activated.boxId, {
          ...entry, bidTick: model.lithosFinderBidTick(decoded.finderShare),
          height, joinId: waiting.boxId
        });
        oracle.get(waiting.boxId).activatedAt = height;
      } else {
        oracle.get(waiting.boxId).clearedAt = height;
        clears++;
      }
    } else {
      requireHistory(event === events[0], "Unclassified emission operation", event);
    }

    const guard = codec.decodeEmissionBox(event);
    const slotKeys = new Set([...active.values(), ...retirements.values()].map(({ key }) => key));
    requireHistory(
      guard.backlog === BigInt(queue.size) && guard.activeKeyHashes.length === slotKeys.size &&
      guard.activeKeyHashes.every((key) => slotKeys.has(key)),
      "Reconstructed state differs from emission counters or keys", event
    );
  }
  if (observations.length !== queues.length || found.length !== proofs.length) {
    throw new Error("The token index contains positions or proofs outside the reconstructed chain.");
  }
  const tipBook = {
    height: history.tip, flow: flowAt(history.tip), queue: [...queue.values()],
    active: [...active.values()], retirements: [...retirements.values()]
  };
  return { observations, found, selections, clears, events: events.length, activationCount: collateral.length,
    firstEmission: events[0]?.inclusionHeight, tipBook };
}

function quantile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(p * sorted.length) - 1] ?? null;
}

function round(value) {
  return Number.isFinite(value) ? Number(value.toFixed(3)) : null;
}

function mean(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : NaN;
}

function makeBook(row, model, config) {
  return {
    height: row.height,
    queue: row.queue,
    active: row.active,
    retirements: row.retirements,
    blocksPerDay: model.forecastLithosBlocksPerDay(row.flow, config.dayWeight, config.shortWeight ?? 0),
    joinsPerDay: row.flow.joinsLastWeek.length / 7,
    futureBidTicks: row.flow.joinsLastWeek
  };
}

function score(rows, model, config, trials, aprContext) {
  const results = [];
  let noRate = 0;
  let noMedian = 0;
  for (const row of rows) {
    if (!row.settledAt) continue;
    const book = makeBook(row, model, config);
    if (!book.blocksPerDay) {
      noRate++;
      continue;
    }
    const [forecast] = model.simulateLithosBids(book, [row.entry.bidTick], {
      ...config, seed: row.height * 8191 + row.queue.length, trials
    });
    if (forecast.medianSettleBlocks === null) {
      noMedian++;
      continue;
    }
    const actualDays = (row.settledAt - row.height) / 720;
    const baselineDays = (row.queue.length + Math.max(1, row.active.length + row.retirements.length)) /
      (row.flow.blocksLastWeek / 7);
    const aprError = aprContext
      ? annualize(row, row.flow.averageFees, forecast.meanCycleBlocks, aprContext.contracts) -
        annualize(row, aprContext.fees.get(row.settledAt), row.settledAt - row.height + 720, aprContext.contracts)
      : null;
    results.push({
      error: forecast.medianSettleBlocks / 720 - actualDays,
      baselineError: baselineDays - actualDays,
      actualDays,
      p90Observed: forecast.p90SettleBlocks === null ? null : forecast.p90SettleBlocks / 720 >= actualDays,
      aprError
    });
  }
  const absolute = results.map(({ error }) => Math.abs(error));
  const baseline = results.map(({ baselineError }) => Math.abs(baselineError));
  const finiteP90 = results.filter((r) => r.p90Observed !== null);
  return {
    scored: results.length, noRate, noMedian,
    medianActualDays: round(quantile(results.map(({ actualDays }) => actualDays), 0.5)),
    meanAbsoluteErrorDays: round(mean(absolute)),
    medianAbsoluteErrorDays: round(quantile(absolute, 0.5)),
    p90AbsoluteErrorDays: round(quantile(absolute, 0.9)),
    meanBiasDays: round(mean(results.map(({ error }) => error))),
    withinOneDayPct: round(mean(absolute.map((error) => Number(error <= 1))) * 100),
    baselineMeanAbsoluteErrorDays: round(mean(baseline)),
    baselineMedianAbsoluteErrorDays: round(quantile(baseline, 0.5)),
    p90Comparable: finiteP90.length,
    p90CoveragePct: round(mean(finiteP90.map((r) => Number(r.p90Observed))) * 100),
    ...(aprContext ? {
      medianAbsoluteAprErrorPoints: round(quantile(results.map(({ aprError }) => Math.abs(aprError)), 0.5))
    } : {})
  };
}

function annualize(row, blockFees, cycleBlocks, c) {
  const paid = c.LITHOS_PRINCIPAL_FLOOR + row.priorityFee + c.LITHOS_JOIN_TX_FEE;
  const profit = c.LITHOS_ASSUMED_NET_BLOCK_REWARD + blockFees +
    (row.permit ? c.LITHOS_PERMIT_RETURN_ERG : 0n) - paid - c.LITHOS_CLAIM_TX_FEE;
  return Number(profit) / Number(paid) * 365 * c.LITHOS_BLOCKS_PER_DAY * 100 / cycleBlocks;
}

function summarizeRecommendations(rows, model, config) {
  const recommended = [];
  for (const row of rows) {
    const bid = model.recommendLithosBid(makeBook(row, model, config), row.flow.averageFees, row.permit, config);
    if (bid) recommended.push({ bid, actual: row.priorityFee });
  }
  return {
    available: recommended.length,
    medianRecommendedErg: round(quantile(recommended.map(({ bid }) => Number(bid.bidNano) / 1e9), 0.5)),
    medianPostedErg: round(quantile(recommended.map(({ actual }) => Number(actual) / 1e9), 0.5)),
    lowerThanPostedPct: round(mean(recommended.map(({ bid, actual }) => Number(bid.bidNano < actual))) * 100),
    floorRecommendedPct: round(mean(recommended.map(({ bid }) => Number(bid.bidNano === 0n))) * 100)
  };
}

async function run() {
  const client = await vite.ssrLoadModule("/src/services/lithos/client.ts");
  const contracts = await vite.ssrLoadModule("/src/services/lithos/contracts.ts");
  const codec = await vite.ssrLoadModule("/src/services/lithos/codec.ts");
  const model = await vite.ssrLoadModule("/src/services/lithos/bidSimulation.ts");
  const ids = [contracts.LITHOS_EMISSION_NFT, contracts.LITHOS_QUEUE_TOKEN_ID, contracts.LITHOS_COLLATERAL_TOKEN_ID];
  const history = await loadNodeHistory(nodeUrl, ids, client.parseBigIntSafeJson, cacheDir);
  const headers = await fetchNodeJson(nodeUrl, `/blocks/chainSlice?fromHeight=${history.tip - 1}&toHeight=${history.tip}`);
  if (!headers.some(({ id, height }) => id === history.blockId && height === history.tip)) {
    throw new Error("Cached history no longer matches the node's canonical chain.");
  }
  const proofHeights = [...new Set(history.collateral.map(chainBox).filter(codec.isProofOfSpendBox)
    .map((box) => box.inclusionHeight))];
  const fees = await loadBlockFees(nodeUrl, history, proofHeights, contracts.LITHOS_MINER_FEE_ERGO_TREE,
    client.parseBigIntSafeJson, cacheDir);
  const replay = reconstruct(history, codec, model, fees);
  const rows = replay.observations;
  const split = rows[Math.floor(rows.length * 0.6)].height;
  const calibration = rows.filter((row) => row.height < split && row.settledAt && row.settledAt < split);
  const holdout = rows.filter((row) => row.height >= split);
  const liveDefault = {
    dayWeight: model.LITHOS_BID_DAY_RATE_WEIGHT, shortWeight: model.LITHOS_BID_SHORT_RATE_WEIGHT,
    ...model.LITHOS_BID_SIMULATION_DEFAULTS
  };
  const variants = [
    { dayWeight: 0 }, { dayWeight: 0.3 }, { dayWeight: 0.5 }, { dayWeight: 0.65 }, { dayWeight: 0.85 }, { dayWeight: 1 },
    { dayWeight: 0.85, shortWeight: 0.25 }, { dayWeight: 0.85, shortWeight: 0.5 },
    { dayWeight: 0.85, shortWeight: 0.75 }, { dayWeight: 0.85, shortWeight: 0.5, activationDelay: 8 },
    { dayWeight: 0.85, shortWeight: 0.5, randomMinerShare: 0.1 }
  ].map((params) => ({ activationDelay: 2, ...params }));
  const tune = (validateOnly ? [] : variants).map((params) => {
    const result = score(calibration, model, params, 48);
    console.log(JSON.stringify({ calibration: params, ...result }));
    return { params, ...result };
  });
  const calibrationLoss = (result) =>
    (result.meanAbsoluteErrorDays * result.scored + result.noMedian * 45) / (result.scored + result.noMedian);
  const recommendedSettings = [...tune].sort((a, b) => calibrationLoss(a) - calibrationLoss(b))[0];
  const { bidNano, expectedAprPct, medianCycleDays, p90CycleDays } = model.recommendLithosBid(
    makeBook(replay.tipBook, model, liveDefault), replay.tipBook.flow.averageFees, true, liveDefault
  ) ?? {};
  const output = {
    chain: { firstEmission: replay.firstEmission, firstJoin: rows[0]?.height,
      tip: history.tip, tipId: history.blockId, validationStartsAt: split },
    coverage: {
      events: replay.events, joins: rows.length, activations: replay.activationCount, proofOfSpend: replay.found.length,
      settled: rows.filter((row) => row.settledAt).length, cleared: replay.clears,
      open: rows.filter((row) => !row.settledAt && !row.clearedAt).length,
      calibrationSettled: calibration.length, holdoutSettled: holdout.filter((row) => row.settledAt).length,
      blocksWithVerifiedFees: fees.size
    },
    tune,
    calibrationBest: recommendedSettings?.params,
    liveDefault,
    full: score(rows, model, liveDefault, 96, { fees, contracts }),
    holdout: score(holdout, model, liveDefault, 96, { fees, contracts }),
    selectionRuleFitPct: {
      full: round(mean(replay.selections.map(({ agrees }) => Number(agrees))) * 100),
      holdout: round(mean(replay.selections.filter(({ height }) => height >= split)
        .map(({ agrees }) => Number(agrees))) * 100)
    },
    holdoutRecommendations: summarizeRecommendations(holdout, model, liveDefault),
    tipRecommendation: bidNano === undefined ? null : {
      bidErg: Number(bidNano) / 1e9, expectedAprPct: round(expectedAprPct),
      medianCycleDays: round(medianCycleDays), p90CycleDays: round(p90CycleDays)
    }
  };
  const end = await fetchNodeJson(nodeUrl, `/blocks/chainSlice?fromHeight=${history.tip - 1}&toHeight=${history.tip}`);
  if (!end.some(({ id, height }) => id === history.blockId && height === history.tip)) {
    throw new Error("The captured tip was reorganized during the replay.");
  }
  await writeFile(resolve(cacheDir, validateOnly ? "validation.json" : "backtest.json"), JSON.stringify(output, null, 2));
  console.log(JSON.stringify(output, null, 2));
}

try {
  await run();
} finally {
  await vite.close();
}
