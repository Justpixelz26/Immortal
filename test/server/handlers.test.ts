/**
 * Local smoke test of the Vercel Function handlers, imported directly. Real code paths end to end:
 * dev registry store (temp file), real ed25519 wallet signatures (tweetnacl), real DNA sealing.
 * Every external network call goes through a mocked fetch; nothing leaves the machine.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import nacl from "tweetnacl";
import bs58 from "bs58";
import { sealDna, sha256Hex, type AgentDNA } from "../../lib/resurrect.js";
import { bondingCurveAddress, PUMP_PROGRAM, TOKEN_2022_PROGRAM } from "../../lib/create/pump-layout.js";
import { bondingCurveData, token2022Mint, key } from "../create/helpers.js";

const dir = mkdtempSync(path.join(tmpdir(), "immortal-smoke-"));
const ORIGIN = "http://localhost:3000";
const kp = nacl.sign.keyPair();
const WALLET = bs58.encode(kp.publicKey);
const MINT = key(42);
const CRON = "c".repeat(32);

const rpcCalls: string[] = [];
const external: string[] = [];
const realFetch = globalThis.fetch;

function rpcResult(method: string, params: unknown[]): unknown {
  rpcCalls.push(`${method}:${String(params[0])}`);
  const acct = (data: Uint8Array, owner: string) => ({ value: { owner, lamports: 1, executable: false, data: [Buffer.from(data).toString("base64"), "base64"] } });
  if (method === "getAccountInfo" && params[0] === bondingCurveAddress(MINT))
    return acct(bondingCurveData({ creator: WALLET, vToken: 1_000_000_000n, vQuote: 30_000_000_000n, supply: 1_000_000_000_000_000n }), PUMP_PROGRAM);
  if (method === "getAccountInfo" && params[0] === MINT)
    return acct(token2022Mint({ supply: 1_000_000_000_000_000n, decimals: 6, name: "Archive", symbol: "ARC", uri: "", mint: MINT, authority: WALLET }), TOKEN_2022_PROGRAM);
  if (method === "getAccountInfo") return { value: null };
  if (method === "getSignaturesForAddress") return [];
  throw new Error(`unmocked RPC ${method}`);
}

beforeAll(() => {
  vi.stubEnv("IMMORTAL_DEV_STORE", "1");
  vi.stubEnv("IMMORTAL_DEV_STORE_PATH", path.join(dir, "store.json"));
  vi.stubEnv("CRON_SECRET", CRON);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    external.push(url);
    if (url.startsWith("https://api.devnet.solana.com")) {
      const b = JSON.parse(String(init?.body));
      return Response.json({ jsonrpc: "2.0", id: b.id, result: rpcResult(b.method, b.params) });
    }
    return new Response("blocked in tests", { status: 599 });
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const req = (p: string, init: RequestInit & { json?: unknown } = {}) =>
  new Request(`${ORIGIN}${p}`, {
    method: init.method ?? (init.json !== undefined ? "POST" : "GET"),
    headers: { host: "localhost:3000", origin: ORIGIN, "content-type": "application/json", "x-forwarded-for": "10.1.2.3", ...(init.headers as Record<string, string>) },
    body: init.json !== undefined ? JSON.stringify(init.json) : init.body,
  });
const sign = (message: string) => bs58.encode(nacl.sign.detached(new TextEncoder().encode(message), kp.secretKey));

const dna: AgentDNA = {
  schemaVersion: "2.0",
  identityId: "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a",
  name: "Archivist",
  description: "Keeps a public record of the archive.",
  purpose: "Knowledge archivist",
  personality: "Methodical and helpful.",
  instructions: "Identify gaps in documentation.",
  knowledge: [{ title: "Scope", content: "Public records only." }],
  model: { preferred: "anthropic/claude-haiku-5.5", temperature: 0.5, maxOutputTokens: 700, minContextTokens: 8192 },
  createdAt: "2026-12-16T00:00:00.000Z",
  token: { chain: "solana", network: "devnet", mode: "new", mint: null, symbol: "ARC" },
  lineage: { version: 1, parent: null },
};

describe("handler smoke test (dev store, mocked network)", () => {
  let slug = "";

  it("GET /api/health reports configuration without secrets", async () => {
    vi.stubEnv("HELIUS_API_KEY", "secret-helius-key");
    const { GET } = await import("../../api/health.js");
    const res = await GET(req("/api/health"));
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).not.toContain("secret-helius-key");
    expect(text).not.toContain(CRON);
    const h = JSON.parse(text);
    expect(h.integrations).toMatchObject({ registry: "dev-store", ai: false, cron: true, solanaRpc: { mainnet: "helius", devnet: "helius" } });
    expect(h.networks).toEqual({ pump: { network: "devnet", launches: true }, bitcoin: { network: "signet", inscriptions: true, mainnetReads: true } });
    vi.stubEnv("HELIUS_API_KEY", "");
  });

  it("publishes a new-token agent with a real wallet signature", async () => {
    const { fingerprint } = await sealDna(dna);
    const nonceApi = await import("../../api/auth/nonce.js");
    const n = await (await nonceApi.POST(req("/api/auth/nonce", { json: { wallet: WALLET, purpose: "publish", fingerprint, token: null } }))).json();
    expect(n.message).toContain(`DNA fingerprint ${fingerprint}`);
    expect(n.message).toContain("localhost:3000 asks you to sign");
    const agents = await import("../../api/agents/index.js");
    // A forged signature is refused and does not consume the nonce.
    const forged = await agents.POST(req("/api/agents", { json: { dna, wallet: WALLET, nonce: n.nonce, signature: bs58.encode(new Uint8Array(64).fill(7)) } }));
    expect(forged.status).toBe(401);
    const res = await agents.POST(req("/api/agents", { json: { dna, wallet: WALLET, nonce: n.nonce, signature: sign(n.message) } }));
    const out = await res.json();
    expect(res.status, JSON.stringify(out)).toBe(201);
    expect(out.agent).toMatchObject({ fingerprint, tokenMint: null, association: null, tokenSymbol: "ARC", creatorWallet: WALLET, identityId: dna.identityId, dnaVersion: "2.0" });
    expect(out.association).toBeNull();
    slug = out.agent.slug;
    expect(slug).toBe("archivist-9d8c7b6a");
    // The nonce is single-use.
    const replay = await agents.POST(req("/api/agents", { json: { dna, wallet: WALLET, nonce: n.nonce, signature: sign(n.message) } }));
    expect(replay.status).toBe(401);
  });

  it("lists, reads and serves exact DNA bytes", async () => {
    const list = await (await (await import("../../api/agents/index.js")).GET(req("/api/agents?q=archiv"))).json();
    expect(list.agents.map((a: { slug: string }) => a.slug)).toEqual([slug]);
    const one = await (await import("../../api/agents/[slug]/index.js")).GET(req(`/api/agents/${slug}`));
    expect((await one.json()).agent.dnaCanonical).toBe((await sealDna(dna)).canonical);
    const d = await (await import("../../api/agents/[slug]/dna.js")).GET(req(`/api/agents/${slug}/dna`));
    const bytes = new Uint8Array(await d.arrayBuffer());
    expect(await sha256Hex(bytes)).toBe(d.headers.get("x-immortal-fingerprint"));
    expect(d.headers.get("x-immortal-fingerprint")).toBe((await sealDna(dna)).fingerprint);
    const missing = await (await import("../../api/agents/[slug]/index.js")).GET(req("/api/agents/nobody-here"));
    expect(missing.status).toBe(404);
  });

  it("associates the mint with a signed association record verified on chain (mocked RPC)", async () => {
    const { fingerprint } = await sealDna(dna);
    const association = { mint: MINT, network: "devnet", kind: "verified_creator", evidence: { type: "pump_curve_creator" } };
    const nonceApi = await import("../../api/auth/nonce.js");
    const n = await (await nonceApi.POST(req("/api/auth/nonce", { json: { wallet: WALLET, purpose: "associate", fingerprint, association } }))).json();
    expect(n.message).toContain(`with Solana devnet token ${MINT} as verified_creator.`);
    const api = await import("../../api/agents/[slug]/associate.js");
    const res = await api.POST(req(`/api/agents/${slug}/associate`, { json: { wallet: WALLET, ...association, nonce: n.nonce, signature: sign(n.message) } }));
    const out = await res.json();
    expect(res.status, JSON.stringify(out)).toBe(201);
    expect(out.agent).toMatchObject({ tokenMint: MINT, association: "verified_creator", tokenName: "Archive", tokenSymbol: "ARC" });
    expect(out.association).toMatchObject({ fingerprint, mint: MINT, wallet: WALLET, message: n.message, evidence: { type: "pump_curve_creator" } });
    expect(rpcCalls).toContain(`getAccountInfo:${bondingCurveAddress(MINT)}`);
    // The stored record is independently verifiable: signature over the stored message by the wallet.
    const listed = await (await api.GET(req(`/api/agents/${slug}/associate`))).json();
    const rec = listed.associations[0];
    expect(nacl.sign.detached.verify(new TextEncoder().encode(rec.message), bs58.decode(rec.signature), bs58.decode(rec.wallet))).toBe(true);
    // Second association is refused.
    const n2 = await (await nonceApi.POST(req("/api/auth/nonce", { json: { wallet: WALLET, purpose: "associate", fingerprint, association } }))).json();
    const again = await api.POST(req(`/api/agents/${slug}/associate`, { json: { wallet: WALLET, ...association, nonce: n2.nonce, signature: sign(n2.message) } }));
    expect(again.status).toBe(409);
  });

  it("chat reports unavailable without an AI provider instead of inventing a reply", async () => {
    const { POST } = await import("../../api/agents/[slug]/chat.js");
    const res = await POST(req(`/api/agents/${slug}/chat`, { json: { messages: [{ role: "user", content: "Hello" }] } }));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ unavailable: true });
  });

  it("treasury: no treasury declared, so no estimate; avatar absent → 404", async () => {
    const t = await (await import("../../api/agents/[slug]/treasury.js")).GET(req(`/api/agents/${slug}/treasury`));
    expect(await t.json()).toMatchObject({ declared: false, runtime: { status: "insufficient" } });
    const a = await (await import("../../api/avatar/[slug].js")).GET(req(`/api/avatar/${slug}`));
    expect(a.status).toBe(404);
  });

  it("gated launch endpoints refuse mainnet on a devnet deployment", async () => {
    const meta = await (await import("../../api/meta/index.js")).POST(req("/api/meta", { json: { mint: MINT, network: "mainnet", name: "Archive", symbol: "ARC" } }));
    expect(meta.status).toBe(422);
    const ok = await (await import("../../api/meta/index.js")).POST(req("/api/meta", { json: { mint: MINT, network: "devnet", name: "Archive", symbol: "ARC" } }));
    const { uri } = await ok.json();
    expect(uri).toMatch(new RegExp(`^${ORIGIN}/api/meta/${MINT}\\?`));
    const served = await (await import("../../api/meta/[mint]/index.js")).GET(req(new URL(uri).pathname + new URL(uri).search));
    expect(await served.json()).toMatchObject({ name: "Archive", symbol: "ARC" });
  });

  it("cron: bearer secret required; unimplemented jobs say so; reverify-pending runs", async () => {
    const { POST } = await import("../../api/cron/[job].js");
    expect((await POST(req("/api/cron/reverify-pending", { method: "POST" }))).status).toBe(401);
    expect((await POST(req("/api/cron/reverify-pending", { method: "POST", headers: { authorization: "Bearer wrong" } }))).status).toBe(401);
    const auth = { authorization: `Bearer ${CRON}` };
    expect((await POST(req("/api/cron/unknown", { method: "POST", headers: auth }))).status).toBe(404);
    const g = await POST(req("/api/cron/genesis-indexer", { method: "POST", headers: auth }));
    expect(g.status).toBe(501);
    const r = await POST(req("/api/cron/reverify-pending", { method: "POST", headers: auth }));
    expect(await r.json()).toMatchObject({ job: "reverify-pending", ok: true, checked: 0 });
  });

  it("no request left the machine except mocked Solana devnet RPC", () => {
    expect(external.every((u) => u.startsWith("https://api.devnet.solana.com"))).toBe(true);
  });
});
