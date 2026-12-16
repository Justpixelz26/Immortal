import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { BorshAccountsCoder } from "@coral-xyz/anchor";
import { checkCreator } from "../../lib/create/creator-check.js";
import { verifyLaunch, decodeCreateV2Args } from "../../lib/create/launch-verify.js";
import { decodeBondingCurve, bondingCurveAddress, sharingConfigAddress, PUMP_PROGRAM, PUMP_FEES_PROGRAM } from "../../lib/create/pump-layout.js";
import { createRequire } from "node:module";
import { PublicKey } from "@solana/web3.js";
import BN from "bn.js";
import bs58 from "bs58";
import type { RpcTransaction } from "../../lib/create/solana-rpc.js";
import { key, bondingCurveData, mockRpc, concat, pk, u16, u32, borshStr } from "./helpers.js";

// The SDK's ESM build trips Node's CJS interop under vitest; load its CJS build directly.
const { PUMP_SDK, bondingCurvePda, feeSharingConfigPda } = createRequire(import.meta.url)("@pump-fun/pump-sdk") as typeof import("@pump-fun/pump-sdk");

const MINT = key(1);
const WALLET = key(4);
const OTHER = key(5);

describe("pump layout matches @pump-fun/pump-sdk", () => {
  it("PDAs", () => {
    expect(bondingCurveAddress(MINT)).toBe(bondingCurvePda(new PublicKey(MINT)).toBase58());
    expect(sharingConfigAddress(MINT)).toBe(feeSharingConfigPda(new PublicKey(MINT)).toBase58());
  });
  it("bonding curve decode agrees with the SDK's Anchor coder", async () => {
    const idl = JSON.parse(readFileSync(path.resolve("node_modules/@pump-fun/pump-sdk/src/idl/pump.json"), "utf8"));
    const coder = new BorshAccountsCoder(idl);
    const zero = new BN(0);
    const buf = await coder.encode("BondingCurve", {
      virtual_token_reserves: new BN("1073000000000000"), virtual_quote_reserves: new BN("30000000000"), real_token_reserves: new BN("793100000000000"),
      real_quote_reserves: zero, token_total_supply: new BN("1000000000000000"), complete: false, creator: new PublicKey(WALLET), is_mayhem_mode: false,
      is_cashback_coin: false, quote_mint: PublicKey.default, creator_fee_bps: zero, can_edit_creator_fee: false, is_holder_reward: false, creator_fee: zero,
      protocol_fees: zero, depth: 0, initial_virtual_quote_reserves: zero, post_complete_base_out: zero, post_complete_quote_in: zero,
    });
    const mine = decodeBondingCurve(new Uint8Array(buf))!;
    const sdk = PUMP_SDK.decodeBondingCurve({ data: buf, owner: new PublicKey(PUMP_PROGRAM), lamports: 1, executable: false });
    expect(mine.creator).toBe(sdk.creator.toBase58());
    expect(mine.virtualTokenReserves.toString()).toBe(sdk.virtualTokenReserves.toString());
    expect(mine.tokenTotalSupply.toString()).toBe(sdk.tokenTotalSupply.toString());
    expect(mine.complete).toBe(false);
  });
});

const curveAcct = (creator: string) => ({ owner: PUMP_PROGRAM, lamports: 1, executable: false, data: bondingCurveData({ creator, vToken: 1n, vQuote: 1n, supply: 1n }) });
const legacyTx = (payer: string, extra: string[] = []): RpcTransaction => ({
  slot: 1, blockTime: 1, meta: { err: null },
  transaction: { signatures: ["s"], message: { accountKeys: [payer, ...extra], header: { numRequiredSignatures: 1 }, instructions: [] } },
});

describe("checkCreator", () => {
  it("verified when the wallet is the Pump.fun curve creator", async () => {
    const r = await checkCreator(MINT, WALLET, mockRpc({ accounts: { [bondingCurveAddress(MINT)]: curveAcct(WALLET) } }));
    expect(r).toMatchObject({ association: "verified_creator", evidence: "pump_curve_creator" });
  });

  it("verified when the wallet administers the coin's fee-sharing config", async () => {
    const sc = sharingConfigAddress(MINT);
    const data = concat(Uint8Array.from([216, 74, 9, 0, 56, 140, 93, 75, 255, 1, 0]), pk(MINT), pk(WALLET), Uint8Array.from([1]), u32(1), pk(OTHER), u16(10000));
    const r = await checkCreator(MINT, WALLET, mockRpc({ accounts: { [bondingCurveAddress(MINT)]: curveAcct(sc), [sc]: { owner: PUMP_FEES_PROGRAM, lamports: 1, executable: false, data } } }));
    expect(r).toMatchObject({ association: "verified_creator", evidence: "pump_fee_sharing_admin" });
  });

  it("verified when the wallet paid for the mint's first transaction (non-pump token)", async () => {
    const sigs = [{ signature: "new", err: null, blockTime: 3 }, { signature: "first", err: null, blockTime: 1 }];
    const r = await checkCreator(MINT, WALLET, mockRpc({ sigs: { [MINT]: sigs }, txs: { first: legacyTx(WALLET), new: legacyTx(OTHER) } }));
    expect(r).toMatchObject({ association: "verified_creator", evidence: "mint_deployer", onChainCreator: WALLET });
  });

  it("community when someone else created it", async () => {
    const r = await checkCreator(MINT, WALLET, mockRpc({ accounts: { [bondingCurveAddress(MINT)]: curveAcct(OTHER) }, sigs: { [MINT]: [{ signature: "first", err: null, blockTime: 1 }] }, txs: { first: legacyTx(OTHER) } }));
    expect(r.association).toBe("community");
    expect(r.onChainCreator).toBe(OTHER);
    expect(r.reason).toMatch(/community agent/);
  });

  it("community (not verified) when history is too long to find the deployer", async () => {
    const page = Array.from({ length: 6000 }, (_, i) => ({ signature: `s${i}`, err: null, blockTime: 1 }));
    const r = await checkCreator(MINT, WALLET, mockRpc({ sigs: { [MINT]: page } }));
    expect(r.association).toBe("community");
    expect(r.reason).toMatch(/too long/);
  });

  it("propagates RPC failure instead of guessing", async () => {
    await expect(checkCreator(MINT, WALLET, mockRpc({ fail: true }))).rejects.toThrow(/unreachable/);
  });
});

describe("verifyLaunch", () => {
  const SIG = bs58.encode(new Uint8Array(64).fill(7));
  const createData = (name = "Archive", symbol = "ARC", uri = "https://x/api/meta/m") =>
    bs58.encode(concat(Uint8Array.from([214, 144, 76, 236, 95, 139, 49, 180]), borshStr(name), borshStr(symbol), borshStr(uri), pk(WALLET)));
  const tx = (o: { payer?: string; err?: unknown; mintSigner?: boolean; data?: string } = {}): RpcTransaction => ({
    slot: 1, blockTime: 1700000000, meta: { err: o.err ?? null },
    transaction: {
      signatures: ["a", "b"],
      message: {
        accountKeys: [o.payer ?? WALLET, o.mintSigner === false ? OTHER : MINT, o.mintSigner === false ? MINT : OTHER, PUMP_PROGRAM],
        header: { numRequiredSignatures: 2 },
        instructions: [{ programIdIndex: 3, accounts: [o.mintSigner === false ? 2 : 1, 0], data: o.data ?? createData() }],
      },
    },
  });
  const rpcWith = (t: RpcTransaction | null, creator = WALLET) => mockRpc({ txs: t ? { [SIG]: t } : {}, accounts: { [bondingCurveAddress(MINT)]: curveAcct(creator) } });

  it("accepts a confirmed create_v2 by this wallet for this mint", async () => {
    const r = await verifyLaunch({ signature: SIG, mint: MINT, wallet: WALLET, rpc: rpcWith(tx()) });
    expect(r).toEqual({ ok: true, name: "Archive", symbol: "ARC", uri: "https://x/api/meta/m", blockTime: 1700000000 });
  });
  it("decodes create_v2 args", () => {
    expect(decodeCreateV2Args(bs58.decode(createData("N", "S", "U")))).toEqual({ name: "N", symbol: "S", uri: "U" });
    expect(decodeCreateV2Args(new Uint8Array(30))).toBeNull();
  });
  it.each([
    ["missing tx", null, WALLET, /not found/],
    ["failed tx", tx({ err: { InstructionError: [0, "x"] } }), WALLET, /failed on chain/],
    ["other payer", tx({ payer: OTHER }), WALLET, /not paid for by your connected wallet/],
    ["mint did not sign", tx({ mintSigner: false }), WALLET, /not signed by this mint/],
    ["not create_v2", tx({ data: bs58.encode(new Uint8Array(40)) }), WALLET, /did not create a Pump.fun token/],
    ["curve creator differs", tx(), OTHER, /creator is not your connected wallet/],
  ] as const)("rejects: %s", async (_n, t, creator, re) => {
    const r = await verifyLaunch({ signature: SIG, mint: MINT, wallet: WALLET, rpc: rpcWith(t as RpcTransaction | null, creator) });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(re);
  });
});
