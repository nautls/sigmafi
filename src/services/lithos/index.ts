/**
 * ============================================================================
 * LITHOS COLLATERAL MARKET — ISOLATED MAINNET TRANSACTION & SAFETY SUBSYSTEM
 * ============================================================================
 *
 * Security Audit Map (zero Vue/Pinia/DOM imports in this directory):
 *
 *  1. contracts.ts    — Pinned mainnet NFTs, tokens, ErgoTrees, vars 64/65, blake2b256 hashes,
 *                       and `verifyPinnedConstants()` governance kill-switch.
 *  2. codec.ts        — Pure Sigma register codecs, strict P2PK key hashing, miner-reward
 *                       script derivation, permit/priority-fee math, and APR/wait estimators.
 *  3. client.ts       — BigInt-safe JSON parser, Hergmes 4-key live stream (Guard, Gate,
 *                       Collateral, Config), and Explorer API v1 historical retiring-hold client.
 *  4. scanner.ts      — Exhaustive pre-flight scanner (§4.3–§4.5), mempool emission chain walk,
 *                       50-block retiring-key hold sync guard, and live block-rate L calculator.
 *  5. analytics.ts    — Pure fee-book stats, clearance map, highest-bid/clearance APR calculators,
 *                       and Explorer-backed settlement & daily block tx-fee history loaders.
 *  6. joinBuilder.ts  — Pure Join tx builder, strict `0, 2, 64, 65` extension order, Nautilus v3
 *                       per-input signers, and independent `assertJoinInvariants` safety gate.
 *  7. claimBuilder.ts — Coinbase box discovery and EIP-27 claim builder + `assertClaimInvariants`.
 *  8. executor.ts     — Full §8 Join & §7 Claim execution orchestrator.
 * ============================================================================
 */
export * from "./contracts";
export * from "./codec";
export * from "./client";
export * from "./scanner";
export * from "./analytics";
export * from "./joinBuilder";
export * from "./claimBuilder";
export * from "./executor";
