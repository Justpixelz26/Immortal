/**
 * Cron jobs and public research reads through the real Vercel Function handlers, the dev registry
 * store (temp file) and a mocked fetch. Nothing leaves the machine.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PUMP_MINT_AUTHORITY } from "../../lib/agents/pump-parse.js";
import { fixture, rawTx } from "./helpers.js";

const dir = mkdtempSync(path.join(tmpdir(), "immortal-agents-"));
const CRON = "c".repeat(32);
const external: string[] = [];
const realFetch = globalThis.fetch;
const f1 = fixture(1, Math.floor(Date.now() / 1000) - 10);

beforeAll(() => {
  vi.stubEnv("IMMORTAL_DEV_STORE", "1");
  vi.stubEnv("IMMORTAL_DEV_STORE_PATH", path.join(dir, "store.json"));
  vi.stubEnv("CRON_SECRET", CRON);
  vi.stubEnv("HELIUS_API_KEY", "");
  vi.stubEnv("TWITTERAPI_IO_KEY", "");
  vi.stubEnv("X_PROVIDER_API_KEY", "");
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    external.push(url);
    if (url.startsWith("https://api.mainnet-beta.solana.com")) {
      const b = JSON.parse(String(init?.body));
      const result =
        b.method === "getSignaturesForAddress"
          ? b.params[0] === PUMP_MINT_AUTHORITY
            ? [{ signature: f1.sig, err: null, blockTime: f1.blockTime }]
            : []
          : b.method === "getTransaction"
            ? rawTx(f1)
            : null;
      return Response.json({ jsonrpc: "2.0", id: b.id, result });
    }
    if (url.startsWith("https://api.geckoterminal.com/")) return Response.json({ data: [], included: [] });
    if (url.startsWith("https://api.dexscreener.com/")) return Response.json([]);
    return new Response("blocked in tests", { status: 599 });
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const req = (p: string, init: RequestInit = {}) => new Request(`http://localhost:3000${p}`, init);
const auth = { authorization: `Bearer ${CRON}` };

describe("cron jobs", () => {
  it("genesis-indexer stores new launches from the Pump mint authority", async () => {
    const { POST } = await import("../../api/cron/[job].js");
    expect((await POST(req("/api/cron/genesis-indexer", { method: "POST" }))).status).toBe(401);
    const r = await POST(req("/api/cron/genesis-indexer", { method: "POST", headers: auth }));
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ job: "genesis-indexer", ok: true, rpc: "public", creates: 1, stored: 1 });
    // Idempotent: the same create is not stored twice.
    expect(await (await POST(req("/api/cron/genesis-indexer", { method: "POST", headers: auth }))).json()).toMatchObject({ stored: 0, newTransactions: 0 });
  });

  it("oracle-snapshot runs on empty sources and records that social data is not configured", async () => {
    const { POST } = await import("../../api/cron/[job].js");
    const j = await (await POST(req("/api/cron/oracle-snapshot", { method: "POST", headers: auth }))).json();
    expect(j).toMatchObject({ job: "oracle-snapshot", ok: true, social: { configured: false }, stored: 1 });
  });

  it("prune and reverify-pending run", async () => {
    const { POST } = await import("../../api/cron/[job].js");
    expect(await (await POST(req("/api/cron/prune", { method: "POST", headers: auth }))).json()).toMatchObject({ job: "prune", ok: true, retention: { genesis: "3 days" } });
    expect(await (await POST(req("/api/cron/reverify-pending", { method: "POST", headers: auth }))).json()).toMatchObject({ ok: true, checked: 0 });
  });
});

describe("GET /api/research/:agent", () => {
  it("returns recent items with source and observedAt", async () => {
    const { GET } = await import("../../api/research/[agent].js");
    const g = await (await GET(req("/api/research/genesis?kind=genesis.launch"))).json();
    expect(g).toMatchObject({ agent: "genesis", count: 1 });
    expect(g.items[0]).toMatchObject({ kind: "genesis.launch", subject: f1.mint, source: expect.stringMatching(/getTransaction/), observedAt: expect.any(String) });
    const o = await (await GET(req("/api/research/oracle"))).json();
    expect(o.items[0]).toMatchObject({ kind: "oracle.snapshot", source: expect.any(String) });
    expect((await GET(req("/api/research/nobody"))).status).toBe(404);
    expect((await GET(req("/api/research/genesis?kind=oracle.snapshot"))).status).toBe(400);
    expect((await GET(req("/api/research/genesis?limit=1000"))).status).toBe(400);
  });

  it("atlas: lists without a wallet; a wallet needs HELIUS_API_KEY; bad addresses are 400", async () => {
    const { GET } = await import("../../api/research/atlas.js");
    expect(await (await GET(req("/api/research/atlas"))).json()).toMatchObject({ agent: "atlas", count: 0 });
    expect((await GET(req("/api/research/atlas?wallet=nope"))).status).toBe(400);
    const r = await GET(req(`/api/research/atlas?wallet=${f1.user}`));
    expect(r.status).toBe(503);
    expect((await r.json()).error).toMatch(/HELIUS_API_KEY/);
  });

  it("only mocked public sources were contacted", () => {
    expect(external.every((u) => /^https:\/\/(api\.mainnet-beta\.solana\.com|api\.geckoterminal\.com|api\.dexscreener\.com)(\/|$)/.test(u))).toBe(true);
  });
});
