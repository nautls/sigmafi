// Run with node scripts/difficulty-futures.verify.mjs. No network or wallet required.
import assert from "node:assert/strict";
import { ErgoAddress, ErgoBox } from "@fleet-sdk/core";
import { createServer } from "vite";

const vite = await createServer({ server: { middlewareMode: true }, appType: "custom" });
try {
  const {
    createIssue,
    EPOCH_LENGTH,
    epochOf,
    fillIssue,
    forwardPositionProgress,
    lastFillHeight,
    LIT_UNIT,
    marketHistory,
    MAX_LEAD,
    MIN_LEAD,
    readForwardOffer,
    readForwardPosition,
    sideLit,
    STANDARD_WINDOWS,
    standardStarts,
    trailingDifficultyAverages
  } = await vite.ssrLoadModule("/src/services/lithos/forwards.ts");
  const { difficultyMove } = await vite.ssrLoadModule("/src/views/lithos/forwardFormat.ts");
  const { estimateNextDifficulty } = await vite.ssrLoadModule(
    "/src/services/lithos/nextDifficulty.ts"
  );

  // Mainnet epoch ends 14803–14811, checked against the headers in Lithos Client's
  // test/resources/node/mainnet-epoch-ends.tsv and mainnet-epoch-14811-progress.tsv.
  const epochs = [
    [1894912, 1792043237904, 56153056739328n],
    [1895040, 1792057212240, 59591228391424n],
    [1895168, 1792074422279, 63767228448768n],
    [1895296, 1792090188778, 58112937558016n],
    [1895424, 1792105369444, 56923885928448n],
    [1895552, 1792117710225, 57377357299712n],
    [1895680, 1792133304512, 67494739968000n],
    [1895808, 1792150362506, 66632844050432n],
    [1895936, 1792165325492, 62105629753344n]
  ].map(([height, timestamp, difficulty]) => ({ height, timestamp, difficulty }));
  const last = epochs.pop();
  assert.deepEqual(estimateNextDifficulty(epochs, last), {
    fromHeight: 1895936,
    epoch: 14812,
    exact: true,
    difficulty: 64267743133696n
  });
  const partial = { ...last, height: 1895904, timestamp: 1792161752897 };
  assert.deepEqual(estimateNextDifficulty(epochs, partial), {
    fromHeight: 1895904,
    epoch: 14812,
    exact: false,
    difficulty: 63561875324928n
  });
  assert.equal(estimateNextDifficulty(epochs.slice(1), partial), null);
  assert.equal(
    estimateNextDifficulty(
      epochs.map((p, i) => (i === 3 ? { ...p, height: p.height + 1 } : p)),
      partial
    ),
    null
  );
  assert.equal(
    estimateNextDifficulty(epochs, { ...partial, timestamp: epochs.at(-1).timestamp }),
    null
  );
  assert.equal(estimateNextDifficulty(epochs, { ...last, height: last.height + 1 }), null);

  // Each series is shared across clients and rolls when the posting block advances.
  for (const length of STANDARD_WINDOWS) {
    for (let e = 14800; e < 14880; e++) {
      for (const h of [e * EPOCH_LENGTH, e * EPOCH_LENGTH + 1, (e + 1) * EPOCH_LENGTH - 1]) {
        const starts = standardStarts(h, length);
        const posting = epochOf(h + 1);
        assert.ok(starts.length && starts[0] - length < posting + MIN_LEAD);
        for (const start of starts) {
          assert.equal(start % length, 0);
          assert.ok(start >= posting + MIN_LEAD && start <= posting + MAX_LEAD);
          const terms = { length, start, notional: 15000n * LIT_UNIT, strike: last.difficulty };
          assert.equal(createIssue(terms, lastFillHeight(start), h), undefined);
        }
      }
    }
  }
  const h = partial.height;
  const { buildForwardTransaction, forwardSignerTrees } = await vite.ssrLoadModule(
    "/src/services/lithos/forwardWallet.ts"
  );
  const { LITHOS_LIT_TOKEN_ID } = await vite.ssrLoadModule("/src/services/lithos/contracts.ts");
  const { mapHergmesLithosBox } = await vite.ssrLoadModule("/src/services/lithos/client.ts");
  const key = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
  const maker = "0008cd02" + key;
  const taker = "0008cd03" + key;
  function build(action, tree, height) {
    const address = ErgoAddress.fromErgoTree(tree).toString();
    const funding = new ErgoBox(
      {
        value: 100000000n,
        creationHeight: h - 1,
        ergoTree: tree,
        assets: [{ tokenId: LITHOS_LIT_TOKEN_ID, amount: 5000n * LIT_UNIT }],
        additionalRegisters: {}
      },
      (tree === maker ? "ab" : "cd").repeat(32),
      0
    ).toPlainObject("EIP-12");
    const { unsigned, id } = buildForwardTransaction(
      action,
      height,
      address,
      forwardSignerTrees([address]),
      [funding],
      360n
    );
    return mapHergmesLithosBox(new ErgoBox(unsigned.outputs[0], id, 0).toPlainObject("EIP-12"));
  }
  for (const makerLong of [false, true]) {
    const terms = {
      length: 1,
      start: epochOf(h) + 2,
      notional: 15000n * LIT_UNIT,
      strike: last.difficulty
    };
    const offer = readForwardOffer(
      build({ kind: "create", terms, makerLong, expiry: h + 3 }, maker, h)
    );
    assert.deepEqual(offer.terms, terms);
    assert.equal(offer.makerLong, makerLong);
    assert.equal(offer.lit, sideLit(terms));
    assert.equal(offer.lit, 3007500000000n);
    const filled = build({ kind: "fill", offer }, taker, h + 1);
    const position = readForwardPosition(filled);
    assert.equal(filled.assets[0].amount, 6015n * LIT_UNIT);
    assert.equal(position.longTree, makerLong ? maker : taker);
    assert.equal(position.shortTree, makerLong ? taker : maker);
    assert.deepEqual(position.terms, terms);
    const refund = build({ kind: "cancel", offer }, maker, h + 1);
    assert.equal(refund.ergoTree, maker);
    assert.equal(refund.assets[0].amount, offer.lit);
    assert.equal(fillIssue(offer, h), undefined);
    assert.equal(createIssue(terms, offer.expiry, h), undefined);
    const next = { ...terms, start: epochOf(h) + 1 };
    assert.ok(createIssue(next, offer.expiry, h));
    assert.ok(fillIssue({ ...offer, terms: next }, h));

    // Security regression checks:
    // 1. Offers carrying extra non-LIT tokens are rejected on fill (while remaining readable for cancel).
    const spamOffer = {
      ...offer,
      box: {
        ...offer.box,
        assets: [...offer.box.assets, { tokenId: "11".repeat(32), amount: 1n }]
      }
    };
    assert.ok(readForwardOffer(spamOffer.box));
    assert.equal(fillIssue(spamOffer, h), "Offer contains unexpected tokens.");

    // 2. Live positions with an extra dust token or non-P2PK counterparty SigmaProp stay visible.
    const extraTokenPos = readForwardPosition({
      ...filled,
      assets: [...filled.assets, { tokenId: "22".repeat(32), amount: 1n }]
    });
    assert.ok(extraTokenPos);
    assert.equal(extraTokenPos.longTree, makerLong ? maker : taker);
    const nonP2pkPos = readForwardPosition({
      ...filled,
      additionalRegisters: {
        ...filled.additionalRegisters,
        [makerLong ? "R5" : "R4"]: "0801"
      }
    });
    assert.ok(nonP2pkPos);
    assert.equal(makerLong ? nonP2pkPos.longTree : nonP2pkPos.shortTree, maker);
  }

  // Exact +20% / -20% move precision for strike ladder binning.
  assert.equal(difficultyMove(120n, 100n), 0.2);
  assert.equal(difficultyMove(80n, 100n), -0.2);

  // Upcoming status when tip height hasn't arrived yet but accumulator precedes window start.
  const accOnly = {
    box: /** @type {any} */ ({}),
    lastEpoch: 100,
    lit: 0n,
    ring: Array.from({ length: 128 }, () => 1n)
  };
  assert.equal(
    forwardPositionProgress(
      { strike: 100n, notional: 500n, start: 105, length: 4 },
      accOnly,
      null,
      false
    ).status,
    "Upcoming"
  );

  const acc = { lastEpoch: 127, ring: Array.from({ length: 128 }, (_, i) => BigInt(i + 1)) };
  const history = marketHistory(acc, 128, 129n);
  assert.equal(history.length, 128);
  assert.deepEqual(trailingDifficultyAverages(history, 16).at(-1), {
    epoch: 128,
    difficulty: 121n
  });
  const gap = marketHistory(acc, 129, 130n);
  assert.equal(trailingDifficultyAverages(gap, 16).at(-1).difficulty, null);
  assert.equal(marketHistory(acc, 1_000_000, 130n).length, 128);
  console.log("Difficulty Futures checks passed");
} finally {
  await vite.close();
}
