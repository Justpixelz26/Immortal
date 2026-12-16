import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import { Keypair, Transaction, PublicKey, SystemProgram, ComputeBudgetProgram } from "@solana/web3.js";
import { checkLaunchTransaction, maxBuyLamports } from "../../src/client/pump-client.js";
import BN from "bn.js";

const { PUMP_SDK } = createRequire(import.meta.url)("@pump-fun/pump-sdk") as typeof import("@pump-fun/pump-sdk");

const user = Keypair.generate().publicKey;
const mint = Keypair.generate().publicKey;
const p = { user, mint, name: "Halcyon", symbol: "HALC", uri: `https://immortal.test/api/meta/${mint.toBase58()}?n=Halcyon&s=HALC&net=d&k=x` };

async function tx(o: { name?: string; creator?: PublicKey; extra?: boolean; payer?: PublicKey } = {}) {
  const ix = await PUMP_SDK.createV2Instruction({ mint, name: o.name ?? p.name, symbol: p.symbol, uri: p.uri, creator: o.creator ?? user, user, mayhemMode: false });
  const t = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 250_000 }), ix);
  if (o.extra) t.add(SystemProgram.transfer({ fromPubkey: user, toPubkey: Keypair.generate().publicKey, lamports: 1 }));
  t.feePayer = o.payer ?? user;
  return t;
}

describe("checkLaunchTransaction (what the browser refuses to sign)", () => {
  it("accepts the SDK's create_v2 for this mint, wallet and metadata", async () => {
    expect(checkLaunchTransaction(await tx(), p)).toBeNull();
  });
  it("refuses a different creator", async () => {
    expect(checkLaunchTransaction(await tx({ creator: Keypair.generate().publicKey }), p)).toMatch(/someone else as creator/);
  });
  it("refuses changed metadata", async () => {
    expect(checkLaunchTransaction(await tx({ name: "Other" }), p)).toMatch(/name, ticker or metadata/);
  });
  it("refuses an extra transfer", async () => {
    expect(checkLaunchTransaction(await tx({ extra: true }), p)).toMatch(/unexpected program/);
  });
  it("refuses another fee payer", async () => {
    expect(checkLaunchTransaction(await tx({ payer: Keypair.generate().publicKey }), p)).toMatch(/not paid by your wallet/);
  });
});

describe("checkLaunchTransaction with a first buy (M5)", () => {
  const fr = Keypair.generate().publicKey;
  const global = { feeRecipient: fr, feeRecipients: Array(7).fill(fr), reservedFeeRecipient: fr, reservedFeeRecipients: Array(7).fill(fr), createV2Enabled: true };
  const pb = { ...p, initialBuySol: 0.1 };
  async function buyTx(o: { solAmount?: number; extraBuy?: boolean; dropAta?: boolean } = {}) {
    const ixs = await PUMP_SDK.createV2AndBuyInstructions({
      global: global as never, mint, name: p.name, symbol: p.symbol, uri: p.uri, creator: user, user,
      amount: new BN(1000), solAmount: new BN(o.solAmount ?? 100_000_000), mayhemMode: false,
    });
    const list = o.dropAta ? [ixs[0], ixs[2]] : ixs;
    const t = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ...list);
    if (o.extraBuy) t.add(ixs[2]);
    t.feePayer = user;
    return t;
  }
  it("accepts the SDK's create + ATA + buy within the chosen amount", async () => {
    expect(checkLaunchTransaction(await buyTx(), pb)).toBeNull();
  });
  it("refuses a buy above the chosen amount plus 1%", async () => {
    expect(checkLaunchTransaction(await buyTx({ solAmount: 500_000_000 }), pb)).toMatch(/more SOL/);
  });
  it("refuses a second buy and a missing token account step", async () => {
    expect(checkLaunchTransaction(await buyTx({ extraBuy: true }), pb)).toMatch(/expected create and buy/);
    expect(checkLaunchTransaction(await buyTx({ dropAta: true }), pb)).not.toBeNull();
  });
  it("refuses a buy when none was asked for", async () => {
    expect(checkLaunchTransaction(await buyTx(), p)).toMatch(/exactly one token creation/);
  });
  it("caps max_sol_cost at amount + 1%", () => {
    expect(maxBuyLamports(0.1)).toBe(BigInt(101_000_001));
  });
});
