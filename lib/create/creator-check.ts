/**
 * Is this wallet the creator of this token? Read-only, on-chain evidence only:
 *  1. Pump.fun bonding curve `creator` (or admin of the coin's fee-sharing config).
 *  2. Fee payer of the mint's first transaction (the deployer).
 * Anything else is a community agent. Entering an address never implies ownership.
 */
import { accountKeys, type RpcClient } from "./solana-rpc.js";
import { PUMP_PROGRAM, PUMP_FEES_PROGRAM, bondingCurveAddress, sharingConfigAddress, decodeBondingCurve, decodeSharingConfig } from "./pump-layout.js";

export type CreatorCheck = {
  association: "verified_creator" | "community";
  reason: string;
  evidence: "pump_curve_creator" | "pump_fee_sharing_admin" | "mint_deployer" | null;
  /** Pump curve creator or deployer we found, when known (public on-chain data). */
  onChainCreator: string | null;
};

const MAX_SIGNATURE_PAGES = 6; // 6,000 signatures; older mints with long histories fall back to community

export async function checkCreator(mint: string, wallet: string, rpc: RpcClient): Promise<CreatorCheck> {
  let onChainCreator: string | null = null;

  const curve = await rpc.getAccount(bondingCurveAddress(mint));
  if (curve && curve.owner === PUMP_PROGRAM) {
    const c = decodeBondingCurve(curve.data);
    if (c) {
      if (c.creator === wallet)
        return { association: "verified_creator", evidence: "pump_curve_creator", onChainCreator: c.creator, reason: "Your wallet is the creator recorded in this coin's Pump.fun bonding curve." };
      if (c.creator === sharingConfigAddress(mint)) {
        const sc = await rpc.getAccount(c.creator);
        const cfg = sc && sc.owner === PUMP_FEES_PROGRAM ? decodeSharingConfig(sc.data) : null;
        if (cfg?.admin === wallet)
          return { association: "verified_creator", evidence: "pump_fee_sharing_admin", onChainCreator: cfg.admin, reason: "Your wallet is the admin of this coin's Pump.fun creator-fee sharing configuration." };
        onChainCreator = cfg?.admin ?? null;
      } else onChainCreator = c.creator;
    }
  }

  // Deployer: the fee payer of the oldest transaction that touches the mint.
  let before: string | undefined;
  let oldest: string | null = null;
  let complete = false;
  for (let page = 0; page < MAX_SIGNATURE_PAGES; page++) {
    const sigs = await rpc.getSignaturesForAddress(mint, { before, limit: 1000 });
    if (!sigs.length) {
      complete = true;
      break;
    }
    oldest = sigs[sigs.length - 1].signature;
    before = oldest;
    if (sigs.length < 1000) {
      complete = true;
      break;
    }
  }
  if (complete && oldest) {
    const tx = await rpc.getTransaction(oldest);
    const payer = tx ? accountKeys(tx)[0] : null;
    if (payer && payer === wallet)
      return { association: "verified_creator", evidence: "mint_deployer", onChainCreator: payer, reason: "Your wallet paid for the transaction that created this token's mint." };
    onChainCreator ??= payer;
    return {
      association: "community",
      evidence: null,
      onChainCreator,
      reason: "Your wallet is not this token's on-chain creator, so the agent will be listed as a community agent.",
    };
  }
  return {
    association: "community",
    evidence: null,
    onChainCreator,
    reason: complete
      ? "This token has no transaction history we could read, so the creator could not be confirmed."
      : "This token's history is too long to find its first transaction, and its Pump.fun record does not name your wallet. It will be listed as a community agent.",
  };
}
