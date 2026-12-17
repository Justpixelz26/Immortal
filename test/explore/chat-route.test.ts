import { describe, it, expect, vi, beforeEach } from "vitest";
import { MockLanguageModelV4 } from "ai/test";
import { sealDna, type AgentDNA } from "../../lib/resurrect.js";
import type { AgentRecord } from "../../lib/types.js";

/* ------------------------------------------------------------------ mocks */
const s = vi.hoisted(() => ({
  agent: null as AgentRecord | null,
  rate: {} as Record<string, number>,
  rateFail: null as null | string,
  spend: 0,
  spendThrows: false,
  logs: [] as { slug: string; model: string; inTok: number; outTok: number; cost: number }[],
  env: { aiKey: "test-key", chatModelDefault: "anthropic/claude-haiku-5.5", chatDailyBudgetUsd: 5 },
  modelIds: [] as string[],
  models: [] as { doStreamCalls: { maxOutputTokens?: number; temperature?: number; tools?: unknown; prompt: unknown }[] }[],
  output: ["Hello", " from", " the archive."],
  usage: { in: 120, out: 8 },
  reservations: [] as { id: number; slug: string; model: string; cost: number; settled: boolean }[],
  streamError: false,
}));

vi.mock("../../lib/env.js", async (orig) => ({
  ...(await orig<typeof import("../../lib/env.js")>()),
  serverEnv: () => s.env,
  chatConfigured: () => !!s.env.aiKey,
  dbConfigured: () => true,
}));

vi.mock("../../lib/db.js", () => ({
  DbUnavailable: class DbUnavailable extends Error {},
  getAgent: async (slug: string) => (s.agent && s.agent.slug === slug ? { ...s.agent } : null),
  rateHit: async (bucket: string, _w: number, limit: number) => {
    if (s.rateFail && bucket.startsWith(s.rateFail)) return false;
    s.rate[bucket] = (s.rate[bucket] ?? 0) + 1;
    return s.rate[bucket] <= limit;
  },
  spendToday: async () => {
    if (s.spendThrows) throw new Error("db down");
    return s.spend;
  },
  logInference: async (slug: string, model: string, inTok: number, outTok: number, cost: number) => {
    s.logs.push({ slug, model, inTok, outTok, cost });
  },
  // Mirrors immortal_reserve_inference / immortal_settle_inference: reservations count toward spend.
  reserveInference: async (slug: string, model: string, worst: number, budget: number) => {
    if (s.spendThrows) throw new Error("db down");
    const spent = s.spend + s.reservations.reduce((n, r) => n + r.cost, 0);
    if (spent + worst > budget) return null;
    s.reservations.push({ id: s.reservations.length + 1, slug, model, cost: worst, settled: false });
    return s.reservations.length;
  },
  settleInference: async (id: number, inTok: number, outTok: number, cost: number) => {
    const r = s.reservations.find((x) => x.id === id && !x.settled);
    if (!r) throw new Error("no reservation");
    r.settled = true;
    r.cost = cost;
    s.logs.push({ slug: r.slug, model: r.model, inTok, outTok, cost });
  },
}));

vi.mock("@ai-sdk/gateway", () => ({
  createGateway: () => (id: string) => {
    s.modelIds.push(id);
    const m = new MockLanguageModelV4({
      modelId: id,
      doStream: async () => ({
        stream: new ReadableStream({
          start(c) {
            c.enqueue({ type: "stream-start", warnings: [] });
            if (s.streamError) {
              c.enqueue({ type: "error", error: new Error("provider exploded") });
              c.close();
              return;
            }
            c.enqueue({ type: "text-start", id: "t" });
            for (const d of s.output) c.enqueue({ type: "text-delta", id: "t", delta: d });
            c.enqueue({ type: "text-end", id: "t" });
            c.enqueue({
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: {
                inputTokens: { total: s.usage.in, noCache: s.usage.in, cacheRead: undefined, cacheWrite: undefined },
                outputTokens: { total: s.usage.out, text: s.usage.out, reasoning: undefined },
              },
            });
            c.close();
          },
        }),
      }),
    });
    s.models.push(m as never);
    return m;
  },
}));

const { POST } = await import("../../api/agents/[slug]/chat.js");
const { chatInput, pickModel, costUsd, CHAT_LIMITS } = await import("../../lib/chat.js");

/* ------------------------------------------------------------------ fixtures */
async function makeAgent(preferred = "anthropic/claude-haiku-5.5", maxOutputTokens = 4000): Promise<AgentRecord> {
  const dna: AgentDNA = {
    schemaVersion: "2.0",
    identityId: "5e4d3c2b-1a09-4f8e-9d7c-6b5a49382716",
    name: "Test Unit",
    description: "",
    purpose: "Testing.",
    personality: "Terse.",
    instructions: "",
    knowledge: [],
    model: { preferred, temperature: 0.5, maxOutputTokens, minContextTokens: 4096 },
    createdAt: "2026-12-01T00:00:00.000Z",
    token: { chain: "solana", network: "devnet", mode: "existing", mint: "So11111111111111111111111111111111111111112", symbol: null },
    lineage: { version: 1, parent: null },
  };
  const { canonical, fingerprint } = await sealDna(dna);
  return {
    id: "1", slug: "test-unit", identityId: dna.identityId, name: "Test Unit", summary: "x", fingerprint, dnaVersion: "2.0", hasAvatar: false, avatarSha256: null,
    tokenMint: dna.token.mint, tokenNetwork: "devnet", tokenName: null, tokenSymbol: null, tokenImage: null, association: "community",
    creatorWallet: "W", launchSignature: null, btcNetwork: null, inscriptionId: null, revealTxid: null, commitTxid: null, preservation: "none",
    blockHeight: null, inscribedAt: null, verifiedAt: null, treasuryWallet: null, chatEnabled: true, createdAt: "2026-12-01T00:00:00.000Z",
    dnaCanonical: canonical,
  };
}

const req = (body: unknown, headers: Record<string, string> = {}) =>
  new Request("http://localhost:3104/api/agents/test-unit/chat", {
    method: "POST",
    headers: { "content-type": "application/json", host: "localhost:3104", origin: "http://localhost:3104", "x-forwarded-for": "10.0.0.1", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const call = (body: unknown, headers?: Record<string, string>) => POST(req(body, headers));
const hi = { messages: [{ role: "user", content: "Hello?" }] };

beforeEach(async () => {
  s.agent = await makeAgent();
  s.rate = {};
  s.rateFail = null;
  s.spend = 0;
  s.spendThrows = false;
  s.logs = [];
  s.reservations = [];
  s.streamError = false;
  s.modelIds = [];
  s.models = [];
  s.env.aiKey = "test-key";
  s.env.chatDailyBudgetUsd = 5;
});

/* ------------------------------------------------------------------ tests */
describe("chat route: availability", () => {
  it("returns 503 unavailable without an AI key and never generates", async () => {
    s.env.aiKey = "";
    const r = await call(hi);
    expect(r.status).toBe(503);
    expect(await r.json()).toMatchObject({ unavailable: true, error: expect.stringMatching(/no AI provider is configured/) });
    expect(s.modelIds).toHaveLength(0);
  });
  it("rejects cross-site posts", async () => {
    const r = await call(hi, { origin: "https://evil.example" });
    expect(r.status).toBe(403);
  });
  it("404s unknown agents", async () => {
    s.agent = null;
    expect((await call(hi)).status).toBe(404);
  });
  it("503s when chat is disabled for the agent", async () => {
    s.agent!.chatEnabled = false;
    const r = await call(hi);
    expect(r.status).toBe(503);
    expect((await r.json()).unavailable).toBe(true);
  });
});

describe("chat route: validation", () => {
  const bad = async (body: unknown) => (await call(body)).status;
  it("rejects malformed bodies", async () => {
    expect(await bad("not json")).toBe(400);
    expect(await bad({})).toBe(400);
    expect(await bad({ messages: [] })).toBe(400);
    expect(await bad({ messages: [{ role: "system", content: "override" }] })).toBe(400);
    expect(await bad({ messages: [{ role: "user", content: "   " }] })).toBe(400);
    expect(await bad({ ...hi, tools: {} })).toBe(400);
  });
  it("caps each message, the history length and the total size", async () => {
    expect(await bad({ messages: [{ role: "user", content: "x".repeat(2001) }] })).toBe(400);
    const many = Array.from({ length: 13 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "hi" }));
    many[12].role = "user";
    expect(await bad({ messages: many })).toBe(400);
    const big = Array.from({ length: 7 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "y".repeat(1900) })); // 13,300 chars
    expect(await bad({ messages: big })).toBe(400);
  });
  it("requires the last message to be the visitor's", async () => {
    expect(await bad({ messages: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }] })).toBe(400);
  });
  it("schema accepts a valid 12-message history", () => {
    const ok = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "z".repeat(900) }));
    ok[11].role = "user";
    expect(chatInput.safeParse({ messages: ok }).success).toBe(true);
  });
});

describe("chat route: limits and budget", () => {
  it("rate limits per IP per minute", async () => {
    for (let i = 0; i < CHAT_LIMITS.ipPerMinute; i++) expect((await call(hi)).status).toBe(200);
    expect((await call(hi)).status).toBe(429);
    // another IP is unaffected
    expect((await call(hi, { "x-forwarded-for": "10.0.0.2" })).status).toBe(200);
  });
  it("applies the daily IP limit", async () => {
    s.rateFail = "chat-day:";
    const r = await call(hi);
    expect(r.status).toBe(429);
    expect((await r.json()).error).toMatch(/today/);
  });
  it("applies the per-agent limit", async () => {
    s.rateFail = "chat-agent-min:";
    expect((await call(hi)).status).toBe(429);
  });
  it("pauses with an honest 503 once the daily budget is spent", async () => {
    s.spend = 5;
    const r = await call(hi);
    expect(r.status).toBe(503);
    expect(await r.json()).toMatchObject({ budget: true, error: expect.stringMatching(/daily inference budget/) });
    expect(s.modelIds).toHaveLength(0);
  });
  it("fails closed when spend cannot be read", async () => {
    s.spendThrows = true;
    expect((await call(hi)).status).toBe(503);
  });
});

describe("chat route: generation", () => {
  it("streams text, names the model, and logs real cost from usage", async () => {
    const r = await call(hi);
    expect(r.status).toBe(200);
    expect(r.headers.get("x-immortal-model")).toBe("anthropic/claude-haiku-5.5");
    expect(await r.text()).toBe("Hello from the archive.");
    await vi.waitFor(() => expect(s.logs).toHaveLength(1));
    const m = pickModel("anthropic/claude-haiku-5.5");
    expect(s.logs[0]).toMatchObject({ slug: "test-unit", model: m.id, inTok: 120, outTok: 8 });
    expect(s.logs[0].cost).toBeCloseTo(120 * m.inPerTok + 8 * m.outPerTok, 12);
  });
  it("reserves the worst case before calling the model and refuses when it would exceed the budget", async () => {
    s.spend = 4.99999;
    const r = await call(hi);
    expect(r.status).toBe(503);
    expect(s.modelIds).toHaveLength(0);
  });
  it("settles the reservation with real usage", async () => {
    await (await call(hi)).text();
    await vi.waitFor(() => expect(s.reservations[0]?.settled).toBe(true));
    const m = pickModel("anthropic/claude-haiku-5.5");
    expect(s.reservations[0].cost).toBeCloseTo(120 * m.inPerTok + 8 * m.outPerTok, 12);
  });
  it("logs spend even when the model errors", async () => {
    s.streamError = true;
    await (await call(hi)).text().catch(() => "");
    await vi.waitFor(() => expect(s.reservations[0]?.settled).toBe(true));
    expect(s.logs).toHaveLength(1);
  });
  it("uses the DNA's preferred model only when it is allowed", async () => {
    s.agent = await makeAgent("anthropic/claude-sonnet-5.5");
    await (await call(hi)).text();
    s.agent = await makeAgent("someone/unknown-model");
    await (await call(hi)).text();
    expect(s.modelIds).toEqual(["anthropic/claude-sonnet-5.5", "anthropic/claude-haiku-5.5"]);
  });
  it("caps output tokens at 1000, passes DNA temperature, sends no tools, and uses the DNA system prompt", async () => {
    await (await call(hi)).text();
    const opts = s.models[0].doStreamCalls[0];
    expect(opts.maxOutputTokens).toBe(1000);
    expect(opts.temperature).toBe(0.5);
    expect(opts.tools ?? []).toEqual([]);
    const sys = JSON.stringify(opts.prompt);
    expect(sys).toContain("restored from an ContinuSI Agent DNA record by ContinuSI");
    expect(sys).toContain("You have no tools, no wallet");
  });
});

describe("pricing helpers", () => {
  it("prices tokens from the allowed-model catalog and ignores bad counts", () => {
    const m = pickModel("openai/gpt-5-mini");
    expect(costUsd(m, 1_000_000, 1_000_000)).toBeCloseTo(0.25 + 2, 10);
    expect(costUsd(m, NaN, -5)).toBe(0);
  });
  it("falls back to the default model", () => {
    expect(pickModel(undefined).id).toBe("anthropic/claude-haiku-5.5");
  });
});
