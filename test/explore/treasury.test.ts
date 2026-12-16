import { describe, it, expect } from "vitest";
import { estimateRuntime, getSolBalance, getSolUsd, SOL_MINT, MIN_HISTORY_DAYS } from "../../lib/treasury.js";

const DAY = 86_400_000;
const now = Date.parse("2026-12-16T00:00:00Z");
const since = (days: number) => new Date(now - days * DAY).toISOString();

describe("estimateRuntime", () => {
  it("divides USD balance by average daily spend over the history window", () => {
    const r = estimateRuntime({ balanceSol: 2, solUsd: 150, spend: { last30dUsd: 3, since: since(10) }, now });
    expect(r.status).toBe("estimate");
    if (r.status !== "estimate") return;
    expect(r.balanceUsd).toBe(300);
    expect(r.avgDailyUsd).toBeCloseTo(0.3, 10); // $3 over 10 days
    expect(r.days).toBeCloseTo(1000, 6);
  });
  it("uses a 30-day window for long histories", () => {
    const r = estimateRuntime({ balanceSol: 1, solUsd: 60, spend: { last30dUsd: 6, since: since(400) }, now });
    expect(r.status === "estimate" && r.avgDailyUsd).toBeCloseTo(0.2, 10);
  });
  it(`needs at least ${MIN_HISTORY_DAYS} days of history`, () => {
    const r = estimateRuntime({ balanceSol: 1, solUsd: 100, spend: { last30dUsd: 1, since: since(2.9) }, now });
    expect(r).toMatchObject({ status: "insufficient", reason: expect.stringMatching(/3 days/) });
    expect(estimateRuntime({ balanceSol: 1, solUsd: 100, spend: { last30dUsd: 1, since: since(3) }, now }).status).toBe("estimate");
  });
  it("never estimates without a real price, a balance, or any spend", () => {
    const spend = { last30dUsd: 1, since: since(10) };
    expect(estimateRuntime({ balanceSol: 1, solUsd: null, spend, now }).status).toBe("insufficient");
    expect(estimateRuntime({ balanceSol: 1, solUsd: 0, spend, now }).status).toBe("insufficient");
    expect(estimateRuntime({ balanceSol: null, solUsd: 100, spend, now }).status).toBe("insufficient");
    expect(estimateRuntime({ balanceSol: 1, solUsd: 100, spend: null, now }).status).toBe("insufficient");
    expect(estimateRuntime({ balanceSol: 1, solUsd: 100, spend: { last30dUsd: 0, since: since(10) }, now }).status).toBe("insufficient");
    expect(estimateRuntime({ balanceSol: 1, solUsd: 100, spend: { last30dUsd: 1, since: null }, now }).status).toBe("insufficient");
  });
});

const res = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body }) as Response;

describe("getSolBalance", () => {
  it("reads lamports from getBalance", async () => {
    let sent: { method?: string; params?: unknown[] } = {};
    const f = (async (_u: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return res({ jsonrpc: "2.0", id: 1, result: { context: { slot: 1 }, value: 1_500_000_000 } });
    }) as typeof fetch;
    expect(await getSolBalance("Addr", "http://rpc", f)).toEqual({ lamports: 1_500_000_000, sol: 1.5 });
    expect(sent.method).toBe("getBalance");
    expect(sent.params?.[0]).toBe("Addr");
  });
  it("throws on RPC errors instead of inventing zero", async () => {
    await expect(getSolBalance("A", "x", (async () => res({ error: { message: "bad" } })) as typeof fetch)).rejects.toThrow("bad");
    await expect(getSolBalance("A", "x", (async () => res({}, false)) as typeof fetch)).rejects.toThrow();
    await expect(getSolBalance("A", "x", (async () => res({ result: {} })) as typeof fetch)).rejects.toThrow();
  });
});

describe("getSolUsd", () => {
  it("prefers Jupiter", async () => {
    const f = (async () => res({ [SOL_MINT]: { usdPrice: 142.5 } })) as typeof fetch;
    expect(await getSolUsd(f)).toEqual({ usd: 142.5, source: "Jupiter" });
  });
  it("falls back to the deepest DexScreener stablecoin pair", async () => {
    const f = (async (u: string) =>
      u.includes("jup.ag")
        ? res({}, false)
        : res([
            { baseToken: { address: SOL_MINT }, quoteToken: { symbol: "USDC" }, priceUsd: "140", liquidity: { usd: 10 } },
            { baseToken: { address: SOL_MINT }, quoteToken: { symbol: "USDT" }, priceUsd: "141", liquidity: { usd: 1000 } },
            { baseToken: { address: SOL_MINT }, quoteToken: { symbol: "BONK" }, priceUsd: "999", liquidity: { usd: 1e9 } },
          ])) as typeof fetch;
    expect(await getSolUsd(f)).toEqual({ usd: 141, source: "DexScreener" });
  });
  it("returns null when no source answers", async () => {
    const f = (async () => {
      throw new Error("offline");
    }) as typeof fetch;
    expect(await getSolUsd(f)).toBeNull();
  });
});
