/**
 * SECURITY AUDIT BOUNDARY: Pure Lithos Join transaction builder & invariant verifier.
 *
 * Implements EMISSIONS-IMPLEMENTATION.MD §6.1–§6.5:
 *  - Input 0: Tip emission box with context extension in exact key order `0, 2, 64, 65`
 *    and Nautilus v3 signer `null` (empty proof).
 *  - Inputs 1..n: User P2PK funding boxes selected via `avoidTokens` blocking emission NFT,
 *    config NFT, queue token, and collateral token; each mapped to its verified Base58 signer.
 *  - Data input 0: Confirmed emission config box ONLY.
 *  - Output 0: Emission successor (unchanged guard tree, value, token order/count;
 *    BigInt `queueToken - 1n`; R4–R6 verbatim; `R7 = tail + 1n`).
 *  - Output 1: Queue box (gate tree, `2.915 ERG + p`, queue token × 1, exact `permit` LIT
 *    omitted iff `0n`, R4–R7 encoded, R8/R9 absent).
 *  - Output 2+: Change (verified wallet address) + Miner fee (`0.001 ERG` + sub-MIN_BOX dust).
 *
 * Zero network, zero wallet RPC, zero Vue/Pinia/DOM imports.
 */
import {
  BoxCandidate,
  EIP12UnsignedDataInput,
  EIP12UnsignedInput,
  EIP12UnsignedTransaction,
  Network,
  NonMandatoryRegisters,
  SignedTransaction
} from "@fleet-sdk/common";
import { hex } from "@fleet-sdk/crypto";
import { SLong } from "@fleet-sdk/serializer";
import {
  boxCandidateSize,
  ChainAsset,
  ChainBox,
  MAX_BOX_SIZE,
  MIN_BOX,
  MIN_VALUE_PER_BYTE,
  minBoxValue
} from "../zc/boxes";
import { selectWalletFunding, WalletAddressBook } from "../zc/tx/funding";
import { ZcSignerAuditEntry } from "../zc/tx/types";
import {
  LithosConflictError,
  LithosInvariantError,
  LithosPinMismatchError,
  LithosRefusalError
} from "./client";
import {
  computePermit,
  computePriorityFeeBreakdown,
  decodeEmissionBox,
  decodeQueueBox,
  encodeJoinR4,
  encodeJoinR5,
  encodeJoinR6,
  encodeJoinR7,
  encodeVar0Join,
  encodeVar2PubKey,
  lenderKeyHashFromAddress,
  LithosPriorityFeeBreakdown
} from "./codec";
import {
  LITHOS_AVOID_FUNDING_TOKENS,
  LITHOS_CONFIG_NFT,
  LITHOS_EMISSION_BOX_VALUE,
  LITHOS_EMISSION_NFT,
  LITHOS_ENFORCER_SCRIPT_HASH,
  LITHOS_GATE_TREE,
  LITHOS_GUARD_TREE,
  LITHOS_JOIN_TX_FEE,
  LITHOS_LIT_TOKEN_ID,
  LITHOS_MINER_FEE_ERGO_TREE,
  LITHOS_QUEUE_TOKEN_ID,
  LITHOS_VAR64_EMISSION_SCRIPT_HEX,
  LITHOS_VAR65_ENFORCER_SCRIPT_HEX,
  verifyPinnedConstants
} from "./contracts";
import { ExclusionEntry, LithosMarketSnapshot } from "./scanner";

export const JOIN_EXTENSION_KEY_ORDER = ["0", "2", "64", "65"] as const;

export interface BuildLithosJoinParams {
  readonly snapshot: LithosMarketSnapshot;
  /** Full exclusion map including Registry Row 5. */
  readonly exclusionMap: ReadonlyMap<string, ExclusionEntry>;
  /** Fresh EIP-3 P2PK lender address (must not appear in `exclusionMap`). */
  readonly lenderAddress: string;
  /** Priority fee `p` in nanoERG (`0n` default). */
  readonly priorityFeeNanoErg: bigint;
  /** Connected wallet's verified address book. */
  readonly walletBook: WalletAddressBook;
  /** Connected wallet's spendable UTXOs. */
  readonly walletUtxos: readonly ChainBox[];
  /** Current chain height for output creationHeight. */
  readonly creationHeight: number;
  /** Optional permit ceiling guard to detect queue movement before signing. */
  readonly maxPermitLit?: bigint;
  /** Optional chain parameter `minValuePerByte` (defaults to 360). */
  readonly minValuePerByte?: bigint;
  /** Optional fee override (defaults to 1_000_000n = 0.001 ERG). */
  readonly joinFeeNanoErg?: bigint;
}

export interface BuiltLithosJoinTx {
  readonly unsignedTx: EIP12UnsignedTransaction;
  readonly signers: Record<number, string | null>;
  readonly signerAudit: readonly ZcSignerAuditEntry[];
  readonly lenderAddress: string;
  readonly lenderPubKeyHex: string;
  readonly lenderKeyHash: string;
  readonly position: bigint;
  readonly permitLit: bigint;
  readonly breakdown: LithosPriorityFeeBreakdown;
  readonly minerFee: bigint;
  readonly totalErgSpent: bigint;
  readonly spentEmissionBoxId: string;
  readonly configBoxId: string;
  readonly changeOutputIndex: number | null;
}

function normalizeRegisters(
  regs: Readonly<Record<string, string | undefined>>
): NonMandatoryRegisters {
  const out: NonMandatoryRegisters = {};
  for (const k of ["R4", "R5", "R6", "R7", "R8", "R9"] as const) {
    const v = regs[k];
    if (typeof v === "string" && v.length > 0) out[k] = v.toLowerCase();
  }
  return out;
}

function toUnsignedInput(
  box: ChainBox,
  extension: Record<string, string> = {}
): EIP12UnsignedInput {
  return {
    boxId: box.boxId.toLowerCase(),
    transactionId: box.transactionId.toLowerCase(),
    index: box.index,
    ergoTree: box.ergoTree.toLowerCase(),
    creationHeight: box.creationHeight,
    value: box.value.toString(),
    assets: box.assets.map((a) => ({
      tokenId: a.tokenId.toLowerCase(),
      amount: a.amount.toString()
    })),
    additionalRegisters: normalizeRegisters(box.additionalRegisters),
    extension
  };
}

function toDataInput(box: ChainBox): EIP12UnsignedDataInput {
  return {
    boxId: box.boxId.toLowerCase(),
    transactionId: box.transactionId.toLowerCase(),
    index: box.index,
    ergoTree: box.ergoTree.toLowerCase(),
    creationHeight: box.creationHeight,
    value: box.value.toString(),
    assets: box.assets.map((a) => ({
      tokenId: a.tokenId.toLowerCase(),
      amount: a.amount.toString()
    })),
    additionalRegisters: normalizeRegisters(box.additionalRegisters)
  };
}

function tallyAssets(list: readonly { tokenId: string; amount: string | bigint }[]): Map<string, bigint> {
  const out = new Map<string, bigint>();
  for (const a of list) {
    const id = a.tokenId.toLowerCase();
    const amt = typeof a.amount === "bigint" ? a.amount : BigInt(a.amount);
    out.set(id, (out.get(id) ?? 0n) + amt);
  }
  return out;
}

/**
 * Constructs an unsigned Lithos Join EIP-12 transaction, builds its explicit Nautilus v3
 * per-input `signers` map, and runs `assertJoinInvariants` before returning.
 */
export function buildLithosJoinTx(params: BuildLithosJoinParams): BuiltLithosJoinTx {
  const {
    snapshot,
    exclusionMap,
    lenderAddress,
    priorityFeeNanoErg,
    walletBook,
    walletUtxos,
    creationHeight,
    maxPermitLit,
    minValuePerByte = MIN_VALUE_PER_BYTE,
    joinFeeNanoErg = LITHOS_JOIN_TX_FEE
  } = params;

  // 1. Hard safety preconditions (Rules 1, 2, 5)
  const staticPins = verifyPinnedConstants();
  if (!staticPins.ok) {
    throw new LithosPinMismatchError(`Static contract pin check failed: ${staticPins.errors.join("; ")}`);
  }
  if (!snapshot.pinsValid) {
    throw new LithosPinMismatchError(snapshot.pinError || "Contract hash pin mismatch.");
  }
  if (!snapshot.joinSafe) {
    throw new LithosConflictError(snapshot.joinBlockReason || "Market snapshot is not Join-safe.");
  }
  if (walletBook.network !== Network.Mainnet) {
    throw new LithosRefusalError("Lithos collateral Joins are currently enabled on Mainnet only.");
  }
  if (priorityFeeNanoErg < 0n) {
    throw new LithosRefusalError("Priority fee cannot be negative.");
  }
  if (!Number.isInteger(creationHeight) || creationHeight <= 0) {
    throw new LithosRefusalError(`Invalid creation height: ${creationHeight}`);
  }

  // 2. Strict P2PK lender key validation & exclusion check (Rules 1 & 4)
  let lenderInfo: { readonly pkHex: string; readonly keyHash: string; readonly p2pkTree: string };
  try {
    lenderInfo = lenderKeyHashFromAddress(lenderAddress, Network.Mainnet);
  } catch (err) {
    throw new LithosRefusalError(err instanceof Error ? err.message : "Invalid lender P2PK address.");
  }

  const existingHit = exclusionMap.get(lenderInfo.keyHash);
  if (existingHit) {
    throw new LithosRefusalError(
      `Lender key ${lenderAddress.slice(0, 10)}… is NOT free (${existingHit.detail}). Joining with a duplicate key forfeits 100% of principal and permit.`
    );
  }

  // 3. Exact permit & priority fee calculation from tip emission box (§2.2, §2.3, §6.4)
  const tip = snapshot.tipEmission;
  const position = tip.tail;
  const permitLit = computePermit(snapshot.config.permit, tip.backlog);

  if (maxPermitLit !== undefined && permitLit > maxPermitLit) {
    throw new LithosConflictError(
      `Permit increased while preparing Join (now ${(Number(permitLit) / 1e9).toLocaleString()} LIT vs approved max ${(Number(maxPermitLit) / 1e9).toLocaleString()} LIT). Review updated terms and retry.`
    );
  }
  if (tip.queueTokenAmount < 1n) {
    throw new LithosRefusalError("Emission box has no remaining queue tokens.");
  }

  const breakdown = computePriorityFeeBreakdown(priorityFeeNanoErg);

  // 4. Build Output 0 — Emission successor (§6.1)
  const emissionSuccessorAssets: ChainAsset[] = tip.box.assets.map((a, idx) =>
    idx === 1
      ? { tokenId: a.tokenId.toLowerCase(), amount: a.amount - 1n }
      : { tokenId: a.tokenId.toLowerCase(), amount: a.amount }
  );

  const emissionSuccessorRegs: NonMandatoryRegisters = {
    R4: tip.box.additionalRegisters.R4,
    R5: tip.box.additionalRegisters.R5,
    R6: tip.box.additionalRegisters.R6,
    R7: SLong(position + 1n).toHex().toLowerCase()
  };

  const output0Emission: BoxCandidate<string> = {
    ergoTree: LITHOS_GUARD_TREE,
    creationHeight,
    value: tip.box.value.toString(),
    assets: emissionSuccessorAssets.map((a) => ({
      tokenId: a.tokenId,
      amount: a.amount.toString()
    })),
    additionalRegisters: emissionSuccessorRegs
  };

  // 5. Build Output 1 — Queue box (§6.1)
  const queueAssets: ChainAsset[] = [{ tokenId: LITHOS_QUEUE_TOKEN_ID, amount: 1n }];
  if (permitLit > 0n) {
    queueAssets.push({ tokenId: LITHOS_LIT_TOKEN_ID, amount: permitLit });
  }

  const output1Queue: BoxCandidate<string> = {
    ergoTree: LITHOS_GATE_TREE,
    creationHeight,
    value: breakdown.queueBoxValue.toString(),
    assets: queueAssets.map((a) => ({ tokenId: a.tokenId, amount: a.amount.toString() })),
    additionalRegisters: {
      R4: encodeJoinR4(breakdown.finderShare),
      R5: encodeJoinR5(lenderInfo.pkHex),
      R6: encodeJoinR6(),
      R7: encodeJoinR7(position)
    }
  };

  // 6. Select wallet funding inputs avoiding protocol tokens (§6.1, §6.2)
  const requiredTokens: ChainAsset[] =
    permitLit > 0n ? [{ tokenId: LITHOS_LIT_TOKEN_ID, amount: permitLit }] : [];
  const baseErgRequired = breakdown.queueBoxValue + joinFeeNanoErg;
  const excludeIds = new Set<string>([tip.box.boxId.toLowerCase()]);

  let funding: ChainBox[];
  try {
    funding = selectWalletFunding(walletUtxos, baseErgRequired, requiredTokens, {
      avoidTokens: LITHOS_AVOID_FUNDING_TOKENS,
      excludeBoxIds: excludeIds,
      walletBook
    });
  } catch (err) {
    throw new LithosRefusalError(
      err instanceof Error ? err.message : "Insufficient wallet ERG or LIT balance for Join."
    );
  }

  const computeChange = (boxes: readonly ChainBox[]) => {
    let ergIn = 0n;
    const tokIn = new Map<string, bigint>();
    for (const b of boxes) {
      ergIn += b.value;
      for (const a of b.assets) {
        const id = a.tokenId.toLowerCase();
        tokIn.set(id, (tokIn.get(id) ?? 0n) + a.amount);
      }
    }
    if (permitLit > 0n) {
      tokIn.set(LITHOS_LIT_TOKEN_ID, (tokIn.get(LITHOS_LIT_TOKEN_ID) ?? 0n) - permitLit);
    }
    const leftoverTokens: ChainAsset[] = [];
    for (const [tokenId, amount] of tokIn) {
      if (amount > 0n) leftoverTokens.push({ tokenId, amount });
    }
    const leftoverErg = ergIn - baseErgRequired;
    return { leftoverErg, leftoverTokens };
  };

  let { leftoverErg, leftoverTokens } = computeChange(funding);

  const changeMinErg = (tokens: readonly ChainAsset[]): bigint =>
    minBoxValue(
      {
        value: MIN_BOX,
        ergoTree: walletBook.changeTreeHex,
        creationHeight,
        assets: tokens,
        additionalRegisters: {}
      },
      2,
      minValuePerByte
    );

  // Pull extra ERG if leftover tokens require a larger min-box-value change box
  for (let pass = 0; pass < 3; pass++) {
    const needsChangeBox = leftoverTokens.length > 0;
    if (!needsChangeBox) break;
    const minKeep = changeMinErg(leftoverTokens);
    if (leftoverErg >= minKeep) break;
    for (const f of funding) excludeIds.add(f.boxId.toLowerCase());
    let extra: ChainBox[];
    try {
      extra = selectWalletFunding(walletUtxos, minKeep - leftoverErg, [], {
        avoidTokens: LITHOS_AVOID_FUNDING_TOKENS,
        excludeBoxIds: excludeIds,
        walletBook
      });
    } catch (err) {
      throw new LithosRefusalError(
        err instanceof Error
          ? err.message
          : `Insufficient ERG to cover change box carrying ${leftoverTokens.length} leftover tokens.`
      );
    }
    funding = [...funding, ...extra];
    ({ leftoverErg, leftoverTokens } = computeChange(funding));
  }

  // 7. Assemble final outputs (Emission, Queue, optional Change, Miner Fee)
  const outputs: BoxCandidate<string>[] = [output0Emission, output1Queue];
  let changeOutputIndex: number | null = null;
  let minerFee = joinFeeNanoErg;

  const minChangeVal = changeMinErg(leftoverTokens);
  if (leftoverTokens.length > 0) {
    if (leftoverErg < minChangeVal) {
      throw new LithosRefusalError(
        `Insufficient ERG for change output carrying ${leftoverTokens.length} tokens (need ${minChangeVal.toString()} nanoERG).`
      );
    }
    changeOutputIndex = outputs.length;
    outputs.push({
      ergoTree: walletBook.changeTreeHex,
      creationHeight,
      value: leftoverErg.toString(),
      assets: leftoverTokens.map((t) => ({ tokenId: t.tokenId, amount: t.amount.toString() })),
      additionalRegisters: {}
    });
  } else if (leftoverErg >= minChangeVal) {
    changeOutputIndex = outputs.length;
    outputs.push({
      ergoTree: walletBook.changeTreeHex,
      creationHeight,
      value: leftoverErg.toString(),
      assets: [],
      additionalRegisters: {}
    });
  } else if (leftoverErg > 0n) {
    // Sub-MIN_BOX dust with zero leftover tokens safely absorbed into miner fee
    minerFee += leftoverErg;
  } else if (leftoverErg < 0n) {
    throw new LithosRefusalError("Insufficient ERG in wallet to fund Join and miner fee.");
  }

  outputs.push({
    ergoTree: LITHOS_MINER_FEE_ERGO_TREE,
    creationHeight,
    value: minerFee.toString(),
    assets: [],
    additionalRegisters: {}
  });

  // 8. Build Input 0 with strict extension key ordering `0, 2, 64, 65` (§6.3)
  const input0Extension: Record<string, string> = {};
  input0Extension["0"] = encodeVar0Join();
  input0Extension["2"] = encodeVar2PubKey(lenderInfo.pkHex);
  input0Extension["64"] = LITHOS_VAR64_EMISSION_SCRIPT_HEX;
  input0Extension["65"] = LITHOS_VAR65_ENFORCER_SCRIPT_HEX;

  const inputs: EIP12UnsignedInput[] = [
    toUnsignedInput(tip.box, input0Extension),
    ...funding.map((b) => toUnsignedInput(b, {}))
  ];

  // 9. Build explicit Nautilus v3 per-input signers map (§6.5)
  const signers: Record<number, string | null> = { 0: null };
  const signerAudit: ZcSignerAuditEntry[] = [
    {
      index: 0,
      boxId: tip.box.boxId,
      role: "protocol",
      contractLabel: "Lithos Emission Guard (v3)",
      ergoTree: tip.box.ergoTree,
      value: tip.box.value,
      signerAddress: null
    }
  ];

  for (let i = 1; i < inputs.length; i++) {
    const inp = inputs[i];
    const owner = walletBook.byTreeHex.get(inp.ergoTree.toLowerCase());
    if (!owner) {
      throw new LithosInvariantError(
        `Funding input #${i} (${inp.boxId}) does not match any address owned by the connected wallet.`
      );
    }
    signers[i] = owner;
    signerAudit.push({
      index: i,
      boxId: inp.boxId,
      role: "wallet",
      contractLabel: "Wallet Funding (P2PK)",
      ergoTree: inp.ergoTree,
      value: BigInt(inp.value),
      signerAddress: owner
    });
  }

  const unsignedTx: EIP12UnsignedTransaction = {
    inputs,
    dataInputs: [toDataInput(snapshot.config.box)],
    outputs
  };

  const built: BuiltLithosJoinTx = {
    unsignedTx,
    signers,
    signerAudit,
    lenderAddress: lenderAddress.trim(),
    lenderPubKeyHex: lenderInfo.pkHex,
    lenderKeyHash: lenderInfo.keyHash,
    position,
    permitLit,
    breakdown,
    minerFee,
    totalErgSpent: breakdown.queueBoxValue + minerFee,
    spentEmissionBoxId: tip.box.boxId,
    configBoxId: snapshot.config.box.boxId,
    changeOutputIndex
  };

  // 10. Independent post-build invariant verification
  assertJoinInvariants({
    built,
    snapshot,
    exclusionMap,
    walletBook,
    minValuePerByte,
    baseJoinFee: joinFeeNanoErg
  });

  return built;
}

/**
 * Independent post-build safety gate verifying EVERY §6.1–§6.3, ERG/token conservation,
 * extension order, duplicate-key, and destination invariant directly from the final tx.
 */
export function assertJoinInvariants(params: {
  readonly built: BuiltLithosJoinTx;
  readonly snapshot: LithosMarketSnapshot;
  readonly exclusionMap: ReadonlyMap<string, ExclusionEntry>;
  readonly walletBook: WalletAddressBook;
  readonly minValuePerByte?: bigint;
  readonly baseJoinFee?: bigint;
}): void {
  const {
    built,
    snapshot,
    exclusionMap,
    walletBook,
    minValuePerByte = MIN_VALUE_PER_BYTE,
    baseJoinFee = LITHOS_JOIN_TX_FEE
  } = params;
  const { unsignedTx, signers } = built;
  const { inputs, dataInputs, outputs } = unsignedTx;

  if (!snapshot.pinsValid) {
    throw new LithosInvariantError("Cannot authorize Join while contract pin check is invalid.");
  }
  if (!snapshot.joinSafe) {
    throw new LithosInvariantError("Cannot authorize Join on an unsafe/incomplete snapshot.");
  }
  if (exclusionMap.has(built.lenderKeyHash)) {
    throw new LithosInvariantError(
      `Duplicate key safety violation: ${built.lenderKeyHash} is present in exclusion set.`
    );
  }
  if (inputs.length < 2) {
    throw new LithosInvariantError("Join transaction must have emission input 0 plus >= 1 funding input.");
  }
  if (dataInputs.length !== 1) {
    throw new LithosInvariantError(`Join transaction must have exactly 1 data input (config box), got ${dataInputs.length}.`);
  }
  if (outputs.length < 3) {
    throw new LithosInvariantError("Join transaction must have emission successor, queue box, and miner fee output.");
  }

  // Verify Input 0 is the exact tip emission box & extension order is `0, 2, 64, 65`
  const inp0 = inputs[0];
  if (inp0.boxId.toLowerCase() !== snapshot.tipEmission.box.boxId.toLowerCase()) {
    throw new LithosInvariantError("Input 0 does not match scanned tip emission box.");
  }
  const extKeys = Object.keys(inp0.extension || {});
  if (
    extKeys.length !== JOIN_EXTENSION_KEY_ORDER.length ||
    extKeys.some((k, idx) => k !== JOIN_EXTENSION_KEY_ORDER[idx])
  ) {
    throw new LithosInvariantError(
      `Input 0 context extension keys must be exactly [0, 2, 64, 65], got [${extKeys.join(", ")}].`
    );
  }
  const extRecord = inp0.extension as Record<string, string>;
  if (extRecord["0"] !== "0200") {
    throw new LithosInvariantError(`Input 0 var 0 must be 0200 (Join), got ${extRecord["0"]}.`);
  }
  if (extRecord["2"] !== `07${built.lenderPubKeyHex}`) {
    throw new LithosInvariantError("Input 0 var 2 does not match lender public key.");
  }
  if (extRecord["64"] !== LITHOS_VAR64_EMISSION_SCRIPT_HEX) {
    throw new LithosInvariantError("Input 0 var 64 does not match pinned emission script.");
  }
  if (extRecord["65"] !== LITHOS_VAR65_ENFORCER_SCRIPT_HEX) {
    throw new LithosInvariantError("Input 0 var 65 does not match pinned enforcer script.");
  }

  // Verify Data Input 0 is the confirmed config box with pinned enforcer hash
  if (dataInputs[0].boxId.toLowerCase() !== snapshot.config.box.boxId.toLowerCase()) {
    throw new LithosInvariantError("Data input 0 does not match confirmed config box.");
  }
  if (snapshot.config.enforcerHashHex !== LITHOS_ENFORCER_SCRIPT_HASH) {
    throw new LithosInvariantError("Config R5 enforcer hash mismatch.");
  }

  // Verify funding inputs carry ZERO protocol tokens & no duplicate input boxIds
  const seenInputs = new Set<string>([inp0.boxId.toLowerCase()]);
  let totalInErg = BigInt(inp0.value);
  const allInTokens = tallyAssets(inp0.assets);

  for (let i = 1; i < inputs.length; i++) {
    const inp = inputs[i];
    const id = inp.boxId.toLowerCase();
    if (seenInputs.has(id)) {
      throw new LithosInvariantError(`Duplicate input boxId: ${id}`);
    }
    seenInputs.add(id);
    totalInErg += BigInt(inp.value);

    for (const a of inp.assets) {
      const tid = a.tokenId.toLowerCase();
      if (LITHOS_AVOID_FUNDING_TOKENS.has(tid)) {
        throw new LithosInvariantError(
          `Funding input #${i} carries forbidden protocol token ${tid.slice(0, 10)}…`
        );
      }
      allInTokens.set(tid, (allInTokens.get(tid) ?? 0n) + BigInt(a.amount));
    }
  }

  // Verify Output 0 (emission successor) by round-trip decoding
  const out0 = outputs[0];
  if (out0.ergoTree.toLowerCase() !== LITHOS_GUARD_TREE) {
    throw new LithosInvariantError("Output 0 ErgoTree is not the pinned guard tree.");
  }
  if (BigInt(out0.value) !== LITHOS_EMISSION_BOX_VALUE || BigInt(out0.value) !== BigInt(inp0.value)) {
    throw new LithosInvariantError("Output 0 ERG value must match spent emission box.");
  }
  if (out0.assets.length !== inp0.assets.length) {
    throw new LithosInvariantError("Output 0 token count must remain unchanged.");
  }
  for (let i = 0; i < out0.assets.length; i++) {
    if (out0.assets[i].tokenId.toLowerCase() !== inp0.assets[i].tokenId.toLowerCase()) {
      throw new LithosInvariantError(`Output 0 token order changed at index ${i}.`);
    }
    const inAmt = BigInt(inp0.assets[i].amount);
    const outAmt = BigInt(out0.assets[i].amount);
    const expected = i === 1 ? inAmt - 1n : inAmt;
    if (outAmt !== expected) {
      throw new LithosInvariantError(
        `Output 0 token[${i}] amount mismatch: got ${outAmt.toString()}, expected ${expected.toString()}.`
      );
    }
  }
  const decodedOut0 = decodeEmissionBox({
    boxId: "0".repeat(64),
    transactionId: "0".repeat(64),
    index: 0,
    value: BigInt(out0.value),
    creationHeight: out0.creationHeight,
    settlementHeight: out0.creationHeight,
    ergoTree: out0.ergoTree,
    assets: out0.assets.map((a) => ({ tokenId: a.tokenId, amount: BigInt(a.amount) })),
    additionalRegisters: (out0.additionalRegisters as Record<string, string>) || {}
  });
  if (
    decodedOut0.activations !== snapshot.tipEmission.activations ||
    decodedOut0.head !== snapshot.tipEmission.head ||
    decodedOut0.tail !== snapshot.tipEmission.tail + 1n ||
    out0.additionalRegisters.R5 !== inp0.additionalRegisters.R5
  ) {
    throw new LithosInvariantError("Output 0 emission registers failed round-trip invariant check.");
  }

  // Verify Output 1 (queue box) by round-trip decoding
  const out1 = outputs[1];
  const decodedOut1 = decodeQueueBox({
    boxId: "1".repeat(64),
    transactionId: "0".repeat(64),
    index: 1,
    value: BigInt(out1.value),
    creationHeight: out1.creationHeight,
    settlementHeight: out1.creationHeight,
    ergoTree: out1.ergoTree,
    assets: out1.assets.map((a) => ({ tokenId: a.tokenId, amount: BigInt(a.amount) })),
    additionalRegisters: (out1.additionalRegisters as Record<string, string>) || {}
  });
  if (decodedOut1.lenderKeyHash !== built.lenderKeyHash) {
    throw new LithosInvariantError("Output 1 R5 lender key hash mismatch.");
  }
  if (decodedOut1.extensionFlag !== 0) {
    throw new LithosInvariantError("Output 1 R6 extension flag must be 0.");
  }
  if (decodedOut1.position !== snapshot.tipEmission.tail) {
    throw new LithosInvariantError("Output 1 R7 position must equal tip emission tail.");
  }
  if (decodedOut1.permitLit !== built.permitLit) {
    throw new LithosInvariantError("Output 1 LIT permit amount does not match exact formula.");
  }
  if (built.permitLit === 0n && out1.assets.length !== 1) {
    throw new LithosInvariantError("Output 1 must omit LIT token when permit is 0.");
  }
  const minEnforcerVal =
    2_910_000_000n + decodedOut1.feeChannel + 4n * (decodedOut1.feeChannel - 5_000_000n);
  if (BigInt(out1.value) < minEnforcerVal) {
    throw new LithosInvariantError(
      `Output 1 value ${out1.value} is below enforcer minimum ${minEnforcerVal.toString()}.`
    );
  }

  // Verify ERG & exact zero-burn/zero-mint token conservation + box size bounds
  let totalOutErg = 0n;
  const allOutTokens = new Map<string, bigint>();
  for (let i = 0; i < outputs.length; i++) {
    const out = outputs[i];
    const val = BigInt(out.value);
    const size = boxCandidateSize(out, i);
    if (size > MAX_BOX_SIZE) {
      throw new LithosInvariantError(`Output #${i} size ${size} exceeds Ergo limit ${MAX_BOX_SIZE}.`);
    }
    const minVal = minBoxValue(out, i, minValuePerByte);
    if (val < minVal) {
      throw new LithosInvariantError(
        `Output #${i} value ${val.toString()} is below consensus minimum ${minVal.toString()}.`
      );
    }
    totalOutErg += val;
    for (const a of out.assets) {
      const tid = a.tokenId.toLowerCase();
      const amt = BigInt(a.amount);
      if (amt <= 0n) throw new LithosInvariantError(`Output #${i} has non-positive token amount.`);
      allOutTokens.set(tid, (allOutTokens.get(tid) ?? 0n) + amt);
    }
  }

  if (totalInErg !== totalOutErg) {
    throw new LithosInvariantError(
      `ERG conservation violated: in=${totalInErg.toString()} != out=${totalOutErg.toString()}.`
    );
  }

  const allTids = new Set([...allInTokens.keys(), ...allOutTokens.keys()]);
  for (const tid of allTids) {
    const inv = allInTokens.get(tid) ?? 0n;
    const outv = allOutTokens.get(tid) ?? 0n;
    if (inv !== outv) {
      throw new LithosInvariantError(
        `Token conservation violated for ${tid.slice(0, 10)}…: in=${inv.toString()} != out=${outv.toString()}.`
      );
    }
  }

  // Verify change destination belongs strictly to connected wallet
  if (built.changeOutputIndex !== null) {
    const ch = outputs[built.changeOutputIndex];
    if (!ch || !walletBook.byTreeHex.has(ch.ergoTree.toLowerCase())) {
      throw new LithosInvariantError("Change output does not go to an address owned by the connected wallet.");
    }
  }

  // Verify miner fee output (last output)
  const feeOut = outputs[outputs.length - 1];
  const feeVal = BigInt(feeOut.value);
  if (feeOut.ergoTree.toLowerCase() !== LITHOS_MINER_FEE_ERGO_TREE.toLowerCase()) {
    throw new LithosInvariantError("Last output must be the standard Ergo miner fee output.");
  }
  if (feeOut.assets.length !== 0) {
    throw new LithosInvariantError("Miner fee output must not carry tokens.");
  }
  if (feeVal < baseJoinFee || feeVal >= baseJoinFee + MIN_BOX) {
    throw new LithosInvariantError(`Miner fee ${feeVal.toString()} is outside safe bounds.`);
  }

  // Verify complete Nautilus v3 signers mapping
  if (Object.keys(signers).length !== inputs.length) {
    throw new LithosInvariantError("Nautilus v3 signers map count does not match input count.");
  }
  if (signers[0] !== null) {
    throw new LithosInvariantError("Input 0 (emission guard) MUST have signer=null.");
  }
  for (let i = 1; i < inputs.length; i++) {
    const expected = walletBook.byTreeHex.get(inputs[i].ergoTree.toLowerCase());
    if (!expected || signers[i] !== expected) {
      throw new LithosInvariantError(`Wallet input #${i} signer address mismatch.`);
    }
  }

  // Verify key IDs are valid 32-byte hex
  if (hex.decode(LITHOS_EMISSION_NFT).length !== 32 || hex.decode(LITHOS_CONFIG_NFT).length !== 32) {
    throw new LithosInvariantError("Invalid protocol NFT length.");
  }
}

/**
 * Post-sign verification (§6.3): asserts Nautilus did not reorder or alter Input 0's
 * context extension (`0, 2, 64, 65`) before broadcast.
 */
export function assertSignedJoinExtensionOrder(
  signedTx: SignedTransaction,
  expectedLenderPubKeyHex: string
): void {
  const inp0 = signedTx.inputs?.[0];
  if (!inp0) {
    throw new LithosInvariantError("Signed Join transaction is missing input 0.");
  }
  const rawExt = inp0.spendingProof?.extension as Record<string, string> | undefined;
  const ext =
    rawExt && typeof (rawExt as { values?: Record<string, string> }).values === "object"
      ? ((rawExt as unknown as { values: Record<string, string> }).values)
      : rawExt;
  if (!ext || typeof ext !== "object") {
    throw new LithosInvariantError("Signed Join input 0 is missing context extension.");
  }
  const keys = Object.keys(ext);
  if (
    keys.length !== JOIN_EXTENSION_KEY_ORDER.length ||
    keys.some((k, idx) => k !== JOIN_EXTENSION_KEY_ORDER[idx])
  ) {
    throw new LithosInvariantError(
      `Signed Join input 0 extension keys were altered/reordered: got [${keys.join(", ")}], expected [0, 2, 64, 65].`
    );
  }
  if (ext["0"]?.toLowerCase() !== "0200") {
    throw new LithosInvariantError("Signed Join var 0 was altered.");
  }
  if (ext["2"]?.toLowerCase() !== `07${expectedLenderPubKeyHex.toLowerCase()}`) {
    throw new LithosInvariantError("Signed Join var 2 lender pubkey was altered.");
  }
  if (ext["64"]?.toLowerCase() !== LITHOS_VAR64_EMISSION_SCRIPT_HEX) {
    throw new LithosInvariantError("Signed Join var 64 emission script was altered.");
  }
  if (ext["65"]?.toLowerCase() !== LITHOS_VAR65_ENFORCER_SCRIPT_HEX) {
    throw new LithosInvariantError("Signed Join var 65 enforcer script was altered.");
  }
}
