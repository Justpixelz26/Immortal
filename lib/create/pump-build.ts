import "../server-only.js";
import { ComputeBudgetProgram, Connection, LAMPORTS_PER_SOL, PublicKey, Transaction } from "@solana/web3.js";
import { NATIVE_MINT } from "@solana/spl-token";
import BN from "bn.js";
import { createRequire } from "node:module";

// The SDK's ESM build breaks under Node ESM (a dependency imports named exports from CommonJS
// @coral-xyz/anchor), so load its CommonJS build, which works.
const require = createRequire(import.meta.url);
const { OnlinePumpSdk, PUMP_SDK, getBuyTokenAmountFromSolAmount } = require("@pump-fun/pump-sdk") as typeof import("@pump-fun/pump-sdk");

/**
 * Builds the unsigned Pump.fun create_v2 (+ optional first buy) transaction with
 * @pump-fun/pump-sdk 4.3.1. Built on the server so Anchor and the SDK stay out of the
 * browser bundle. It contains no signatures: the browser adds the mint keypair's signature
 * (the mint secret never leaves the browser) and the user's wallet signs and pays.
 */
export async function buildCreateTransaction(p: {
  rpc: string;
  mint: string;
  user: string;
  name: string;
  symbol: string;
  uri: string;
  initialBuySol: number;
}): Promise<{ txBase64: string; lastValidBlockHeight: number; computeUnits: number }> {
  const connection = new Connection(p.rpc, "confirmed");
  const mint = new PublicKey(p.mint);
  const user = new PublicKey(p.user);
  const lamports = Math.round(p.initialBuySol * LAMPORTS_PER_SOL);

  let ixs;
  if (lamports > 0) {
    const online = new OnlinePumpSdk(connection);
    const [global, feeConfig] = await Promise.all([online.fetchGlobal(), online.fetchFeeConfig()]);
    const solAmount = new BN(lamports);
    const amount = getBuyTokenAmountFromSolAmount({ global, feeConfig, mintSupply: null, bondingCurve: null, amount: solAmount, quoteMint: NATIVE_MINT });
    ixs = await PUMP_SDK.createV2AndBuyInstructions({ global, mint, name: p.name, symbol: p.symbol, uri: p.uri, creator: user, user, amount, solAmount, mayhemMode: false });
  } else {
    ixs = [await PUMP_SDK.createV2Instruction({ mint, name: p.name, symbol: p.symbol, uri: p.uri, creator: user, user, mayhemMode: false })];
  }
  const computeUnits = lamports > 0 ? 400_000 : 250_000;
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnits }), ...ixs);
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  tx.feePayer = user;
  tx.recentBlockhash = blockhash;
  return {
    txBase64: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"),
    lastValidBlockHeight,
    computeUnits,
  };
}
