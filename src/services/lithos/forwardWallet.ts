import type { Amount, Box, SignedTransaction } from "@fleet-sdk/common";
import { ErgoAddress, ErgoBox, Network, OutputBuilder, TransactionBuilder } from "@fleet-sdk/core";
import { blake2b256, hex } from "@fleet-sdk/crypto";
import { SBool, serializeTransaction, SInt, SLong, SPair } from "@fleet-sdk/serializer";
import type { ChainBox } from "../zc/boxes";
import { minBoxValue } from "../zc/boxes";
import { extractP2pkPubKeyHex } from "./codec";
import { LITHOS_LIT_TOKEN_ID } from "./contracts";
import { DF_TREES } from "./forwardContracts";
import { createIssue, fillIssue, POSITION_ERG, sideLit, TX_FEE } from "./forwards";
import type { ForwardOffer, ForwardTerms } from "./forwards";

export type ForwardAction =
  | { kind: "create"; makerLong: boolean; terms: ForwardTerms; expiry: number }
  | { kind: "fill"; offer: ForwardOffer }
  | { kind: "cancel"; offer: ForwardOffer };

export function forwardSignerTrees(addresses: readonly string[]): Map<string, string> {
  const trees = new Map<string, string>();
  for (const address of addresses) {
    try {
      const key = extractP2pkPubKeyHex(address, Network.Mainnet);
      trees.set(`0008cd${key}`, address);
    } catch {
      // Funding and cancellation require a wallet-owned P2PK key.
    }
  }
  return trees;
}

function walletBox(box: ChainBox): Box<bigint> {
  return { ...box, assets: [...box.assets] };
}

export function buildForwardTransaction(
  action: ForwardAction,
  height: number,
  changeAddress: string,
  ownedTrees: ReadonlyMap<string, string>,
  funding: Box<Amount>[],
  minValuePerByte: bigint
) {
  const ownKey = `08cd${extractP2pkPubKeyHex(changeAddress, Network.Mainnet)}`;
  const builder = new TransactionBuilder(height).sendChangeTo(changeAddress).payFee(TX_FEE);
  const boxes = funding.filter((box) => ownedTrees.has(box.ergoTree.toLowerCase()));
  let selectedOffer: ForwardOffer | undefined;

  if (action.kind === "create") {
    const { terms, expiry } = action;
    const issue = createIssue(terms, expiry, height);
    if (issue) throw new Error(issue);
    builder.to(
      new OutputBuilder(POSITION_ERG / 2n, DF_TREES.offer)
        .addTokens({ tokenId: LITHOS_LIT_TOKEN_ID, amount: sideLit(terms) })
        .setAdditionalRegisters({
          R4: ownKey,
          R5: SBool(action.makerLong),
          R6: SLong(terms.strike),
          R7: SLong(terms.notional),
          R8: SPair(SInt(terms.start), SInt(terms.length)),
          R9: SInt(expiry)
        })
    );
  } else {
    const { offer } = action;
    selectedOffer = offer;
    const input = walletBox(offer.box);
    if (!ErgoBox.validate(input)) throw new Error("The relay returned an invalid offer box.");
    builder.from(input, { ensureInclusion: true });
    if (action.kind === "fill") {
      const issue = fillIssue(offer, height);
      if (issue) throw new Error(issue);
      if (ownedTrees.has(offer.makerTree)) throw new Error("Choose an offer from another wallet.");
      const { terms } = offer;
      const makerKey = offer.box.additionalRegisters.R4?.toLowerCase();
      builder.to(
        new OutputBuilder(POSITION_ERG, DF_TREES.position)
          .addTokens({ tokenId: LITHOS_LIT_TOKEN_ID, amount: 2n * sideLit(terms) })
          .setAdditionalRegisters({
            R4: offer.makerLong ? makerKey : ownKey,
            R5: offer.makerLong ? ownKey : makerKey,
            R6: SLong(terms.strike),
            R7: SLong(terms.notional),
            R8: SPair(SInt(terms.start), SInt(terms.length))
          })
      );
    } else {
      const maker = ownedTrees.get(offer.makerTree);
      if (!maker) throw new Error("Only the maker’s wallet can cancel this offer.");
      const minimum = minBoxValue(
        {
          value: input.value,
          assets: input.assets,
          ergoTree: offer.makerTree,
          additionalRegisters: {},
          creationHeight: height
        },
        0,
        minValuePerByte
      );
      const fromOffer = offer.box.value - TX_FEE;
      const refund =
        fromOffer >= minimum ? fromOffer : offer.box.value >= minimum ? offer.box.value : minimum;
      builder.to(new OutputBuilder(refund, ErgoAddress.fromBase58(maker)).addTokens(input.assets));
    }
  }

  const tx = builder.from(boxes).build();
  if (selectedOffer && tx.inputs[0]?.boxId !== selectedOffer.box.boxId) {
    throw new Error("The offer must be the first transaction input.");
  }
  const signers: Record<number, string | null> = {};
  tx.inputs.forEach((input, i) => {
    if (i === 0 && selectedOffer) {
      signers[i] = action.kind === "fill" ? null : ownedTrees.get(selectedOffer.makerTree)!;
      return;
    }
    const address = ownedTrees.get(input.ergoTree.toLowerCase());
    if (!address) throw new Error("The transaction includes a funding input outside the wallet.");
    signers[i] = address;
  });
  const unsigned = tx.toEIP12Object();
  for (const [index, output] of unsigned.outputs.entries()) {
    if (BigInt(output.value) < minBoxValue(output, index, minValuePerByte)) {
      throw new Error(
        "An output is below the current network minimum. Add ERG to fund the transaction."
      );
    }
  }
  return { id: tx.id, unsigned, signers };
}

export function assertSignedForwardMatches(signed: SignedTransaction, expectedId: string): void {
  const inputs = signed.inputs.map(({ boxId, spendingProof }) => ({
    boxId,
    extension: spendingProof?.extension ?? {}
  }));
  const unsignedBytes = serializeTransaction({
    inputs,
    outputs: signed.outputs,
    dataInputs: signed.dataInputs
  }).toBytes();
  if (hex.encode(blake2b256(unsignedBytes)) !== expectedId) {
    throw new Error(
      "The wallet returned a transaction that differs from the reviewed transaction."
    );
  }
}
