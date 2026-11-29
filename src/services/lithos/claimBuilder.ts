/**
 * SECURITY AUDIT BOUNDARY: Lithos Coinbase Scanner & EIP-27 Claim Transaction Builder.
 *
 * Implements EMISSIONS-IMPLEMENTATION.MD §7 (Rule 4 — Getting the funds back):
 *  - Discovers locked and matured coinbase reward boxes + block-fee boxes at each lender
 *    key's exact miner-reward ErgoTree:
 *      `100204a00b08cd || pk(33 bytes) || ea02d192a39a8cc7a70173007301`
 *  - Enforces the 720-block coinbase lock (`HEIGHT >= creationHeight + 720`).
 *  - Settles EIP-27 on mainnet:
 *      1. Burns 100% of re-emission tokens (`d9a2cc8a...`) carried by inputs.
 *      2. Pays exact equal nanoERG to `EIP27_PAY_TO_REEMISSION_TREE`.
 *  - Sweeps net ERG directly to a verified wallet-owned destination address.
 *  - Passes independent `assertClaimInvariants` before signing.
 */
import {
  BoxCandidate,
  EIP12UnsignedInput,
  EIP12UnsignedTransaction,
  Network,
  NonMandatoryRegisters
} from "@fleet-sdk/common";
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
  LithosHergmesStream,
  LithosHistoricalClient,
  LithosInvariantError,
  LithosRefusalError
} from "./client";
import {
  lenderKeyHashFromAddress,
  minerRewardAddressFromPubKey,
  minerRewardTreeFromPubKey
} from "./codec";
import {
  EIP27_PAY_TO_REEMISSION_TREE,
  EIP27_REEMISSION_TOKEN_ID,
  LITHOS_CLAIM_TX_FEE,
  LITHOS_COINBASE_LOCK_BLOCKS,
  LITHOS_MINER_FEE_ERGO_TREE
} from "./contracts";

export interface LithosLenderKeyInfo {
  readonly address: string;
  readonly pubKeyHex: string;
  readonly keyHash: string;
  readonly rewardTree: string;
  readonly rewardAddress: string;
}

export interface LithosCoinbaseBox {
  readonly box: ChainBox;
  readonly lenderAddress: string;
  readonly lenderPubKeyHex: string;
  readonly lenderKeyHash: string;
  readonly rewardTree: string;
  readonly rewardAddress: string;
  readonly grossNanoErg: bigint;
  /** Re-emission tokens owed back under EIP-27 (0n for block-fee boxes). */
  readonly reemissionOwedNanoErg: bigint;
  /** Net ERG value of this box after EIP-27 repayment (before tx fee). */
  readonly netNanoErg: bigint;
  readonly kind: "reward" | "fees";
  readonly unlockHeight: number;
  readonly blocksUntilUnlock: number;
  readonly matured: boolean;
  /** True iff the connected Nautilus wallet controls this lender key's P2PK address. */
  readonly ownedByWallet: boolean;
}

export interface BuildLithosClaimParams {
  readonly coinbases: readonly LithosCoinbaseBox[];
  readonly walletBook: WalletAddressBook;
  readonly walletUtxos: readonly ChainBox[];
  readonly currentHeight: number;
  readonly destinationAddress?: string;
  readonly minValuePerByte?: bigint;
  readonly claimFeeNanoErg?: bigint;
}

export interface BuiltLithosClaimTx {
  readonly unsignedTx: EIP12UnsignedTransaction;
  readonly signers: Record<number, string | null>;
  readonly signerAudit: readonly ZcSignerAuditEntry[];
  readonly claimedBoxes: readonly LithosCoinbaseBox[];
  readonly totalGrossNanoErg: bigint;
  readonly totalReemissionPaidNanoErg: bigint;
  readonly netReceivedNanoErg: bigint;
  readonly minerFee: bigint;
  readonly destinationAddress: string;
  readonly payoutOutputIndex: number;
}

async function mapPool<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const out = new Array<R>(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const idx = cursor++;
      out[idx] = await fn(items[idx]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return out;
}

export function buildLenderKeyInfoList(addresses: readonly string[]): LithosLenderKeyInfo[] {
  const seen = new Set<string>();
  const out: LithosLenderKeyInfo[] = [];
  for (const addr of addresses) {
    try {
      const info = lenderKeyHashFromAddress(addr, Network.Mainnet);
      if (seen.has(info.keyHash)) continue;
      seen.add(info.keyHash);
      out.push({
        address: addr.trim(),
        pubKeyHex: info.pkHex,
        keyHash: info.keyHash,
        rewardTree: minerRewardTreeFromPubKey(info.pkHex),
        rewardAddress: minerRewardAddressFromPubKey(info.pkHex, Network.Mainnet)
      });
    } catch {
      // Skip non-P2PK or invalid addresses
    }
  }
  return out;
}

/**
 * Scans unspent miner-reward boxes for every provided lender P2PK key.
 * Uses Hergmes REST when live (fast, zero Explorer rate limits), falling back to Explorer.
 */
export async function scanCoinbasesForLenderKeys(params: {
  readonly lenderKeys: readonly LithosLenderKeyInfo[];
  readonly currentHeight: number;
  readonly walletP2pkTrees: ReadonlySet<string>;
  readonly hergmesStream?: LithosHergmesStream | null;
  readonly explorer: LithosHistoricalClient;
  readonly signal?: AbortSignal;
}): Promise<LithosCoinbaseBox[]> {
  const { lenderKeys, currentHeight, walletP2pkTrees, hergmesStream, explorer, signal } = params;
  if (lenderKeys.length === 0) return [];

  const useHergmes = !!hergmesStream?.getRelay();

  const perKey = await mapPool(lenderKeys, 6, async (key) => {
    let boxes: ChainBox[];
    if (useHergmes && hergmesStream) {
      try {
        boxes = await hergmesStream.fetchUnspentByAddress(key.rewardAddress, signal);
      } catch {
        boxes = await explorer.fetchUnspentByErgoTreeExhaustive(key.rewardTree, signal);
      }
    } else {
      boxes = await explorer.fetchUnspentByErgoTreeExhaustive(key.rewardTree, signal);
    }

    const ownedByWallet = walletP2pkTrees.has(`0008cd${key.pubKeyHex}`);
    const mapped: LithosCoinbaseBox[] = [];
    for (const box of boxes) {
      if (box.ergoTree.toLowerCase() !== key.rewardTree) continue;
      const reemissionOwed = box.assets
        .filter((a) => a.tokenId.toLowerCase() === EIP27_REEMISSION_TOKEN_ID)
        .reduce((acc, a) => acc + a.amount, 0n);
      const unlockHeight = box.creationHeight + LITHOS_COINBASE_LOCK_BLOCKS;
      const blocksUntilUnlock = Math.max(0, unlockHeight - currentHeight);
      const matured = currentHeight >= unlockHeight;
      mapped.push({
        box,
        lenderAddress: key.address,
        lenderPubKeyHex: key.pubKeyHex,
        lenderKeyHash: key.keyHash,
        rewardTree: key.rewardTree,
        rewardAddress: key.rewardAddress,
        grossNanoErg: box.value,
        reemissionOwedNanoErg: reemissionOwed,
        netNanoErg: box.value - reemissionOwed,
        kind: reemissionOwed > 0n ? "reward" : "fees",
        unlockHeight,
        blocksUntilUnlock,
        matured,
        ownedByWallet
      });
    }
    return mapped;
  });

  const flat = perKey.flat();
  flat.sort((a, b) => {
    if (a.matured !== b.matured) return a.matured ? -1 : 1;
    return a.box.creationHeight - b.box.creationHeight;
  });
  return flat;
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

function toUnsignedInput(box: ChainBox): EIP12UnsignedInput {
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
    extension: {}
  };
}

/**
 * Builds an EIP-27-compliant claim transaction spending one or more matured coinbase
 * reward/fee boxes owned by the connected wallet.
 */
export function buildLithosClaimTx(params: BuildLithosClaimParams): BuiltLithosClaimTx {
  const {
    coinbases,
    walletBook,
    walletUtxos,
    currentHeight,
    destinationAddress,
    minValuePerByte = MIN_VALUE_PER_BYTE,
    claimFeeNanoErg = LITHOS_CLAIM_TX_FEE
  } = params;

  if (coinbases.length === 0) {
    throw new LithosRefusalError("Select at least one matured coinbase box to claim.");
  }
  if (!Number.isInteger(currentHeight) || currentHeight <= 0) {
    throw new LithosRefusalError(`Invalid current chain height: ${currentHeight}`);
  }

  const destAddr = (destinationAddress ?? walletBook.changeAddress).trim();
  const destInfo = lenderKeyHashFromAddress(destAddr, walletBook.network);
  if (!walletBook.byTreeHex.has(destInfo.p2pkTree)) {
    throw new LithosRefusalError("Claim destination address must belong to the connected wallet.");
  }

  // Deduplicate and verify maturity + wallet ownership of every coinbase box
  const seenIds = new Set<string>();
  const uniqueBoxes: LithosCoinbaseBox[] = [];
  let totalGross = 0n;
  let totalReemission = 0n;
  const nonReemissionTokens = new Map<string, bigint>();

  for (const cb of coinbases) {
    const id = cb.box.boxId.toLowerCase();
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    const expectedTree = minerRewardTreeFromPubKey(cb.lenderPubKeyHex);
    if (cb.box.ergoTree.toLowerCase() !== expectedTree) {
      throw new LithosRefusalError(`Box ${id.slice(0, 10)} does not match miner-reward script.`);
    }
    const unlockAt = cb.box.creationHeight + LITHOS_COINBASE_LOCK_BLOCKS;
    if (currentHeight < unlockAt) {
      throw new LithosRefusalError(
        `Coinbase box ${id.slice(0, 10)} is still locked for ${unlockAt - currentHeight} more blocks (unlocks at #${unlockAt}).`
      );
    }
    if (!walletBook.byTreeHex.has(`0008cd${cb.lenderPubKeyHex}`)) {
      throw new LithosRefusalError(
        `Connected wallet does not control lender key ${cb.lenderAddress.slice(0, 10)}… needed to sign this coinbase.`
      );
    }

    totalGross += cb.box.value;
    for (const a of cb.box.assets) {
      const tid = a.tokenId.toLowerCase();
      if (tid === EIP27_REEMISSION_TOKEN_ID) {
        totalReemission += a.amount;
      } else {
        nonReemissionTokens.set(tid, (nonReemissionTokens.get(tid) ?? 0n) + a.amount);
      }
    }
    uniqueBoxes.push(cb);
  }

  if (totalReemission > totalGross) {
    throw new LithosInvariantError(
      `Coinbase re-emission obligation (${totalReemission.toString()}) exceeds gross box ERG (${totalGross.toString()}).`
    );
  }

  // Check whether extra wallet funding is needed (e.g., claiming a small standalone fee box)
  let funding: ChainBox[] = [];
  let fundingErg = 0n;
  const initialNet = totalGross - totalReemission - claimFeeNanoErg;
  if (initialNet < MIN_BOX) {
    const needed = MIN_BOX - initialNet;
    try {
      funding = selectWalletFunding(walletUtxos, needed, [], {
        avoidTokens: new Set([EIP27_REEMISSION_TOKEN_ID]),
        excludeBoxIds: seenIds,
        walletBook
      });
    } catch (err) {
      throw new LithosRefusalError(
        err instanceof Error
          ? err.message
          : "Coinbase fee box is too small to cover miner fee + min box value without additional wallet ERG."
      );
    }
    for (const f of funding) {
      fundingErg += f.value;
      for (const a of f.assets) {
        const tid = a.tokenId.toLowerCase();
        nonReemissionTokens.set(tid, (nonReemissionTokens.get(tid) ?? 0n) + a.amount);
      }
    }
  }

  const carriedTokens: ChainAsset[] = Array.from(nonReemissionTokens.entries())
    .filter(([, amt]) => amt > 0n)
    .map(([tokenId, amount]) => ({ tokenId, amount }));

  const payoutErg = totalGross + fundingErg - totalReemission - claimFeeNanoErg;
  const minPayout = minBoxValue(
    {
      value: MIN_BOX,
      ergoTree: destInfo.p2pkTree,
      creationHeight: currentHeight,
      assets: carriedTokens,
      additionalRegisters: {}
    },
    totalReemission > 0n ? 1 : 0,
    minValuePerByte
  );

  if (payoutErg < minPayout) {
    throw new LithosRefusalError(
      `Net claim payout (${payoutErg.toString()} nanoERG) is below minimum box value (${minPayout.toString()} nanoERG).`
    );
  }

  // Build outputs: [optional EIP-27 pay-to-reemission, user payout, miner fee]
  const outputs: BoxCandidate<string>[] = [];
  if (totalReemission > 0n) {
    outputs.push({
      ergoTree: EIP27_PAY_TO_REEMISSION_TREE,
      creationHeight: currentHeight,
      value: totalReemission.toString(),
      assets: [], // Re-emission tokens MUST be burned, not carried!
      additionalRegisters: {}
    });
  }

  const payoutOutputIndex = outputs.length;
  outputs.push({
    ergoTree: destInfo.p2pkTree,
    creationHeight: currentHeight,
    value: payoutErg.toString(),
    assets: carriedTokens.map((t) => ({ tokenId: t.tokenId, amount: t.amount.toString() })),
    additionalRegisters: {}
  });

  outputs.push({
    ergoTree: LITHOS_MINER_FEE_ERGO_TREE,
    creationHeight: currentHeight,
    value: claimFeeNanoErg.toString(),
    assets: [],
    additionalRegisters: {}
  });

  // Build inputs & explicit signers mapping
  const inputs: EIP12UnsignedInput[] = [
    ...uniqueBoxes.map((cb) => toUnsignedInput(cb.box)),
    ...funding.map((f) => toUnsignedInput(f))
  ];

  const signers: Record<number, string | null> = {};
  const signerAudit: ZcSignerAuditEntry[] = [];

  for (let i = 0; i < uniqueBoxes.length; i++) {
    const cb = uniqueBoxes[i];
    const walletAddr = walletBook.byTreeHex.get(`0008cd${cb.lenderPubKeyHex}`)!;
    signers[i] = walletAddr;
    signerAudit.push({
      index: i,
      boxId: cb.box.boxId,
      role: "auth",
      contractLabel:
        cb.kind === "reward" ? "Miner Reward Box (EIP-27)" : "Miner Block Fees Box",
      ergoTree: cb.box.ergoTree,
      value: cb.box.value,
      signerAddress: walletAddr
    });
  }

  for (let j = 0; j < funding.length; j++) {
    const idx = uniqueBoxes.length + j;
    const f = funding[j];
    const walletAddr = walletBook.byTreeHex.get(f.ergoTree.toLowerCase());
    if (!walletAddr) {
      throw new LithosInvariantError(`Funding input #${idx} is not owned by the connected wallet.`);
    }
    signers[idx] = walletAddr;
    signerAudit.push({
      index: idx,
      boxId: f.boxId,
      role: "wallet",
      contractLabel: "Wallet Funding (P2PK)",
      ergoTree: f.ergoTree,
      value: f.value,
      signerAddress: walletAddr
    });
  }

  const unsignedTx: EIP12UnsignedTransaction = {
    inputs,
    dataInputs: [],
    outputs
  };

  const built: BuiltLithosClaimTx = {
    unsignedTx,
    signers,
    signerAudit,
    claimedBoxes: uniqueBoxes,
    totalGrossNanoErg: totalGross,
    totalReemissionPaidNanoErg: totalReemission,
    netReceivedNanoErg: totalGross - totalReemission - claimFeeNanoErg,
    minerFee: claimFeeNanoErg,
    destinationAddress: destAddr,
    payoutOutputIndex
  };

  assertClaimInvariants({
    built,
    walletBook,
    currentHeight,
    minValuePerByte,
    baseClaimFee: claimFeeNanoErg
  });

  return built;
}

/**
 * Independent post-build safety gate for EIP-27 Coinbase Claim transactions (§7.1).
 */
export function assertClaimInvariants(params: {
  readonly built: BuiltLithosClaimTx;
  readonly walletBook: WalletAddressBook;
  readonly currentHeight: number;
  readonly minValuePerByte?: bigint;
  readonly baseClaimFee?: bigint;
}): void {
  const {
    built,
    walletBook,
    currentHeight,
    minValuePerByte = MIN_VALUE_PER_BYTE,
    baseClaimFee = LITHOS_CLAIM_TX_FEE
  } = params;
  const { inputs, outputs } = built.unsignedTx;

  if (inputs.length === 0 || outputs.length < 2) {
    throw new LithosInvariantError("Claim transaction has invalid input/output counts.");
  }

  // 1. Verify maturity of every coinbase input and sum ERG & tokens
  const seen = new Set<string>();
  let totalInErg = 0n;
  const inTokens = new Map<string, bigint>();

  for (let i = 0; i < inputs.length; i++) {
    const inp = inputs[i];
    const id = inp.boxId.toLowerCase();
    if (seen.has(id)) throw new LithosInvariantError(`Duplicate input boxId: ${id}`);
    seen.add(id);

    if (i < built.claimedBoxes.length) {
      const unlockAt = inp.creationHeight + LITHOS_COINBASE_LOCK_BLOCKS;
      if (currentHeight < unlockAt) {
        throw new LithosInvariantError(
          `Coinbase input #${i} is not matured yet (height=${currentHeight} < unlock=${unlockAt}).`
        );
      }
    }

    totalInErg += BigInt(inp.value);
    for (const a of inp.assets) {
      const tid = a.tokenId.toLowerCase();
      inTokens.set(tid, (inTokens.get(tid) ?? 0n) + BigInt(a.amount));
    }
  }

  // 2. Verify outputs, box sizes, ERG conservation, and token burn rules
  let totalOutErg = 0n;
  const outTokens = new Map<string, bigint>();
  for (let i = 0; i < outputs.length; i++) {
    const out = outputs[i];
    const val = BigInt(out.value);
    const size = boxCandidateSize(out, i);
    if (size > MAX_BOX_SIZE) {
      throw new LithosInvariantError(`Claim output #${i} exceeds MAX_BOX_SIZE.`);
    }
    if (val < minBoxValue(out, i, minValuePerByte)) {
      throw new LithosInvariantError(`Claim output #${i} is below consensus minBoxValue.`);
    }
    totalOutErg += val;
    for (const a of out.assets) {
      const tid = a.tokenId.toLowerCase();
      const amt = BigInt(a.amount);
      if (amt <= 0n) throw new LithosInvariantError(`Claim output #${i} has non-positive token amount.`);
      outTokens.set(tid, (outTokens.get(tid) ?? 0n) + amt);
    }
  }

  if (totalInErg !== totalOutErg) {
    throw new LithosInvariantError(
      `Claim ERG conservation violated: in=${totalInErg.toString()} != out=${totalOutErg.toString()}.`
    );
  }

  // 3. EIP-27 exact re-emission burn & payment check (§7.1)
  const totalReemissionIn = inTokens.get(EIP27_REEMISSION_TOKEN_ID) ?? 0n;
  const totalReemissionOut = outTokens.get(EIP27_REEMISSION_TOKEN_ID) ?? 0n;
  if (totalReemissionOut !== 0n) {
    throw new LithosInvariantError(
      `EIP-27 violation: ${totalReemissionOut.toString()} re-emission tokens were NOT burned.`
    );
  }
  if (totalReemissionIn !== built.totalReemissionPaidNanoErg) {
    throw new LithosInvariantError("Re-emission burn total mismatch.");
  }
  if (totalReemissionIn > 0n) {
    const reemOut = outputs[0];
    if (reemOut.ergoTree.toLowerCase() !== EIP27_PAY_TO_REEMISSION_TREE) {
      throw new LithosInvariantError("Output 0 must be the EIP-27 pay-to-reemission ErgoTree.");
    }
    if (BigInt(reemOut.value) !== totalReemissionIn) {
      throw new LithosInvariantError(
        `EIP-27 payment mismatch: output 0 pays ${reemOut.value}, must equal exact burned re-emission tokens ${totalReemissionIn.toString()}.`
      );
    }
    if (reemOut.assets.length !== 0) {
      throw new LithosInvariantError("EIP-27 pay-to-reemission output must carry no tokens.");
    }
  }

  // Verify NO non-reemission tokens were burned or minted
  const allTids = new Set([...inTokens.keys(), ...outTokens.keys()]);
  for (const tid of allTids) {
    if (tid === EIP27_REEMISSION_TOKEN_ID) continue;
    const inv = inTokens.get(tid) ?? 0n;
    const outv = outTokens.get(tid) ?? 0n;
    if (inv !== outv) {
      throw new LithosInvariantError(
        `Unexpected token burn/mint in Claim tx for ${tid.slice(0, 10)}…`
      );
    }
  }

  // 4. Verify payout goes strictly to wallet-owned address
  const payoutOut = outputs[built.payoutOutputIndex];
  if (!payoutOut || !walletBook.byTreeHex.has(payoutOut.ergoTree.toLowerCase())) {
    throw new LithosInvariantError("Claim payout output does not go to a connected wallet address.");
  }

  // 5. Verify miner fee output
  const feeOut = outputs[outputs.length - 1];
  const feeVal = BigInt(feeOut.value);
  if (feeOut.ergoTree.toLowerCase() !== LITHOS_MINER_FEE_ERGO_TREE.toLowerCase()) {
    throw new LithosInvariantError("Claim last output must be the standard Ergo miner fee box.");
  }
  if (feeOut.assets.length !== 0) {
    throw new LithosInvariantError("Claim miner fee output must not carry tokens.");
  }
  if (feeVal < baseClaimFee || feeVal >= baseClaimFee + MIN_BOX) {
    throw new LithosInvariantError(`Claim miner fee ${feeVal.toString()} is outside safe bounds.`);
  }

  // 6. Verify every input has a non-null signer address in walletBook
  if (Object.keys(built.signers).length !== inputs.length) {
    throw new LithosInvariantError("Claim signers map size mismatch.");
  }
  for (let i = 0; i < inputs.length; i++) {
    const s = built.signers[i];
    if (typeof s !== "string" || !s) {
      throw new LithosInvariantError(`Claim input #${i} is missing a wallet signer address.`);
    }
  }
}
