import { describe, it, expect, vi, afterEach } from "vitest";
import { investigateWallet, deriveFunder, DISCLAIMER, type Transfer } from "../../lib/agents/atlas.js";
import { ATLAS_LIMITS } from "../../lib/agents/config.js";
import { atlasInvestigate } from "../../lib/agents/service.js";
import { memStore, key } from "./helpers.js";

const NOW = new Date("2026-12-16T12:00:00.000Z");
const ROOT = key(1);
const FUNDER = key(2);
const SOL = "So11111111111111111111111111111111111111111";

/** Each wallet has many counterparties so the caps are exercised. */
function transfersFor(wallet: string, opts: { funder?: string; n?: number; hasMore?: boolean } = {}) {
  const data = [];
  const n = opts.n ?? 40;
  for (let i = 0; i < n; i++) {
    const cp = key(100 + ((wallet.charCodeAt(0) + i) % 60));
    data.push({ signature: `s${wallet.slice(0, 4)}${i}`, timestamp: 1_765_000_000 + i * 60, direction: i % 2 ? "out" : "in", counterparty: cp, mint: SOL, symbol: "SOL", amount: 0.1 + i, amountRaw: "1", decimals: 9 });
  }
  if (opts.funder) data.push({ signature: `fund${wallet.slice(0, 4)}`, timestamp: 1_700_000_000, direction: "in", counterparty: opts.funder, mint: SOL, symbol: "SOL", amount: 2, amountRaw: "2", decimals: 9 });
  return { data, pagination: { hasMore: opts.hasMore ?? false, nextCursor: null } };
}

function helius(opts: { plan: "free" | "paid"; funderOf?: Record<string, string> }) {
  const calls: string[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    expect((init?.headers as Record<string, string>)["X-Api-Key"]).toBe("hk");
    expect(u.searchParams.get("api-key")).toBeNull(); // the key never goes in the URL
    const [, , , wallet, path] = u.pathname.split("/");
    calls.push(`${path}:${wallet.slice(0, 6)}`);
    if (path === "identity" || path === "funded-by") {
      if (opts.plan === "free") return Response.json({ error: "Forbidden", code: 403 }, { status: 403 });
      if (path === "identity") return Response.json({ address: wallet, type: "wallet", name: "Known Trader", category: "Trader", tags: ["trader"] });
      return Response.json({ funder: FUNDER, funderName: "Coinbase 2", funderType: "exchange", mint: SOL, symbol: "SOL", amount: 5, amountRaw: "5", decimals: 9, signature: "fundsig", timestamp: 1_700_000_000, date: "2023-11-14T22:13:20.000Z", slot: 1, explorerUrl: "https://orbmarkets.io/tx/fundsig" });
    }
    if (path === "balances") return Response.json({ balances: [{ mint: "So11111111111111111111111111111111111111112", symbol: "SOL", balance: 3.5, decimals: 9, usdValue: 500 }, { mint: key(9), symbol: "BONK<script>", balance: 10, decimals: 5, usdValue: 1 }], totalUsdValue: 501, pagination: { page: 1, limit: 20, hasMore: false } });
    if (path === "transfers") return Response.json(transfersFor(wallet, { funder: opts.funderOf?.[wallet] ?? (wallet === ROOT ? FUNDER : undefined), hasMore: wallet === ROOT && opts.plan === "free" }));
    return new Response("?", { status: 404 });
  }) as typeof fetch;
  return { f, calls };
}

describe("Atlas investigation", () => {
  it("free plan: 403 on identity → skips funded-by, derives the funder from transfers with low confidence", async () => {
    const { f, calls } = helius({ plan: "free" });
    const r = await investigateWallet(ROOT, { apiKey: "hk", fetch: f, now: () => NOW });
    expect(calls.filter((c) => c.startsWith("funded-by"))).toHaveLength(0);
    expect(r.identity.status).toMatch(/403/);
    expect(r.funding).toMatchObject({ funder: FUNDER, basis: "derived: oldest incoming SOL transfer in window", confidence: "low", signature: `fund${ROOT.slice(0, 4)}` });
    expect(r.limits.notes.join(" ")).toMatch(/paid Helius plan/);
    expect(r.edges.find((e) => e.kind === "funding" && e.to === ROOT)).toMatchObject({ from: FUNDER, basis: expect.stringMatching(/derived/) });
    expect(r.balances).toMatchObject({ solBalance: 3.5, tokens: [{ symbol: "BONK<script>" }] });
    expect(r.disclaimer).toBe(DISCLAIMER);
  });

  it("stays within depth, node, edge and API-call bounds", async () => {
    const { f, calls } = helius({ plan: "free" });
    const r = await investigateWallet(ROOT, { apiKey: "hk", fetch: f, now: () => NOW });
    expect(calls.length).toBeLessThanOrEqual(ATLAS_LIMITS.maxApiCalls);
    expect(r.limits.apiCalls).toBe(calls.length);
    expect(Math.max(...r.nodes.map((n) => n.depth))).toBeLessThanOrEqual(2);
    expect(r.nodes.length).toBeLessThanOrEqual(ATLAS_LIMITS.maxNodes);
    expect(r.edges.length).toBeLessThanOrEqual(ATLAS_LIMITS.maxEdges);
    expect(r.nodes.filter((n) => n.depth === 1 && n.roles.includes("counterparty")).length).toBeLessThanOrEqual(ATLAS_LIMITS.maxCounterparties);
    expect(r.limits.truncated).toBe(true);
    // A tiny call budget stops expansion and says so.
    const small = await investigateWallet(ROOT, { apiKey: "hk", fetch: helius({ plan: "free" }).f, now: () => NOW, maxApiCalls: 3 });
    expect(small.limits.apiCalls).toBe(3);
    expect(small.nodes.every((n) => n.depth <= 1)).toBe(true);
    expect(small.limits.notes.join(" ")).toMatch(/budget/);
  });

  it("paid plan: uses funded-by and identity, flags exchange funding, and grades shared funders as weak", async () => {
    const neighbour = key(100 + ((ROOT.charCodeAt(0) + 0) % 60));
    const { f, calls } = helius({ plan: "paid", funderOf: { [neighbour]: FUNDER } });
    const r = await investigateWallet(ROOT, { apiKey: "hk", fetch: f, now: () => NOW });
    expect(calls).toContain(`funded-by:${ROOT.slice(0, 6)}`);
    expect(r.identity).toMatchObject({ status: "ok", name: "Known Trader" });
    expect(r.funding).toMatchObject({ funder: FUNDER, basis: "helius funded-by", confidence: "reported", funderName: "Coinbase 2" });
    expect(r.limits.notes.join(" ")).toMatch(/exchange/);
    // Exchange-funded: a shared funder is not reported as a signal.
    expect(r.signals.some((s) => s.kind === "shared_funder")).toBe(false);
  });

  it("free plan: a non-exchange funder shared with a neighbour is a weak signal, never ownership", async () => {
    const funderOf = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [key(100 + i), FUNDER]));
    const r = await investigateWallet(ROOT, { apiKey: "hk", fetch: helius({ plan: "free", funderOf }).f, now: () => NOW });
    const s = r.signals.find((x) => x.kind === "shared_funder")!;
    expect(s).toMatchObject({ strength: "weak", wallets: [ROOT, expect.any(String)] });
    expect(s.note).toMatch(/weak signal/);
    expect(JSON.stringify(r.signals)).not.toMatch(/same owner|belongs to/i);
  });

  it("deriveFunder reports none when there is no incoming SOL", () => {
    const ts: Transfer[] = [{ signature: "a", timestamp: 1, direction: "out", counterparty: key(3), mint: SOL, symbol: "SOL", amount: 1 }];
    expect(deriveFunder(ROOT, ts, false)).toMatchObject({ funder: null, confidence: "none" });
  });
});

describe("atlasInvestigate (route/tool service): cache and limits", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("validates the address, requires a key, caches reports, and enforces limits", async () => {
    vi.stubEnv("HELIUS_API_KEY", "");
    const store = memStore();
    const allow = async () => true;
    expect(await atlasInvestigate("not-a-wallet", "c", { store, rate: allow })).toMatchObject({ ok: false, status: 400 });
    expect(await atlasInvestigate(ROOT, "c", { store, rate: allow })).toMatchObject({ ok: false, status: 503 });

    vi.stubEnv("HELIUS_API_KEY", "hk");
    const { f, calls } = helius({ plan: "free" });
    const first = await atlasInvestigate(ROOT, "c", { store, rate: allow, fetch: f, now: () => NOW });
    expect(first).toMatchObject({ ok: true, cached: false, observedAt: NOW.toISOString() });
    expect(store.items).toHaveLength(1);
    expect(store.items[0]).toMatchObject({ kind: "atlas.report", subject: ROOT, source: expect.stringMatching(/Helius Wallet API/) });
    const n = calls.length;
    const second = await atlasInvestigate(ROOT, "c", { store, rate: allow, fetch: f, now: () => new Date(NOW.getTime() + 3_600_000) });
    expect(second).toMatchObject({ ok: true, cached: true });
    expect(calls.length).toBe(n);

    const deny = async (bucket: string) => !bucket.startsWith("atlas-day");
    expect(await atlasInvestigate(key(5), "c", { store, rate: deny, fetch: f, now: () => NOW })).toMatchObject({ ok: false, status: 429 });
  });
});
