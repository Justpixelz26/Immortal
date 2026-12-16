import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(tmpdir(), "immortal-rpc-"));
const realFetch = globalThis.fetch;
const upstream: { url: string; body: { method: string; params: unknown[] } }[] = [];

beforeAll(() => {
  vi.stubEnv("IMMORTAL_DEV_STORE", "1");
  vi.stubEnv("IMMORTAL_DEV_STORE_PATH", path.join(dir, "store.json"));
  vi.stubEnv("HELIUS_API_KEY", "secret-helius-key");
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    upstream.push({ url: String(input), body });
    return Response.json({ jsonrpc: "2.0", id: body.id, result: { value: { blockhash: "abc", lastValidBlockHeight: 1 } } }, { headers: { "x-provider": "secret-helius-key" } });
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const call = async (network: string, body: unknown, headers: Record<string, string> = {}) => {
  const { POST } = await import("../../api/rpc/[network].js");
  return POST(new Request(`http://localhost:3000/api/rpc/${network}`, {
    method: "POST",
    headers: { host: "localhost:3000", origin: "http://localhost:3000", "content-type": "application/json", "x-forwarded-for": "10.9.9.9", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
};

describe("POST /api/rpc/:network (server-side Solana RPC proxy)", () => {
  it("forwards allowlisted reads to the keyed RPC without leaking the key", async () => {
    const res = await call("devnet", { jsonrpc: "2.0", id: 1, method: "getLatestBlockhash", params: [{ commitment: "confirmed" }] });
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(JSON.parse(text).result.value.blockhash).toBe("abc");
    expect(text).not.toContain("secret-helius-key");
    expect(res.headers.get("x-provider")).toBeNull();
    expect(upstream.at(-1)!.url).toContain("devnet.helius-rpc.com");
  });

  it("refuses other methods, batches, bad networks, cross-site calls and oversize bodies", async () => {
    const n = upstream.length;
    expect((await (await call("devnet", { jsonrpc: "2.0", id: 1, method: "getProgramAccounts", params: [] })).json()).error.code).toBe(-32601);
    expect((await (await call("devnet", [{ jsonrpc: "2.0", id: 1, method: "getBalance", params: [] }])).json()).error.code).toBe(-32600);
    expect((await call("testnet", { method: "getBalance", params: [] })).status).toBe(404);
    expect((await call("devnet", { method: "getLatestBlockhash" }, { origin: "https://evil.example" })).status).toBe(403);
    expect((await call("devnet", { method: "getBalance", params: ["x".repeat(10_000)] })).status).toBe(413);
    expect((await (await call("devnet", { id: 2, method: "getBalance", params: ["not-an-address"] })).json()).error.code).toBe(-32602);
    expect(upstream.length).toBe(n);
  });

  it("sends transactions only on the launch network, size-capped", async () => {
    const tx = "A".repeat(400);
    expect((await (await call("mainnet", { id: 3, method: "sendTransaction", params: [tx, { encoding: "base64" }] })).json()).error.message).toMatch(/only be sent on Solana devnet/);
    expect((await (await call("devnet", { id: 4, method: "sendTransaction", params: ["A".repeat(5000)] })).json()).error.code).toBe(-32602);
    const ok = await call("devnet", { id: 5, method: "sendTransaction", params: [tx, { encoding: "base64" }] });
    expect(ok.status).toBe(200);
    expect(upstream.at(-1)!.body.method).toBe("sendTransaction");
  });
});
