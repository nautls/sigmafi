/**
 * SECURITY AUDIT BOUNDARY: Pure Lithos Sigma register codecs, P2PK key hashing,
 * permit/priority-fee arithmetic, and APR/wait estimators.
 *
 * Zero network, zero wallet, zero Vue/Pinia/DOM imports.
 * Every box decoder FAILS CLOSED (throws on malformed/unexpected registers or tokens).
 */
import { AddressType, ErgoAddress, Network } from "@fleet-sdk/core";
import { blake2b256, hex } from "@fleet-sdk/crypto";
import { decode, SByte, SGroupElement, SLong } from "@fleet-sdk/serializer";
import type { ChainBox } from "../zc/boxes";
import {
  LITHOS_ACTIVE_SET_SIZE,
  LITHOS_ASSUMED_NET_BLOCK_REWARD,
  LITHOS_BLOCKS_PER_DAY,
  LITHOS_CLAIM_TX_FEE,
  LITHOS_COLLATERAL_TOKEN_ID,
  LITHOS_COLLATERAL_TREE,
  LITHOS_CONFIG_NFT,
  LITHOS_DUST_BUDGET,
  LITHOS_EMISSION_NFT,
  LITHOS_ENFORCER_BASE_VALUE,
  LITHOS_GATE_TREE,
  LITHOS_GUARD_TREE,
  LITHOS_JOIN_TX_FEE,
  LITHOS_LIT_TOKEN_ID,
  LITHOS_PERMIT_RETURN_ERG,
  LITHOS_POOL_MULTIPLE,
  LITHOS_PRINCIPAL_FLOOR,
  LITHOS_PRIORITY_FEE_BREAKEVEN,
  LITHOS_PRIORITY_FEE_SOFT_MIN,
  LITHOS_QUEUE_TOKEN_ID,
  MINER_REWARD_TREE_PREFIX,
  MINER_REWARD_TREE_SUFFIX
} from "./contracts";

// ─── Domain Types ────────────────────────────────────────────────────────────

export interface LithosPermitParams {
  readonly floor: bigint;
  readonly ceiling: bigint;
  readonly slope: bigint;
}

export interface LithosConfigState {
  readonly box: ChainBox;
  readonly permit: LithosPermitParams;
  readonly enforcerHashHex: string;
  readonly collateralExtHashHex: string;
  readonly rollupHashHex: string;
}

export interface LithosEmissionState {
  readonly box: ChainBox;
  readonly activations: number;
  readonly activeKeyHashes: readonly string[];
  readonly head: bigint;
  readonly tail: bigint;
  readonly backlog: bigint;
  readonly queueTokenAmount: bigint;
  readonly collateralTokenAmount: bigint;
  readonly litEmissionRemaining: bigint;
}

export interface LithosQueueBox {
  readonly box: ChainBox;
  readonly feeChannel: bigint;
  readonly finderShare: bigint;
  readonly priorityFee: bigint;
  readonly lenderPubKeyHex: string;
  readonly lenderKeyHash: string;
  readonly lenderAddress: string;
  readonly extensionFlag: number;
  readonly position: bigint;
  readonly permitLit: bigint;
}

export interface LithosCollateralBox {
  readonly box: ChainBox;
  readonly feeChannel: bigint;
  readonly finderShare: bigint;
  readonly priorityFee: bigint;
  readonly lenderPubKeyHex: string;
  readonly lenderKeyHash: string;
  readonly lenderAddress: string;
  readonly extensionFlag: number;
  readonly rollupHashHex: string;
  readonly totalLitAmount: bigint;
}

export interface LithosProofOfSpendBox {
  readonly box: ChainBox;
  readonly retiredKeyHash: string;
  readonly minedHeight: number;
}

export interface LithosPriorityFeeBreakdown {
  readonly priorityFee: bigint;
  readonly finderShare: bigint;
  readonly poolShare: bigint;
  readonly r4FeeChannel: bigint;
  readonly queueBoxValue: bigint;
  readonly minContractValue: bigint;
  readonly belowSoftFloor: boolean;
  readonly exceedsBreakeven: boolean;
}

export interface LithosPositionEconomics {
  readonly principalFloor: bigint;
  readonly priorityFee: bigint;
  readonly joinFee: bigint;
  readonly claimFee: bigint;
  readonly totalErgPaid: bigint;
  readonly expectedGrossReturnErg: bigint;
  readonly expectedNetErg: bigint;
  readonly perCycleReturnPct: number;
  readonly estimatedWaitDays: number | null;
  readonly estimatedCycleDays: number | null;
  readonly estimatedAprPct: number | null;
}

// ─── P2PK Public Key Validation & Hashing (§4.1, §4.6, §7.1) ─────────────────

const COMPRESSED_SECP256K1_PK_RE = /^(02|03)[0-9a-f]{64}$/;
const P2PK_TREE_RE = /^0008cd(02|03)[0-9a-f]{64}$/;
const SIGMA_PROP_P2PK_RE = /^08cd(02|03)[0-9a-f]{64}$/;

export function isValidCompressedPubKeyHex(pkHex: string): boolean {
  const clean = pkHex.trim().toLowerCase();
  if (!COMPRESSED_SECP256K1_PK_RE.test(clean)) return false;
  // Reject all-zero X coordinate (identity / invalid curve point)
  if (/^(02|03)0{64}$/.test(clean)) return false;
  return true;
}

/**
 * Validates that `address` is a plain mainnet (or `expectedNetwork`) P2PK address
 * and extracts its 33-byte compressed secp256k1 public key in lowercase hex.
 */
export function extractP2pkPubKeyHex(
  address: string,
  expectedNetwork: Network = Network.Mainnet
): string {
  const clean = address.trim();
  if (!clean) {
    throw new Error("Lender address is empty.");
  }
  let parsed: ErgoAddress;
  try {
    parsed = ErgoAddress.fromBase58(clean);
  } catch {
    throw new Error(`Invalid Ergo address: ${clean}`);
  }
  if (parsed.network !== expectedNetwork) {
    throw new Error(
      `Address ${clean} is on the wrong network (expected ${
        expectedNetwork === Network.Mainnet ? "mainnet" : "testnet"
      }).`
    );
  }
  if (parsed.type !== AddressType.P2PK) {
    throw new Error("Lender address must be a plain P2PK address (not P2S/P2SH).");
  }
  const tree = parsed.ergoTree.toLowerCase();
  if (!P2PK_TREE_RE.test(tree)) {
    throw new Error("Lender address does not encode a valid compressed P2PK key.");
  }
  const pk = tree.slice(6);
  if (!isValidCompressedPubKeyHex(pk)) {
    throw new Error("Lender public key is invalid or the identity point.");
  }
  return pk;
}

/**
 * Computes the Lithos active-set hashed lender key (§4.1):
 * `blake2b256(0x00 || 0x08 || 0xcd || pk)`.
 */
export function lenderKeyHashFromPubKey(pkHex: string): string {
  const clean = pkHex.trim().toLowerCase();
  if (!isValidCompressedPubKeyHex(clean)) {
    throw new Error(`Invalid compressed public key: ${pkHex}`);
  }
  return hex.encode(blake2b256(hex.decode(`0008cd${clean}`))).toLowerCase();
}

export function lenderKeyHashFromAddress(
  address: string,
  expectedNetwork: Network = Network.Mainnet
): { readonly pkHex: string; readonly keyHash: string; readonly p2pkTree: string } {
  const pkHex = extractP2pkPubKeyHex(address, expectedNetwork);
  const p2pkTree = `0008cd${pkHex}`;
  const keyHash = hex.encode(blake2b256(hex.decode(p2pkTree))).toLowerCase();
  return { pkHex, keyHash, p2pkTree };
}

export function p2pkAddressFromPubKey(
  pkHex: string,
  network: Network = Network.Mainnet
): string {
  const clean = pkHex.trim().toLowerCase();
  if (!isValidCompressedPubKeyHex(clean)) {
    throw new Error(`Invalid compressed public key: ${pkHex}`);
  }
  return ErgoAddress.fromErgoTree(`0008cd${clean}`, network).toString();
}

/**
 * Decodes a queue/collateral box's R5 `SigmaProp` register (`08cd || pk`)
 * and returns its pubkey, mainnet address, and active-set blake2b256 hash.
 */
export function decodeLenderSigmaPropHex(
  r5Hex: string,
  network: Network = Network.Mainnet
): { readonly pkHex: string; readonly keyHash: string; readonly address: string } {
  const clean = r5Hex.trim().toLowerCase();
  if (!SIGMA_PROP_P2PK_RE.test(clean)) {
    throw new Error(`R5 is not a plain P2PK SigmaProp: ${r5Hex.slice(0, 20)}`);
  }
  const pkHex = clean.slice(4);
  if (!isValidCompressedPubKeyHex(pkHex)) {
    throw new Error("R5 contains an invalid compressed public key.");
  }
  const keyHash = lenderKeyHashFromPubKey(pkHex);
  const address = p2pkAddressFromPubKey(pkHex, network);
  return { pkHex, keyHash, address };
}

/**
 * Derives Ergo's miner-reward script ErgoTree for a lender public key (§7.1):
 * `100204a00b08cd || pk(33 bytes) || ea02d192a39a8cc7a70173007301`
 */
export function minerRewardTreeFromPubKey(pkHex: string): string {
  const clean = pkHex.trim().toLowerCase();
  if (!isValidCompressedPubKeyHex(clean)) {
    throw new Error(`Invalid compressed public key for miner-reward script: ${pkHex}`);
  }
  return `${MINER_REWARD_TREE_PREFIX}${clean}${MINER_REWARD_TREE_SUFFIX}`;
}

export function minerRewardAddressFromPubKey(
  pkHex: string,
  network: Network = Network.Mainnet
): string {
  return ErgoAddress.fromErgoTree(minerRewardTreeFromPubKey(pkHex), network).toString();
}

// ─── Join Register & Extension Encoders (§6.1, §6.3) ─────────────────────────

export function encodeJoinR4(finderShareNanoErg: bigint): string {
  if (finderShareNanoErg < 0n) {
    throw new Error("Finder share cannot be negative.");
  }
  return SLong(LITHOS_DUST_BUDGET + finderShareNanoErg).toHex().toLowerCase();
}

export function encodeJoinR5(pkHex: string): string {
  const clean = pkHex.trim().toLowerCase();
  if (!isValidCompressedPubKeyHex(clean)) {
    throw new Error("Invalid compressed public key for R5.");
  }
  return `08cd${clean}`;
}

export function encodeJoinR6(): string {
  return SByte(0).toHex().toLowerCase(); // "0200"
}

export function encodeJoinR7(position: bigint): string {
  if (position < 0n) {
    throw new Error("Queue position cannot be negative.");
  }
  return SLong(position).toHex().toLowerCase();
}

export function encodeVar0Join(): string {
  return SByte(0).toHex().toLowerCase(); // "0200"
}

export function encodeVar2PubKey(pkHex: string): string {
  const clean = pkHex.trim().toLowerCase();
  if (!isValidCompressedPubKeyHex(clean)) {
    throw new Error("Invalid compressed public key for var 2.");
  }
  return SGroupElement(hex.decode(clean)).toHex().toLowerCase(); // "07" + pk
}

// ─── Sigma Register Decode Helpers (Fail-Closed) ─────────────────────────────

function requireReg(box: ChainBox, key: "R4" | "R5" | "R6" | "R7" | "R8" | "R9"): string {
  const val = box.additionalRegisters[key];
  if (typeof val !== "string" || val.trim().length === 0) {
    throw new Error(`Box ${box.boxId.slice(0, 10)} is missing required register ${key}.`);
  }
  return val.trim().toLowerCase();
}

function decodeIntReg(box: ChainBox, key: "R4" | "R5" | "R6" | "R7"): number {
  const raw = requireReg(box, key);
  const parsed = decode<number>(raw);
  if (!parsed || parsed.type.code !== 0x04 || typeof parsed.data !== "number") {
    throw new Error(`Box ${box.boxId.slice(0, 10)} register ${key} is not a valid SInt.`);
  }
  return parsed.data;
}

function decodeByteReg(box: ChainBox, key: "R6" | "R7"): number {
  const raw = requireReg(box, key);
  const parsed = decode<number>(raw);
  if (!parsed || parsed.type.code !== 0x02 || typeof parsed.data !== "number") {
    throw new Error(`Box ${box.boxId.slice(0, 10)} register ${key} is not a valid SByte.`);
  }
  return parsed.data;
}

function decodeLongReg(box: ChainBox, key: "R4" | "R6" | "R7"): bigint {
  const raw = requireReg(box, key);
  const parsed = decode<bigint>(raw);
  if (!parsed || parsed.type.code !== 0x05 || typeof parsed.data !== "bigint") {
    throw new Error(`Box ${box.boxId.slice(0, 10)} register ${key} is not a valid SLong.`);
  }
  return parsed.data;
}

function decodeBytesReg(box: ChainBox, key: "R4" | "R5" | "R6" | "R7" | "R8"): Uint8Array {
  const raw = requireReg(box, key);
  const parsed = decode<Uint8Array>(raw);
  if (!parsed || !(parsed.data instanceof Uint8Array)) {
    throw new Error(`Box ${box.boxId.slice(0, 10)} register ${key} is not a valid Coll[Byte].`);
  }
  return parsed.data;
}

function decodeLongsReg(box: ChainBox, key: "R4"): bigint[] {
  const raw = requireReg(box, key);
  const parsed = decode<bigint[]>(raw);
  if (
    !parsed ||
    !Array.isArray(parsed.data) ||
    !parsed.data.every((x) => typeof x === "bigint")
  ) {
    throw new Error(`Box ${box.boxId.slice(0, 10)} register ${key} is not a valid Coll[Long].`);
  }
  return parsed.data;
}

function decodeBytesListReg(box: ChainBox, key: "R5"): Uint8Array[] {
  const raw = requireReg(box, key);
  const parsed = decode<Uint8Array[]>(raw);
  if (
    !parsed ||
    !Array.isArray(parsed.data) ||
    !parsed.data.every((x) => x instanceof Uint8Array)
  ) {
    throw new Error(
      `Box ${box.boxId.slice(0, 10)} register ${key} is not a valid Coll[Coll[Byte]].`
    );
  }
  return parsed.data;
}

// ─── Protocol Box Classifiers & Decoders (§1.2) ──────────────────────────────

export function isEmissionBox(box: ChainBox): boolean {
  return (
    box.ergoTree.toLowerCase() === LITHOS_GUARD_TREE &&
    box.assets.length >= 3 &&
    box.assets[0].tokenId.toLowerCase() === LITHOS_EMISSION_NFT &&
    box.assets[0].amount === 1n
  );
}

export function isConfigBox(box: ChainBox): boolean {
  return (
    box.assets.length >= 1 &&
    box.assets[0].tokenId.toLowerCase() === LITHOS_CONFIG_NFT &&
    box.assets[0].amount === 1n
  );
}

/** Queue box: gate tree, queue token × 1 at token 0. */
export function isQueueBox(box: ChainBox): boolean {
  return (
    box.ergoTree.toLowerCase() === LITHOS_GATE_TREE &&
    box.assets.length >= 1 &&
    box.assets[0].tokenId.toLowerCase() === LITHOS_QUEUE_TOKEN_ID &&
    box.assets[0].amount === 1n
  );
}

/** Collateral box: collateral tree, collateral token × 1 at token 0. */
export function isCollateralBox(box: ChainBox): boolean {
  return (
    box.ergoTree.toLowerCase() === LITHOS_COLLATERAL_TREE &&
    box.assets.length >= 1 &&
    box.assets[0].tokenId.toLowerCase() === LITHOS_COLLATERAL_TOKEN_ID &&
    box.assets[0].amount === 1n
  );
}

/** Proof-of-spend box: gate tree, collateral token × 1 at token 0, ONLY R4 set. */
export function isProofOfSpendBox(box: ChainBox): boolean {
  if (box.ergoTree.toLowerCase() !== LITHOS_GATE_TREE) return false;
  if (
    box.assets.length < 1 ||
    box.assets[0].tokenId.toLowerCase() !== LITHOS_COLLATERAL_TOKEN_ID ||
    box.assets[0].amount !== 1n
  ) {
    return false;
  }
  const regs = box.additionalRegisters;
  return (
    typeof regs.R4 === "string" &&
    regs.R4.length > 0 &&
    !regs.R5 &&
    !regs.R6 &&
    !regs.R7 &&
    !regs.R8 &&
    !regs.R9
  );
}

export function decodeEmissionBox(box: ChainBox): LithosEmissionState {
  if (!isEmissionBox(box)) {
    throw new Error(`Box ${box.boxId.slice(0, 10)} is not a valid Lithos emission box.`);
  }
  if (box.assets[1].tokenId.toLowerCase() !== LITHOS_QUEUE_TOKEN_ID) {
    throw new Error("Emission box token[1] is not the pinned queue token.");
  }
  if (box.assets[2].tokenId.toLowerCase() !== LITHOS_COLLATERAL_TOKEN_ID) {
    throw new Error("Emission box token[2] is not the pinned collateral token.");
  }

  const activations = decodeIntReg(box, "R4");
  const rawKeys = decodeBytesListReg(box, "R5");
  const head = decodeLongReg(box, "R6");
  const tail = decodeLongReg(box, "R7");

  if (head < 0n || tail < head) {
    throw new Error(`Invalid emission queue bounds: head=${head.toString()}, tail=${tail.toString()}.`);
  }
  if (rawKeys.length > LITHOS_ACTIVE_SET_SIZE) {
    throw new Error(`Emission R5 exceeds max active set size (${rawKeys.length} > 100).`);
  }

  const activeKeyHashes: string[] = [];
  const seen = new Set<string>();
  for (const item of rawKeys) {
    if (item.length !== 32) {
      throw new Error(`Emission R5 contains non-32-byte key hash (len=${item.length}).`);
    }
    const h = hex.encode(item).toLowerCase();
    if (seen.has(h)) {
      throw new Error(`Emission R5 contains duplicate active key hash: ${h}`);
    }
    seen.add(h);
    activeKeyHashes.push(h);
  }

  const litAsset = box.assets.find((a) => a.tokenId.toLowerCase() === LITHOS_LIT_TOKEN_ID);

  return {
    box,
    activations,
    activeKeyHashes,
    head,
    tail,
    backlog: tail - head,
    queueTokenAmount: box.assets[1].amount,
    collateralTokenAmount: box.assets[2].amount,
    litEmissionRemaining: litAsset ? litAsset.amount : 0n
  };
}

export function decodeConfigBox(box: ChainBox): LithosConfigState {
  if (!isConfigBox(box)) {
    throw new Error(`Box ${box.boxId.slice(0, 10)} is not a valid Lithos config box.`);
  }
  const params = decodeLongsReg(box, "R4");
  if (params.length !== 3) {
    throw new Error(`Config R4 must contain [floor, ceiling, slope], got ${params.length} items.`);
  }
  const [floor, ceiling, slope] = params;
  if (floor < 0n || ceiling < floor || slope < 0n) {
    throw new Error(
      `Invalid config permit parameters: [${floor.toString()}, ${ceiling.toString()}, ${slope.toString()}].`
    );
  }

  const enforcerBytes = decodeBytesReg(box, "R5");
  if (enforcerBytes.length !== 32) {
    throw new Error(`Config R5 enforcer hash must be 32 bytes, got ${enforcerBytes.length}.`);
  }
  const collateralExtBytes = decodeBytesReg(box, "R6");
  const rollupBytes = decodeBytesReg(box, "R7");

  return {
    box,
    permit: { floor, ceiling, slope },
    enforcerHashHex: hex.encode(enforcerBytes).toLowerCase(),
    collateralExtHashHex: hex.encode(collateralExtBytes).toLowerCase(),
    rollupHashHex: hex.encode(rollupBytes).toLowerCase()
  };
}

export function decodeQueueBox(box: ChainBox): LithosQueueBox {
  if (!isQueueBox(box)) {
    throw new Error(`Box ${box.boxId.slice(0, 10)} is not a valid Lithos queue box.`);
  }
  if (box.assets.length > 2) {
    throw new Error(`Queue box ${box.boxId.slice(0, 10)} has more than 2 tokens.`);
  }
  let permitLit = 0n;
  if (box.assets.length === 2) {
    if (box.assets[1].tokenId.toLowerCase() !== LITHOS_LIT_TOKEN_ID) {
      throw new Error(`Queue box ${box.boxId.slice(0, 10)} token[1] is not LIT.`);
    }
    permitLit = box.assets[1].amount;
  }

  const feeChannel = decodeLongReg(box, "R4");
  const r5 = decodeLenderSigmaPropHex(requireReg(box, "R5"));
  const extensionFlag = decodeByteReg(box, "R6");
  const position = decodeLongReg(box, "R7");

  if (box.additionalRegisters.R8 || box.additionalRegisters.R9) {
    throw new Error(`Queue box ${box.boxId.slice(0, 10)} has unexpected R8/R9 registers.`);
  }
  if (feeChannel < LITHOS_DUST_BUDGET) {
    throw new Error(`Queue box ${box.boxId.slice(0, 10)} R4 below 5,000,000 dust budget.`);
  }
  if (position < 0n) {
    throw new Error(`Queue box ${box.boxId.slice(0, 10)} has negative R7 position.`);
  }

  const finderShare = feeChannel - LITHOS_DUST_BUDGET;
  const priorityFee = box.value > LITHOS_PRINCIPAL_FLOOR ? box.value - LITHOS_PRINCIPAL_FLOOR : 0n;

  return {
    box,
    feeChannel,
    finderShare,
    priorityFee,
    lenderPubKeyHex: r5.pkHex,
    lenderKeyHash: r5.keyHash,
    lenderAddress: r5.address,
    extensionFlag,
    position,
    permitLit
  };
}

export function decodeCollateralBox(box: ChainBox): LithosCollateralBox {
  if (!isCollateralBox(box)) {
    throw new Error(`Box ${box.boxId.slice(0, 10)} is not a valid Lithos collateral box.`);
  }
  const feeChannel = decodeLongReg(box, "R4");
  const r5 = decodeLenderSigmaPropHex(requireReg(box, "R5"));
  const extensionFlag = decodeByteReg(box, "R7");
  const rollupBytes = decodeBytesReg(box, "R8");
  const litAsset = box.assets.find((a) => a.tokenId.toLowerCase() === LITHOS_LIT_TOKEN_ID);
  const finderShare = feeChannel > LITHOS_DUST_BUDGET ? feeChannel - LITHOS_DUST_BUDGET : 0n;
  const priorityFee = box.value > LITHOS_PRINCIPAL_FLOOR ? box.value - LITHOS_PRINCIPAL_FLOOR : 0n;

  return {
    box,
    feeChannel,
    finderShare,
    priorityFee,
    lenderPubKeyHex: r5.pkHex,
    lenderKeyHash: r5.keyHash,
    lenderAddress: r5.address,
    extensionFlag,
    rollupHashHex: hex.encode(rollupBytes).toLowerCase(),
    totalLitAmount: litAsset ? litAsset.amount : 0n
  };
}

export function decodeProofOfSpendBox(box: ChainBox): LithosProofOfSpendBox {
  if (!isProofOfSpendBox(box)) {
    throw new Error(`Box ${box.boxId.slice(0, 10)} is not a valid Lithos proof-of-spend box.`);
  }
  const hashBytes = decodeBytesReg(box, "R4");
  if (hashBytes.length !== 32) {
    throw new Error(
      `Proof-of-spend box ${box.boxId.slice(0, 10)} R4 must be 32 bytes, got ${hashBytes.length}.`
    );
  }
  return {
    box,
    retiredKeyHash: hex.encode(hashBytes).toLowerCase(),
    minedHeight: box.creationHeight
  };
}

// ─── Permit, Priority Fee & Economics Math (§2.1 – §2.6) ─────────────────────

/**
 * Exact BigInt permit formula (§2.3):
 * `permit = min(ceiling, floor + slope * backlog)`.
 */
export function computePermit(params: LithosPermitParams, backlog: bigint): bigint {
  if (backlog < 0n) {
    throw new Error("Backlog cannot be negative.");
  }
  const scaled = params.floor + params.slope * backlog;
  return scaled < params.ceiling ? scaled : params.ceiling;
}

export function computeSteppedPermits(
  params: LithosPermitParams,
  startBacklog: bigint,
  count: number
): { readonly perPosition: readonly bigint[]; readonly totalPermit: bigint } {
  const n = Math.max(0, Math.floor(count));
  const perPosition: bigint[] = [];
  let totalPermit = 0n;
  for (let i = 0; i < n; i++) {
    const p = computePermit(params, startBacklog + BigInt(i));
    perPosition.push(p);
    totalPermit += p;
  }
  return { perPosition, totalPermit };
}

/**
 * Priority fee derivation matching Lithos Client (§2.2):
 * `f = floor(p / 5)`, `R4 = 5_000_000 + f`, `value = 2_915_000_000 + p`.
 */
export function computePriorityFeeBreakdown(priorityFeeNanoErg: bigint): LithosPriorityFeeBreakdown {
  if (priorityFeeNanoErg < 0n) {
    throw new Error("Priority fee cannot be negative.");
  }
  const finderShare = priorityFeeNanoErg / 5n;
  const poolShare = priorityFeeNanoErg - finderShare;
  const r4FeeChannel = LITHOS_DUST_BUDGET + finderShare;
  const queueBoxValue = LITHOS_PRINCIPAL_FLOOR + priorityFeeNanoErg;
  const minContractValue =
    LITHOS_ENFORCER_BASE_VALUE + r4FeeChannel + LITHOS_POOL_MULTIPLE * finderShare;

  return {
    priorityFee: priorityFeeNanoErg,
    finderShare,
    poolShare,
    r4FeeChannel,
    queueBoxValue,
    minContractValue,
    belowSoftFloor: priorityFeeNanoErg > 0n && priorityFeeNanoErg < LITHOS_PRIORITY_FEE_SOFT_MIN,
    exceedsBreakeven: priorityFeeNanoErg > LITHOS_PRIORITY_FEE_BREAKEVEN
  };
}

/**
 * Per-position profit, cycle time, and annualised return (§2.5 – §2.6).
 * Returns `null` wait/APR when `blocksPerDay` is null or <= 0 (zero measured blocks).
 */
export function computePositionEconomics(params: {
  readonly priorityFee: bigint;
  readonly permitLit: bigint;
  readonly backlogAtJoin: bigint;
  readonly activeSetCount: number;
  readonly blocksPerDay: number | null;
  readonly joinFee?: bigint;
  readonly claimFee?: bigint;
  readonly assumedBlockFeesNanoErg?: bigint;
}): LithosPositionEconomics {
  const joinFee = params.joinFee ?? LITHOS_JOIN_TX_FEE;
  const claimFee = params.claimFee ?? LITHOS_CLAIM_TX_FEE;
  const blockFees = params.assumedBlockFeesNanoErg ?? 0n;
  const permitDustReturn = params.permitLit > 0n ? LITHOS_PERMIT_RETURN_ERG : 0n;

  const totalErgPaid = LITHOS_PRINCIPAL_FLOOR + params.priorityFee + joinFee;
  const expectedGrossReturnErg = LITHOS_ASSUMED_NET_BLOCK_REWARD + blockFees + permitDustReturn;
  const expectedNetErg = expectedGrossReturnErg - totalErgPaid - claimFee;

  const paidNum = Number(totalErgPaid);
  const netNum = Number(expectedNetErg);
  const perCycleReturnPct = paidNum > 0 ? (netNum / paidNum) * 100 : 0;

  let estimatedWaitDays: number | null = null;
  let estimatedCycleDays: number | null = null;
  let estimatedAprPct: number | null = null;

  if (params.blocksPerDay !== null && params.blocksPerDay > 0) {
    // Once active set is full (100), wait = (backlog + A) / L; while filling (< 100),
    // Activate needs no PoS box, so wait is roughly (backlog + activeSetCount + 1) / L
    // capped at active set size when backlog is 0.
    const effectiveActive = Math.min(
      LITHOS_ACTIVE_SET_SIZE,
      Math.max(1, params.activeSetCount)
    );
    const positionsAhead = Number(params.backlogAtJoin) + effectiveActive;
    estimatedWaitDays = positionsAhead / params.blocksPerDay;
    estimatedCycleDays = estimatedWaitDays + LITHOS_BLOCKS_PER_DAY / LITHOS_BLOCKS_PER_DAY; // +1 day (720-block coinbase lock)
    if (estimatedCycleDays > 0 && paidNum > 0) {
      estimatedAprPct = (netNum / paidNum) * (365 / estimatedCycleDays) * 100;
    }
  }

  return {
    principalFloor: LITHOS_PRINCIPAL_FLOOR,
    priorityFee: params.priorityFee,
    joinFee,
    claimFee,
    totalErgPaid,
    expectedGrossReturnErg,
    expectedNetErg,
    perCycleReturnPct,
    estimatedWaitDays,
    estimatedCycleDays,
    estimatedAprPct
  };
}
