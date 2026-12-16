import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import bs58 from "bs58";
import type { RpcClient } from "../../lib/create/solana-rpc.js";
import { bondingCurveAddress, PUMP_PROGRAM, TOKEN_PROGRAM } from "../../lib/create/pump-layout.js";
import { decodeCreateData, createsFromRawTx, createsFromEnhancedTx, createsFromWebhook, PUMP_MINT_AUTHORITY } from "../../lib/agents/pump-parse.js";
import { runGenesisIndexer, ingestWebhook, progressPct, recentLaunches, enrich, INITIAL_REAL_TOKEN_RESERVES } from "../../lib/agents/genesis.js";
import { GenesisRulesSchema, genesisRules } from "../../lib/agents/config.js";
import { memStore, fixture, rawTx, createData, curveData, mintData, b64, key } from "./helpers.js";

const NOW = new Date("2026-12-16T12:00:00.000Z");
const T = NOW.getTime() / 1000;
const rules = GenesisRulesSchema.parse({});

function mockRpc(p: { sigs?: { signature: string; err: unknown; blockTime: number }[]; txs?: Record<string, unknown>; accounts?: Record<string, { owner: string; data: Uint8Array }>; largest?: Record<string, { address: string; amount: string; uiAmount: number; decimals: number }[]> }) {
  const calls: string[] = [];
  const rpc: RpcClient = {
    async call<T>(method: string, params: unknown[]): Promise<T> {
      calls.push(method);
      if (method === "getMultipleAccounts") {
        const addrs = params[0] as string[];
        return { value: addrs.map((a) => (p.accounts?.[a] ? { owner: p.accounts[a].owner, lamports: 1, executable: false, data: [b64(p.accounts[a].data), "base64"] } : null)) } as T;
      }
      if (method === "getTokenLargestAccounts") return { value: p.largest?.[params[0] as string] ?? [] } as T;
      throw new Error(`unmocked ${method}`);
    },
    async getAccount() {
      throw new Error("not used");
    },
    async getSignaturesForAddress(address, opts) {
      calls.push(`getSignaturesForAddress:${address}:${opts?.limit}`);
      return p.sigs ?? [];
    },
    async getTransaction(sig) {
      calls.push("getTransaction");
      return (p.txs?.[sig] ?? null) as never;
    },
  };
  return { rpc, calls };
}

describe("Pump create parsing", () => {
  it("decodes create and create_v2 instruction data", () => {
    const creator = key(7);
    const a = decodeCreateData(createData({ name: "Cat\u0000 Coin", symbol: "CAT", uri: "https://x/y.json", creator }))!;
    expect(a).toMatchObject({ instruction: "create", name: "Cat Coin", symbol: "CAT", uri: "https://x/y.json", creator, mayhemMode: null });
    const b = decodeCreateData(createData({ name: "Dog", symbol: "DOG", uri: "u", creator, v2: true, mayhem: true }))!;
    expect(b).toMatchObject({ instruction: "create_v2", symbol: "DOG", mayhemMode: true });
  });

  it("rejects other instructions and malformed lengths", () => {
    expect(decodeCreateData(Uint8Array.from([102, 6, 61, 18, 1, 218, 235, 234, 0, 0]))).toBeNull(); // buy
    const bad = createData({ name: "x", symbol: "y", uri: "z", creator: key(1) });
    new DataView(bad.buffer).setUint32(8, 10_000, true);
    expect(decodeCreateData(bad)).toBeNull();
    expect(decodeCreateData(createData({ name: "x", symbol: "y", uri: "z", creator: key(1) }).slice(0, 30))).toBeNull();
  });

  it("finds creates in raw transactions (top-level, inner CPI, v2 account order) and skips failed ones", () => {
    const f1 = fixture(1, T);
    expect(createsFromRawTx(rawTx(f1))).toEqual([expect.objectContaining({ mint: f1.mint, bondingCurve: f1.curve, associatedBondingCurve: f1.ata, user: f1.user, symbol: "TK1", signature: f1.sig, blockTime: T })]);
    const f2 = fixture(2, T, { inner: true, v2: true });
    expect(createsFromRawTx(rawTx(f2))[0]).toMatchObject({ mint: f2.mint, user: f2.user, instruction: "create_v2" });
    const failed = rawTx(f1);
    (failed.meta as { err: unknown }).err = { InstructionError: [0, "Custom"] };
    expect(createsFromRawTx(failed)).toEqual([]);
  });

  it("finds creates in enhanced webhook transactions", () => {
    const f = fixture(3, T);
    const accounts = [f.mint, key(901), f.curve, f.ata, key(902), key(903), key(904), f.user];
    const tx = { signature: f.sig, slot: 5, timestamp: T, instructions: [{ programId: key(950), accounts: [], data: "", innerInstructions: [{ programId: PUMP_PROGRAM, accounts, data: bs58.encode(createData({ name: "N", symbol: "S", uri: "u", creator: f.creator })) }] }] };
    expect(createsFromEnhancedTx(tx)[0]).toMatchObject({ mint: f.mint, user: f.user, symbol: "S" });
    expect(createsFromWebhook([tx, rawTx(fixture(4, T)), { junk: true }, "x"])).toHaveLength(2);
  });
});

describe("Genesis enrichment and rules", () => {
  it("computes curve progress", () => {
    expect(progressPct(INITIAL_REAL_TOKEN_RESERVES, false)).toBe(0);
    expect(progressPct(INITIAL_REAL_TOKEN_RESERVES / 2n, false)).toBe(50);
    expect(progressPct(0n, true)).toBe(100);
  });

  it("enriches with curve state, activity, USD market cap and holder concentration excluding the curve account", async () => {
    const f = fixture(5, T - 600);
    const { rpc, calls } = mockRpc({
      sigs: Array.from({ length: 12 }, (_, i) => ({ signature: `s${i}`, err: i === 0 ? { x: 1 } : null, blockTime: T })),
      accounts: {
        [bondingCurveAddress(f.mint)]: { owner: PUMP_PROGRAM, data: curveData({ realToken: INITIAL_REAL_TOKEN_RESERVES / 4n, realSol: 40_000_000_000n, creator: f.creator }) },
        [f.mint]: { owner: TOKEN_PROGRAM, data: mintData(1_000_000_000_000_000n) },
      },
      largest: {
        [f.mint]: [
          { address: f.ata, amount: "200000000000000", uiAmount: 200_000_000, decimals: 6 },
          { address: key(60), amount: "100000000000000", uiAmount: 100_000_000, decimals: 6 },
          { address: key(61), amount: "50000000000000", uiAmount: 50_000_000, decimals: 6 },
        ],
      },
    });
    const { results, rpcCalls } = await enrich([{ mint: f.mint, associatedBondingCurve: f.ata }], rpc, GenesisRulesSchema.parse({ minCurveProgressPct: 50, maxTop10HolderPct: 20 }), { usd: 200, source: "test" });
    expect(rpcCalls).toBe(3);
    expect(calls).toEqual(["getMultipleAccounts", `getSignaturesForAddress:${bondingCurveAddress(f.mint)}:25`, "getTokenLargestAccounts"]);
    const e = results[0];
    expect(e.activity).toMatchObject({ transactions: 11, solUsd: 200 });
    expect(e.activity.marketCapUsd).toBe(Math.round(e.curve.marketCapSol! * 200));
    expect(e.activity.marketCapUsd!).toBeGreaterThan(3000);
    expect(e.curve).toMatchObject({ found: true, complete: false, progressPct: 75, realSolReserves: 40 });
    expect(e.holders).toMatchObject({ top10Pct: 35, top10PctExcludingCurve: 15 });
    expect(e.rules.passed).toBe(true);
    expect(e.rules.checks.map((c) => c.rule)).toEqual(["minTransactions", "minMarketCapUsd", "minCurveProgressPct", "maxTop10HolderPct"]);
  });

  it("does not qualify (or read holders) with too few transactions, too small a market cap, or no SOL price", async () => {
    const f = fixture(6, T - 600);
    const accounts = { [bondingCurveAddress(f.mint)]: { owner: PUMP_PROGRAM, data: curveData({ realToken: INITIAL_REAL_TOKEN_RESERVES / 4n, realSol: 40_000_000_000n, creator: f.creator }) } };
    const few = mockRpc({ accounts, sigs: Array.from({ length: 9 }, (_, i) => ({ signature: `s${i}`, err: null, blockTime: T })) });
    const a = (await enrich([{ mint: f.mint }], few.rpc, rules, { usd: 200, source: "test" })).results[0];
    expect(a.activity.transactions).toBe(9);
    expect(a.rules.passed).toBe(false);
    expect(a.holders).toBeNull();
    expect(few.calls).not.toContain("getTokenLargestAccounts");
    const many = mockRpc({ accounts, sigs: Array.from({ length: 30 }, (_, i) => ({ signature: `s${i}`, err: null, blockTime: T })) });
    const b = (await enrich([{ mint: f.mint }], many.rpc, GenesisRulesSchema.parse({ minMarketCapUsd: 1e12 }), { usd: 200, source: "test" })).results[0];
    expect(b.rules.checks.find((c) => c.rule === "minMarketCapUsd")!.pass).toBe(false);
    const c = (await enrich([{ mint: f.mint }], many.rpc, rules, null)).results[0];
    expect(c.activity.marketCapUsd).toBeNull();
    expect(c.rules.passed).toBe(false);
    expect(c.errors.join(" ")).toMatch(/SOL\/USD/);
  });

  it("GENESIS_RULES validates JSON strictly", () => {
    expect(genesisRules('{"maxTop10HolderPct":30}').maxTop10HolderPct).toBe(30);
    expect(() => genesisRules("{nope")).toThrow(/GENESIS_RULES/);
    expect(() => genesisRules('{"maxTransactionsPerRun":999}')).toThrow(/GENESIS_RULES/);
    expect(() => genesisRules('{"unknown":1}')).toThrow(/GENESIS_RULES/);
  });
});

describe("genesis-indexer", () => {
  it("polls the mint-authority PDA, caps transactions, stores launches, enriches old-enough ones", async () => {
    const store = memStore();
    const fresh = Array.from({ length: 8 }, (_, i) => fixture(10 + i, T - 30 * i));
    const old = fixture(40, T - 900);
    // A launch stored earlier (15 minutes old) is due for enrichment.
    await store.insert([{ agent: "genesis", kind: "genesis.launch", subject: old.mint, source: "x", observedAt: new Date((T - 890) * 1000).toISOString(), payload: { ...createsFromRawTx(rawTx(old))[0], via: "rpc-poll" } }]);
    const { rpc, calls } = mockRpc({
      sigs: [...fresh.map((f) => ({ signature: f.sig, err: null, blockTime: f.blockTime })), { signature: old.sig, err: null, blockTime: old.blockTime }],
      txs: Object.fromEntries(fresh.map((f) => [f.sig, rawTx(f)])),
      accounts: { [bondingCurveAddress(old.mint)]: { owner: PUMP_PROGRAM, data: curveData({ realToken: INITIAL_REAL_TOKEN_RESERVES, realSol: 0n, creator: old.creator }) } },
    });
    const solUsd = async () => ({ usd: 200, source: "test" });
    const r = await runGenesisIndexer({ rpc, store, rules: GenesisRulesSchema.parse({ maxTransactionsPerRun: 3 }), now: () => NOW, solUsd });
    expect(calls[0]).toBe(`getSignaturesForAddress:${PUMP_MINT_AUTHORITY}:25`);
    expect(calls.filter((c) => c === "getTransaction")).toHaveLength(3);
    expect(r).toMatchObject({ signaturesSeen: 9, newTransactions: 3, creates: 3, stored: 3, enriched: 1, passed: 0 });
    expect(r.coverage).toMatch(/Sampled 3 of 8/);
    expect(r.rpcCalls).toBe(1 + 3 + 2);
    const launches = store.items.filter((i) => i.kind === "genesis.launch");
    expect(launches).toHaveLength(4);
    for (const l of launches) expect(l.source).toBeTruthy();
    // The curve has no trades: stored as a failed check (not in the public feed), no holder read.
    expect(store.items.find((i) => i.kind === "genesis.update")).toBeUndefined();
    const upd = store.items.find((i) => i.kind === "genesis.check")!;
    expect(upd.subject).toBe(old.mint);
    expect(upd.observedAt).toBe(NOW.toISOString());
    expect((upd.payload as { rules: { checks: { rule: string; pass: boolean }[] } }).rules.checks.find((c) => c.rule === "minTransactions")!.pass).toBe(false);
    expect(calls).not.toContain("getTokenLargestAccounts");

    // Second run at the same time: the failed launch is not rechecked before recheckMinutes.
    const again = await runGenesisIndexer({ rpc, store, rules: GenesisRulesSchema.parse({ maxTransactionsPerRun: 3 }), now: () => NOW, solUsd });
    expect(again.newTransactions).toBe(3); // the 5 unread ones remain, 3 more are read
    expect(again.enriched).toBe(2); // two newly read launches are already 2+ minutes old; the failed one is not rechecked yet
    expect(store.items.filter((i) => i.kind === "genesis.check" && i.subject === old.mint)).toHaveLength(1);
    expect(await recentLaunches(store, { limit: 50 })).toEqual([]);

    // Ten minutes later it is rechecked; now it has trades and qualifies, and appears in the feed.
    const LATER = new Date(NOW.getTime() + 10 * 60_000);
    const busy = mockRpc({
      sigs: Array.from({ length: 15 }, (_, i) => ({ signature: `t${i}`, err: null, blockTime: T })),
      accounts: { [bondingCurveAddress(old.mint)]: { owner: PUMP_PROGRAM, data: curveData({ realToken: INITIAL_REAL_TOKEN_RESERVES / 4n, realSol: 40_000_000_000n, creator: old.creator }) } },
    });
    const third = await runGenesisIndexer({ rpc: busy.rpc, store, rules: GenesisRulesSchema.parse({ maxTransactionsPerRun: 0 }), now: () => LATER, solUsd });
    expect(third.passed).toBeGreaterThanOrEqual(1);
    const view = await recentLaunches(store, { limit: 50 });
    const v = view.find((x) => x.mint === old.mint)!;
    expect(v.research).toMatchObject({ source: expect.stringMatching(/test/), observedAt: LATER.toISOString(), activity: { transactions: 15 } });
    expect(v.symbol).toBe(createsFromRawTx(rawTx(old))[0].symbol);
  });

  it("reports RPC failures without throwing", async () => {
    const rpc = { ...mockRpc({}).rpc, getSignaturesForAddress: async () => { throw new Error("rate limited"); } } as RpcClient;
    const r = await runGenesisIndexer({ rpc, store: memStore(), rules, now: () => NOW });
    expect(r.errors[0]).toMatch(/rate limited/);
    expect(r.stored).toBe(0);
  });
});

describe("POST /api/webhooks/helius", () => {
  const SECRET = "w".repeat(32);
  let store: ReturnType<typeof memStore>;
  beforeEach(() => {
    store = memStore();
    vi.stubEnv("HELIUS_WEBHOOK_AUTH", SECRET);
    vi.stubEnv("IMMORTAL_DEV_STORE", "1");
    vi.doMock("../../lib/agents/store.js", async (orig) => ({ ...(await orig<typeof import("../../lib/agents/store.js")>()), researchStore: store }));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.doUnmock("../../lib/agents/store.js");
    vi.resetModules();
  });
  const post = (body: unknown, auth?: string) =>
    new Request("https://x.test/api/webhooks/helius", { method: "POST", headers: { "content-type": "application/json", ...(auth ? { authorization: auth } : {}) }, body: JSON.stringify(body) });

  it("requires the shared secret", async () => {
    const { POST } = await import("../../api/webhooks/helius.js");
    expect((await POST(post([]))).status).toBe(401);
    expect((await POST(post([], "nope"))).status).toBe(401);
    expect((await POST(post([], SECRET))).status).toBe(200);
    expect((await POST(post([], `Bearer ${SECRET}`))).status).toBe(200);
  });

  it("is off without HELIUS_WEBHOOK_AUTH", async () => {
    vi.stubEnv("HELIUS_WEBHOOK_AUTH", "");
    const { POST } = await import("../../api/webhooks/helius.js");
    expect((await POST(post([], SECRET))).status).toBe(503);
  });

  it("parses raw deliveries, stores launches once, and answers 200 for junk", async () => {
    const { POST } = await import("../../api/webhooks/helius.js");
    const a = fixture(70, T);
    const b = fixture(71, T, { v2: true });
    const r1 = await (await POST(post([rawTx(a), rawTx(b), { nothing: 1 }], SECRET))).json();
    expect(r1).toMatchObject({ ok: true, received: 3, creates: 2, stored: 2, duplicates: 0 });
    const r2 = await (await POST(post([rawTx(a)], SECRET))).json();
    expect(r2).toMatchObject({ stored: 0, duplicates: 1 });
    expect(store.items.map((i) => [i.kind, i.subject, i.source])).toEqual([
      ["genesis.launch", a.mint, expect.stringMatching(/Helius webhook/)],
      ["genesis.launch", b.mint, expect.stringMatching(/Helius webhook/)],
    ]);
    const bad = await POST(new Request("https://x.test/api/webhooks/helius", { method: "POST", headers: { authorization: SECRET }, body: "{not json" }));
    expect(bad.status).toBe(200);
  });

  it("ingestWebhook caps creates per delivery", async () => {
    const s = memStore();
    const txs = Array.from({ length: 5 }, (_, i) => rawTx(fixture(80 + i, T)));
    const r = await ingestWebhook(txs, { store: s, rules: GenesisRulesSchema.parse({ maxWebhookCreates: 2 }), now: () => NOW });
    expect(r).toMatchObject({ creates: 2, stored: 2 });
  });
});
