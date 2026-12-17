import { describe, it, expect, vi } from "vitest";
import * as btc from "@scure/btc-signer";
import { buildReveal, dnaBytes, generateEphemeralKey } from "../../src/client/btc-client.js";
import { sampleAgent } from "./fixtures.js";

const registry = vi.hoisted(() => ({ fingerprints: new Set<string>() }));
vi.mock("../../lib/db.js", () => ({
  DbUnavailable: class extends Error {},
  rateHit: async () => true,
  getAgentByFingerprint: async (fp: string) => (registry.fingerprints.has(fp) ? { slug: "ferryman", fingerprint: fp } : null),
}));
const { POST } = await import("../../api/btc/broadcast.js");

const posted: { url: string; body: string }[] = [];
globalThis.fetch = (async (u: RequestInfo | URL, init?: RequestInit) => {
  posted.push({ url: String(u), body: String(init?.body) });
  return new Response("ab".repeat(32));
}) as typeof fetch;

const call = (body: unknown) =>
  POST(new Request("http://localhost/api/btc/broadcast", { method: "POST", headers: { host: "localhost", "content-type": "application/json" }, body: JSON.stringify(body) }));

describe("POST /api/btc/broadcast", () => {
  it("forwards a signed reveal of a published agent to the network's Esplora", async () => {
    registry.fingerprints.add((await sampleAgent()).fingerprint);
    const recv = btc.p2tr(btc.utils.pubSchnorr(new Uint8Array(32).fill(9)), undefined, btc.TEST_NETWORK).address!;
    const dna = (await sampleAgent()).dnaCanonical!;
    const r = buildReveal({ privKey: generateEphemeralKey(), body: dnaBytes(dna), net: "signet", commit: { txid: "cd".repeat(32), vout: 0, value: 20000n }, receiveAddress: recv, fee: 500n });
    const res = await call({ network: "signet", hex: r.hex });
    expect(res.status).toBe(200);
    expect(posted.at(-1)).toEqual({ url: "https://mempool.space/signet/api/tx", body: r.hex });
  });
  it("refuses to relay inscriptions that are not ContinuSI DNA (L6)", async () => {
    const n = posted.length;
    const recv = btc.p2tr(btc.utils.pubSchnorr(new Uint8Array(32).fill(9)), undefined, btc.TEST_NETWORK).address!;
    const r = buildReveal({ privKey: generateEphemeralKey(), body: dnaBytes('{"a":1}'), net: "signet", commit: { txid: "cd".repeat(32), vout: 0, value: 5000n }, receiveAddress: recv, fee: 500n });
    expect((await call({ network: "signet", hex: r.hex })).status).toBe(400);
    expect(posted.length).toBe(n);
  });
  it("rejects non-hex, oversized, non-inscription and unsupported-network bodies", async () => {
    const n = posted.length;
    expect((await call({ network: "signet", hex: "zz" })).status).toBe(400);
    expect((await call({ network: "signet", hex: "00".repeat(400_001) })).status).toBe(413);
    expect((await call({ network: "signet", hex: "0200000000" })).status).toBe(400);
    // Mainnet broadcast is gated: IMMORTAL_BTC_NETWORK=mainnet AND BTC_MAINNET_ENABLED=true.
    expect((await call({ network: "mainnet", hex: "00" })).status).toBe(403);
    expect((await call({ network: "regtest", hex: "00" })).status).toBe(400);
    expect(posted.length).toBe(n);
  });
  it("refuses valid DNA that is not published in the registry", async () => {
    const n = posted.length;
    const recv = btc.p2tr(btc.utils.pubSchnorr(new Uint8Array(32).fill(9)), undefined, btc.TEST_NETWORK).address!;
    const a = await sampleAgent();
    const other = a.dnaCanonical!.replace("Ferryman", "Ferrymen");
    const r = buildReveal({ privKey: generateEphemeralKey(), body: dnaBytes(other), net: "signet", commit: { txid: "cd".repeat(32), vout: 0, value: 20000n }, receiveAddress: recv, fee: 500n });
    const res = await call({ network: "signet", hex: r.hex });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/Publish this agent/);
    expect(posted.length).toBe(n);
  });
  it("mainnet broadcast passes the gate only with both flags", async () => {
    vi.stubEnv("IMMORTAL_BTC_NETWORK", "mainnet");
    expect((await call({ network: "mainnet", hex: "zz" })).status).toBe(403);
    vi.stubEnv("BTC_MAINNET_ENABLED", "true");
    expect((await call({ network: "mainnet", hex: "zz" })).status).toBe(400); // past the gate, then hex validation
    vi.unstubAllEnvs();
  });
  it("refuses cross-site posts", async () => {
    const res = await POST(new Request("http://localhost/api/btc/broadcast", { method: "POST", headers: { host: "localhost", origin: "https://evil.example" }, body: "{}" }));
    expect(res.status).toBe(403);
  });
});
