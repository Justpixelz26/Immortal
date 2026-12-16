/**
 * dist/integration.js (the frontend's backend adapter) with mocked fetch and injected vendor
 * modules. Identity and Bitcoin use the real browser-bundle sources; Solana is mocked.
 */
import { describe, it, expect, vi } from "vitest";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { pubECDSA } from "@scure/btc-signer/utils.js";
import * as identity from "../../src/client/identity.js";
import * as bitcoin from "../../src/client/bitcoin.js";
import { SAMPLE_DNA, sampleAgent } from "../btc/fixtures.js";

const INTEGRATION = "../../dist/integration.js";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const load = async (): Promise<any> => import(/* @vite-ignore */ INTEGRATION);

const WALLET = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const NET = btc.TEST_NETWORK;
const ok = (body: unknown, init: ResponseInit = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" }, ...init });
const health = { ok: true, integrations: { ai: "gateway-oidc", registry: "supabase" }, networks: { pump: { network: "devnet", launches: true }, bitcoin: { network: "signet", inscriptions: true } } };

function memoryStorage() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m };
}

function solanaMock<T extends object>(over: T = {} as T) {
  return {
    startWalletDiscovery: () => {},
    listSolanaWallets: () => [{ name: "Test", icon: "" }],
    SOLANA_WALLET_INSTALL: [],
    connectSolana: async (name: string) => ({ name, address: WALLET }),
    disconnectSolana: async () => {},
    signMessageB58: vi.fn(async () => "5".repeat(88)),
    ...over,
  };
}

/** In-memory signet (Esplora + our /api/btc proxy) backed by real transactions. */
function mockChain() {
  const txs = new Map<string, { hex: string; confirmed: boolean; height?: number }>();
  const utxos = new Map<string, { txid: string; vout: number; value: number; status: { confirmed: boolean } }[]>();
  const index = (raw: string) => {
    const tx = btc.Transaction.fromRaw(hex.decode(raw), { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true });
    txs.set(tx.id, { hex: raw, confirmed: false });
    for (let i = 0; i < tx.outputsLength; i++) {
      const o = tx.getOutput(i);
      const addr = btc.Address(NET).encode(btc.OutScript.decode(o.script!));
      utxos.set(addr, [...(utxos.get(addr) ?? []), { txid: tx.id, vout: i, value: Number(o.amount), status: { confirmed: false } }]);
    }
    return tx.id;
  };
  const esplora = (p: string) => {
    let m: RegExpExecArray | null;
    if ((m = /\/tx\/([0-9a-f]{64})\/hex$/.exec(p))) { const t = txs.get(m[1]); return t ? new Response(t.hex) : new Response("Transaction not found", { status: 404 }); }
    if ((m = /\/tx\/([0-9a-f]{64})\/raw$/.exec(p))) { const t = txs.get(m[1]); return t ? new Response(hex.decode(t.hex)) : new Response("nf", { status: 404 }); }
    if ((m = /\/tx\/([0-9a-f]{64})\/status$/.exec(p))) { const t = txs.get(m[1]); return t ? ok(t.confirmed ? { confirmed: true, block_height: t.height, block_time: 1_765_900_000 } : { confirmed: false }) : new Response("nf", { status: 404 }); }
    return null;
  };
  return { txs, utxos, index, esplora, confirm: (id: string, h: number) => Object.assign(txs.get(id)!, { confirmed: true, height: h }) };
}

function fakeBtcWallet(chain: ReturnType<typeof mockChain>) {
  const payKey = new Uint8Array(32).fill(3);
  const pay = btc.p2wpkh(pubECDSA(payKey), NET);
  const receiveAddress = btc.p2tr(btc.utils.pubSchnorr(new Uint8Array(32).fill(4)), undefined, NET).address!;
  return {
    id: "xverse", name: "Xverse", install: "",
    connect: async () => ({ wallet: "xverse", receiveAddress, paymentAddress: pay.address }),
    send: vi.fn(async (_n: string, to: string, sats: number) => {
      const tx = new btc.Transaction();
      tx.addInput({ txid: "ab".repeat(32), index: 1, witnessUtxo: { script: pay.script, amount: 250_000n } });
      tx.addOutputAddress(to, BigInt(sats), NET);
      tx.addOutputAddress(pay.address!, 250_000n - BigInt(sats) - 300n, NET);
      tx.sign(payKey);
      tx.finalize();
      return chain.index(hex.encode(tx.extract()));
    }),
  };
}

describe("labels keep the verification vocabulary truthful", () => {
  it("preservation and recovery labels", async () => {
    const m = await load();
    expect(m.preservationLabel({ preservation: "preserved" })).toBe("Verified on Bitcoin");
    expect(m.preservationLabel({ preservation: "none" })).toBe("Not preserved on Bitcoin");
    expect(m.recoveryStatus({ verification: { ok: true, legacy: false }, retrieved: null }).label).toBe("Local fingerprint");
    const got = { txidVerified: true, contentCommitted: true, confirmed: true, network: "mainnet" };
    expect(m.recoveryStatus({ verification: { ok: true }, retrieved: got, confirmations: 2 }).verified).toBe(false);
    expect(m.recoveryStatus({ verification: { ok: true }, retrieved: got, confirmations: 3 })).toEqual({ verified: true, label: "Verified on Bitcoin" });
    expect(m.recoveryStatus({ verification: { ok: true }, retrieved: { ...got, contentCommitted: false }, confirmations: 9 }).verified).toBe(false);
    expect(m.recoveryStatus({ verification: { ok: true }, retrieved: { ...got, confirmed: false } }).label).toMatch(/not yet confirmed/);
    expect(m.solExplorer.tx("abc", "devnet")).toBe("https://solscan.io/tx/abc?cluster=devnet");
  });

  it("trims chat history to the hosted limits, ending with the user", async () => {
    const m = await load();
    const msgs = Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `m${i}` }));
    const t = m.trimHistory([...msgs, { role: "user", content: "last" }]);
    expect(t.length).toBeLessThanOrEqual(12);
    expect(t[0].role).toBe("user");
    expect(t.at(-1).content).toBe("last");
  });
});

describe("create → publish", () => {
  it("builds canonical DNA v2 and flags credentials", async () => {
    const m = await load();
    const api = m.createIntegrations({ fetch: vi.fn(), vendor: { identity: async () => identity } });
    const p = await api.prepareDNA({ name: "Tester", purpose: "Testing", mode: "new", symbol: "TST", network: "devnet", knowledge: "public notes" });
    expect(p.ok).toBe(true);
    expect(p.dna.token).toEqual({ chain: "solana", network: "devnet", mode: "new", mint: null, symbol: "TST" });
    const sealed = await identity.sealDna(p.dna);
    expect(p.canonical).toBe(sealed.canonical);
    expect(p.fingerprint).toBe(sealed.fingerprint);
    const bad = await api.prepareDNA({ name: "Leaky", purpose: "x", mode: "new", symbol: "L", network: "devnet", knowledge: "sk-ant-api03-" + "A".repeat(90) });
    expect(bad.secrets.some((s: { severity: string }) => s.severity === "block")).toBe(true);
    const invalid = await api.prepareDNA({ name: "", purpose: "x", mode: "existing", mint: "", network: "mainnet" });
    expect(invalid.ok).toBe(false);
  });

  it("signs the server's exact message and posts the DNA", async () => {
    const m = await load();
    const sol = solanaMock();
    const seen: { url: string; body: unknown }[] = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      seen.push({ url, body });
      if (url === "/api/auth/nonce") return ok({ nonce: "0".repeat(32), message: "exact message" });
      if (url === "/api/agents") return ok({ agent: { slug: "tester-1234abcd" }, association: null }, { status: 201 });
      return ok({ error: "nope" }, { status: 404 });
    });
    const api = m.createIntegrations({ fetch, vendor: { identity: async () => identity, solana: async () => sol } });
    expect((await api.publishAgent({ dna: SAMPLE_DNA, fingerprint: "f".repeat(64) })).ok).toBe(false); // no wallet yet
    expect((await api.connectWallet("Test")).address).toBe(WALLET);
    const r = await api.publishAgent({ dna: SAMPLE_DNA, fingerprint: "f".repeat(64) });
    expect(r).toMatchObject({ ok: true, agent: { slug: "tester-1234abcd" } });
    expect(sol.signMessageB58).toHaveBeenCalledWith("exact message");
    expect(seen.find((s) => s.url === "/api/auth/nonce")!.body).toEqual({ wallet: WALLET, purpose: "publish", fingerprint: "f".repeat(64), token: { mint: SAMPLE_DNA.token.mint, network: "devnet" } });
    expect(seen.find((s) => s.url === "/api/agents")!.body).toEqual({ dna: SAMPLE_DNA, wallet: WALLET, nonce: "0".repeat(32), signature: "5".repeat(88) });
  });

  it("never reports a launch as done before confirmation; associates only after", async () => {
    const m = await load();
    const storage = memoryStorage();
    let state: "unknown" | "confirmed" = "unknown";
    const sol = solanaMock({
      setLaunchGate: vi.fn(), rpcConnection: () => ({}), PUMP_NAME_MAX: 32, PublicKey: class { constructor(public a: string) {} },
      newMintKeypair: () => ({ mint: "Mint1111111111111111111111111111111111111111", secret: "s" }),
      walletSigner: () => ({}),
      signAndSend: vi.fn(async () => ({ signature: "Sig".padEnd(88, "1") })),
      confirmLaunch: vi.fn(async () => (state === "confirmed" ? { state } : { state, reason: "not yet" })),
      launchErrorText: (e: Error) => e.message,
    });
    const posted: string[] = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      posted.push(url);
      if (url === "/api/health") return ok(health);
      if (url === "/api/meta") return ok({ uri: "https://x/api/meta/Mint?k=1" });
      if (url === "/api/auth/nonce") return ok({ nonce: "1".repeat(32), message: "assoc" });
      if (url.endsWith("/associate")) return ok({ association: JSON.parse(String(init!.body)), agent: { slug: "a", association: "launched" } }, { status: 201 });
      return ok({}, { status: 404 });
    });
    const api = m.createIntegrations({ fetch, storage, vendor: { solana: async () => sol } });
    await api.connectWallet("Test");
    const agent = { slug: "arc-1", name: "Archivist", tokenSymbol: "ARC", tokenNetwork: "devnet", creatorWallet: WALLET, fingerprint: "e".repeat(64) };
    const first = await api.launchToken({ agent });
    expect(first).toMatchObject({ ok: false, unconfirmed: true, network: "devnet" });
    expect(posted.some((u) => u.endsWith("/associate"))).toBe(false);
    expect(api.pendingLaunch("arc-1")).toMatchObject({ signature: "Sig".padEnd(88, "1") });
    state = "confirmed";
    const steps: string[] = [];
    const second = await api.launchToken({ agent, onStep: (s: string) => steps.push(s) });
    expect(sol.signAndSend).toHaveBeenCalledTimes(1); // resumed, not re-sent
    expect(second).toMatchObject({ ok: true, confirmed: true });
    expect(steps).toEqual(["sent", "confirmed", "associated"]);
    expect(api.pendingLaunch("arc-1")).toBeNull();
  });
});

describe("Bitcoin: inscribe, verify and resurrect", () => {
  it("inscribes the exact registry bytes, verifies, and reads them back (direct and via relay)", async () => {
    const m = await load();
    const agent = await sampleAgent();
    const chain = mockChain();
    const wallet = fakeBtcWallet(chain);
    const storage = memoryStorage();
    let verifyBody: unknown = null;
    let directDown = false;
    const relayed: string[] = [];
    const fetch = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/health") return ok(health);
      if (url === `/api/agents/${agent.slug}/dna`) return new Response(agent.dnaCanonical, { headers: { "x-immortal-fingerprint": agent.fingerprint } });
      if (url.startsWith("/api/btc/fees")) return ok({ fastestFee: 3, halfHourFee: 2, hourFee: 1, economyFee: 1, minimumFee: 1 });
      if (url.startsWith("/api/btc/utxo/")) return ok(chain.utxos.get(decodeURIComponent(url.split("/api/btc/utxo/")[1].split("?")[0])) ?? []);
      if (url.startsWith("/api/btc/tx/")) return ok({ found: chain.txs.has(url.split("/api/btc/tx/")[1].split("?")[0]) });
      if (url === "/api/btc/broadcast") return ok({ txid: chain.index(JSON.parse(String(init!.body)).hex) });
      if (url === `/api/agents/${agent.slug}/verify`) { verifyBody = JSON.parse(String(init!.body)); return ok({ outcome: "pending", agent: {}, check: { matches: true } }); }
      if (url.startsWith("/api/resurrect/fetch?")) {
        const q = new URLSearchParams(url.split("?")[1]);
        relayed.push(q.get("path")!);
        expect(q.get("source")).toBe("esplora");
        return chain.esplora(q.get("path")!) ?? new Response("?", { status: 400 });
      }
      if (url.startsWith("https://mempool.space/signet/api/")) {
        if (directDown) throw new TypeError("Failed to fetch");
        if (url.endsWith("/blocks/tip/height")) return new Response("271040");
        return chain.esplora(url) ?? new Response("?", { status: 500 });
      }
      return new Response("unmocked " + url, { status: 599 });
    });
    const bitcoinVendor = { ...bitcoin, ADAPTERS: { xverse: wallet } };
    const api = m.createIntegrations({ fetch, storage, sleep: async () => {}, vendor: { identity: async () => identity, bitcoin: async () => bitcoinVendor } });

    const prep = await api.prepareInscription({ agent, walletId: "xverse" });
    expect(prep.ok).toBe(true);
    expect(prep.quote).toMatchObject({ network: "signet", postage: 546, bytes: new TextEncoder().encode(agent.dnaCanonical!).length });
    expect(wallet.send).not.toHaveBeenCalled(); // nothing paid before the user confirms
    await prep.pay();
    expect(bitcoin.loadSession(agent.slug, storage)?.commitTxid).toMatch(/^[0-9a-f]{64}$/); // key saved, resumable
    const done = await api.continueInscription({ agent });
    expect(done.outcome).toBe("pending");
    expect(verifyBody).toEqual({ inscriptionId: done.inscriptionId, network: "signet" });

    // Retrieval in the browser: unconfirmed first, then verified once confirmed.
    const r1 = await api.retrieveInscription(done.inscriptionId, "signet");
    expect(r1.ok).toBe(true);
    expect(r1.via).toBe("direct");
    expect(r1.verification.fingerprint).toBe(agent.fingerprint);
    expect(r1.status.label).toMatch(/not yet confirmed/);
    chain.confirm(done.revealTxid, 271_034);
    const r2 = await api.retrieveInscription(done.inscriptionId, "signet");
    expect(r2.status).toEqual({ verified: true, label: "Verified on Bitcoin" });
    expect(new TextDecoder().decode(r2.retrieved.bytes)).toBe(agent.dnaCanonical);

    // Direct requests blocked → the read-only relay; the browser still checks txid and commitment.
    directDown = true;
    const r3 = await api.retrieveInscription(done.inscriptionId, "signet");
    expect(r3).toMatchObject({ ok: true, via: "relay" });
    expect(r3.retrieved.contentCommitted).toBe(true);
    expect(relayed).toContain(`/tx/${done.revealTxid}/hex`);
    expect((await api.retrieveInscription("nope", "signet")).ok).toBe(false);
  });

  it("imports local files as a local fingerprint (v2 and legacy 1.0)", async () => {
    const m = await load();
    const api = m.createIntegrations({ fetch: vi.fn(), vendor: { identity: async () => identity } });
    const sealed = await identity.sealDna(SAMPLE_DNA);
    const v2 = await api.importDNAFile(sealed.bytes, "a.json");
    expect(v2.verification.ok).toBe(true);
    expect(v2.status.label).toBe("Local fingerprint");
    const legacy = { schemaVersion: "1.0", identityId: "x", name: "Old", description: "", purpose: "p", personality: "", instructions: "", knowledge: "", model: "m", createdAt: "Example identity" };
    const l = await api.importDNAFile(new TextEncoder().encode(JSON.stringify(legacy, null, 2)), "old.json");
    expect(l.verification.legacy).toBe(true);
    expect(l.status.label).toMatch(/legacy 1.0, not canonical/);
    const ex = await api.exampleDNA();
    expect(ex.verification.ok).toBe(true);
    expect(ex.status.verified).toBe(false);
  });
});

describe("chat and research", () => {
  it("streams text and reports budget/unavailable states without fake replies", async () => {
    const m = await load();
    let mode: "stream" | "budget" = "stream";
    const fetch = vi.fn(async () =>
      mode === "stream"
        ? new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("Hel")); c.enqueue(new TextEncoder().encode("lo")); c.close(); } }), { headers: { "x-immortal-model-label": "Claude Haiku 5.5" } })
        : ok({ error: "Chat is paused for today", budget: true }, { status: 503 }),
    );
    const api = m.createIntegrations({ fetch });
    const parts: string[] = [];
    const r = await api.sendAgentMessage("archivist-1", [{ role: "user", content: "hi" }], (_p: string, all: string) => parts.push(all));
    expect(r).toEqual({ ok: true, text: "Hello", model: "Claude Haiku 5.5" });
    expect(parts.at(-1)).toBe("Hello");
    mode = "budget";
    expect(await api.resurrectChat("{}", [{ role: "user", content: "hi" }])).toMatchObject({ ok: false, budget: true });
    expect((await api.sendAgentMessage("genesis!", [{ role: "user", content: "x" }])).ok).toBe(false);
  });

  it("research: items when present, empty on 404", async () => {
    const m = await load();
    const fetch = vi.fn(async (url: string) =>
      url.endsWith("/genesis") ? ok({ items: [{ kind: "genesis.launch", subject: "ABC", source: "RPC", observedAt: "2026-12-16T00:00:00Z", payload: {} }], note: "n" }) : ok({ error: "Unknown" }, { status: 404 }),
    );
    const api = m.createIntegrations({ fetch });
    expect((await api.getResearch("genesis")).items).toHaveLength(1);
    expect(await api.getResearch("oracle")).toMatchObject({ ok: false, items: [] });
  });
});
