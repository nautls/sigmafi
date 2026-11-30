/**
 * Thin application glue connecting Pinia's `useWalletStore()` and `useLithosStore()`
 * to the isolated Lithos Collateral Market subsystem (`src/services/lithos/`).
 *
 * Enforces `DISABLE_LITHOS_TX_SIGNING` at the signing/submission boundary so preview
 * mode can inspect live scans, key availability, and dry-run quotes without signing.
 */
import { DISABLE_LITHOS_TX_SIGNING, LITHOS_TX_SIGNING_DISABLED_MESSAGE } from "@/constants";
import {
  ExecuteLithosClaimParams,
  ExecuteLithosJoinParams,
  formatLithosError,
  LithosClaimResult,
  LithosConflictError,
  LithosExecDeps,
  LithosJoinResult,
  LithosWalletAdapter,
  executeLithosClaim as rawExecuteLithosClaim,
  executeLithosJoin as rawExecuteLithosJoin
} from "@/services/lithos";
import type { useLithosStore } from "@/stories/lithosStore";
import type { useWalletStore } from "@/stories/walletStore";
import { getNetworkType } from "@/utils";

export { formatLithosError };
export type { ExecuteLithosClaimParams, ExecuteLithosJoinParams, LithosClaimResult, LithosJoinResult };

export function createLithosExecDeps(
  wallet: ReturnType<typeof useWalletStore>,
  lithos: ReturnType<typeof useLithosStore>
): LithosExecDeps {
  const { sourceMode, explorerUrl } = lithos;
  function assertJoinSource() {
    if (lithos.sourceMode !== sourceMode || lithos.explorerUrl !== explorerUrl) {
      throw new LithosConflictError("The data source changed during Join. Review the updated quote.");
    }
  }

  const walletAdapter: LithosWalletAdapter = {
    network: getNetworkType(),
    async getAddresses() {
      const [changeAddress, usedAddresses, unusedAddresses] = await Promise.all([
        wallet.getChangeAddress(),
        wallet.getUsedAddresses(),
        wallet.getUnusedAddresses()
      ]);
      return { changeAddress, usedAddresses, unusedAddresses };
    },
    async getUtxos(force = false) {
      return wallet.getBoxes(force);
    },
    async getCurrentHeight() {
      return wallet.getCurrentHeight();
    },
    async signTx(unsignedTx, options) {
      if (DISABLE_LITHOS_TX_SIGNING) {
        throw new Error(LITHOS_TX_SIGNING_DISABLED_MESSAGE);
      }
      return wallet.signTx(unsignedTx, options);
    },
    async submitTx(signedTx) {
      if (DISABLE_LITHOS_TX_SIGNING) {
        throw new Error(LITHOS_TX_SIGNING_DISABLED_MESSAGE);
      }
      return wallet.submitTx(signedTx);
    }
  };

  return {
    wallet: walletAdapter,
    async scanFresh(signal?: AbortSignal) {
      assertJoinSource();
      const snapshot = await lithos.scanStrictForJoin(signal);
      assertJoinSource();
      return snapshot;
    },
    async getJoinTip(snapshot, lenderKeyHash, signal) {
      assertJoinSource();
      const tip = await lithos.getAuthoritativeJoinTip(snapshot, lenderKeyHash, signal);
      assertJoinSource();
      return tip;
    },
    getLiveHeight(signal?: AbortSignal) {
      return lithos.getAuthoritativeHeight(signal);
    },
    checkTransaction(signedTx, signal?: AbortSignal) {
      return lithos.checkTransaction(signedTx, signal);
    },
    submitFallback(signedTx, signal?: AbortSignal) {
      return lithos.submitFallback(signedTx, signal);
    }
  };
}

export async function executeLithosJoin(
  params: ExecuteLithosJoinParams,
  deps: LithosExecDeps
): Promise<LithosJoinResult> {
  if (DISABLE_LITHOS_TX_SIGNING) {
    throw new Error(LITHOS_TX_SIGNING_DISABLED_MESSAGE);
  }
  return rawExecuteLithosJoin(params, deps);
}

export async function executeLithosClaim(
  params: ExecuteLithosClaimParams,
  deps: LithosExecDeps
): Promise<LithosClaimResult> {
  if (DISABLE_LITHOS_TX_SIGNING) {
    throw new Error(LITHOS_TX_SIGNING_DISABLED_MESSAGE);
  }
  return rawExecuteLithosClaim(params, deps);
}
