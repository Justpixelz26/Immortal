import { describe, it, expect } from "vitest";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { pubECDSA } from "@scure/btc-signer/utils.js";
import { envelopesFromTx, parseRawTx, retrieveInscription, verifyDnaBytes, sealDna } from "../../lib/resurrect.js";
import {
  POSTAGE, buildReveal, createBtcApi, dnaBytes, estimateRevealVsize, generateEphemeralKey, inscriptionIdFor,
  loadSession, pickCommitUtxo, quote, revealPayment, saveSession, clearSession, addressOnNetwork, type InscribeSession,
} from "../../src/client/btc-client.js";
import { SAMPLE_DNA, sampleAgent } from "./fixtures.js";

const NET = btc.TEST_NETWORK;

/** In-memory Esplora + our /api/btc proxy, backed by real transactions. */
function mockChain() {
  const txs = new Map<string, { hex: string; confirmed: boolean; height?: number; time?: number }>();
  const utxos = new Map<string, { txid: string; vout: number; value: number; status: { confirmed: boolean } }[]>();
  const index = (rawHex: string) => {
    const tx = btc.Transaction.fromRaw(hex.decode(rawHex), { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true });
    txs.set(tx.id, { hex: rawHex, confirmed: false });
    for (let i = 0; i < tx.outputsLength; i++) {
      const o = tx.getOutput(i);
      const addr = btc.Address(NET).encode(btc.OutScript.decode(o.script!));
      utxos.set(addr, [...(utxos.get(addr) ?? []), { txid: tx.id, vout: i, value: Number(o.amount), status: { confirmed: false } }]);
    }
    return tx.id;
  };
  const fetch: typeof globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const p = url.pathname;
    const ok = (body: unknown, type = "application/json") => new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 200, headers: { "content-type": type } });
    let m: RegExpExecArray | null;
    if ((m = /^\/api\/btc\/utxo\/(.+)$/.exec(p))) return ok(utxos.get(decodeURIComponent(m[1])) ?? []);
    if (p === "/api/btc/broadcast" && init?.method === "POST") {
      const { hex: h } = JSON.parse(String(init.body));
      return ok({ txid: index(h) });
    }
    if (p === "/api/btc/fees") return ok({ fastestFee: 3, halfHourFee: 2, hourFee: 1, economyFee: 1, minimumFee: 1 });
    if ((m = /^\/signet\/api\/tx\/([0-9a-f]{64})\/hex$/.exec(p))) {
      const t = txs.get(m[1]);
      return t ? ok(t.hex, "text/plain") : new Response("Transaction not found", { status: 404 });
    }
    if ((m = /^\/signet\/api\/tx\/([0-9a-f]{64})\/raw$/.exec(p))) {
      const t = txs.get(m[1]);
      return t ? new Response(hex.decode(t.hex), { status: 200, headers: { "content-type": "application/octet-stream" } }) : new Response("Transaction not found", { status: 404 });
    }
    if ((m = /^\/signet\/api\/tx\/([0-9a-f]{64})\/status$/.exec(p))) {
      const t = txs.get(m[1]);
      if (!t) return new Response("Transaction not found", { status: 404 });
      return ok(t.confirmed ? { confirmed: true, block_height: t.height, block_time: t.time } : { confirmed: false });
    }
    return new Response("not mocked: " + p, { status: 500 });
  }) as typeof fetch;
  const confirm = (txid: string, height: number, time: number) => Object.assign(txs.get(txid)!, { confirmed: true, height, time });
  return { fetch, index, confirm, txs };
}

/** A wallet with one fake funding UTXO; send() builds and broadcasts a real signed P2WPKH payment. */
function mockWallet(chain: ReturnType<typeof mockChain>) {
  const payKey = new Uint8Array(32).fill(3);
  const ordKey = new Uint8Array(32).fill(4);
  const pay = btc.p2wpkh(pubECDSA(payKey), NET);
  const receiveAddress = btc.p2tr(btc.utils.pubSchnorr(ordKey), undefined, NET).address!;
  const funding = { txid: "ab".repeat(32), vout: 1, value: 250_000n };
  const sent: { to: string; sats: number }[] = [];
  return {
    receiveAddress,
    paymentAddress: pay.address!,
    sent,
    async send(to: string, sats: number) {
      sent.push({ to, sats });
      const tx = new btc.Transaction();
      tx.addInput({ txid: funding.txid, index: funding.vout, witnessUtxo: { script: pay.script, amount: funding.value } });
      tx.addOutputAddress(to, BigInt(sats), NET);
      tx.addOutputAddress(pay.address!, funding.value - BigInt(sats) - 300n, NET);
      tx.sign(payKey);
      tx.finalize();
      return chain.index(hex.encode(tx.extract()));
    },
  };
}

function memoryStorage() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
}

describe("commit → reveal inscription flow (offline)", () => {
  it("inscribes dnaCanonical byte-for-byte and verifies against the fingerprint", async () => {
    const agent = await sampleAgent();
    const chain = mockChain();
    const wallet = mockWallet(chain);
    const api = createBtcApi("http://immortal.test", chain.fetch);
    const storage = memoryStorage();
    const body = dnaBytes(agent.dnaCanonical!);
    expect(addressOnNetwork(wallet.receiveAddress, "signet")).toBe(true);
    expect(addressOnNetwork(wallet.receiveAddress, "mainnet")).toBe(false);

    // Quote: ephemeral key, exact reveal size from a dummy reveal, fee from the proxy.
    const key = generateEphemeralKey();
    const vsize = estimateRevealVsize(key, body, "signet", wallet.receiveAddress);
    const fees = await api.fees("signet");
    const q = quote(vsize, fees.halfHourFee);
    expect(q.postage).toBe(546n);
    expect(q.total).toBe(546n + BigInt(vsize * 2));
    const commitAddress = revealPayment(key, body, "signet").address!;
    expect(commitAddress.startsWith("tb1p")).toBe(true);

    // Persist BEFORE the wallet is asked.
    const session: InscribeSession = {
      v: 1, slug: agent.slug, network: "signet", fingerprint: agent.fingerprint, keyHex: hex.encode(key), commitAddress,
      amount: q.total.toString(), revealFee: q.revealFee.toString(), feeRate: q.feeRate, receiveAddress: wallet.receiveAddress,
      wallet: "xverse", createdAt: new Date().toISOString(),
    };
    saveSession(session, storage);
    expect(wallet.sent).toHaveLength(0);

    const commitTxid = await wallet.send(commitAddress, Number(q.total));
    expect(wallet.sent).toEqual([{ to: commitAddress, sats: Number(q.total) }]);

    // Simulate a refresh: everything comes back from storage + the chain.
    const restored = loadSession(agent.slug, storage)!;
    expect(restored.keyHex).toBe(session.keyHex);
    const utxo = pickCommitUtxo(await api.utxos("signet", restored.commitAddress), BigInt(restored.amount))!;
    expect(utxo).toEqual({ txid: commitTxid, vout: 0, value: q.total });

    const reveal = buildReveal({
      privKey: hex.decode(restored.keyHex), body, net: "signet", commit: utxo, receiveAddress: restored.receiveAddress, fee: BigInt(restored.revealFee),
    });
    expect(reveal.vsize).toBe(vsize); // the dummy estimate is exact
    const revealTxid = await api.broadcast("signet", reveal.hex);
    expect(revealTxid).toBe(reveal.txid);

    // The reveal spends the commit output, pays exactly the quoted fee, delivers 546 sats to the user.
    const parsed = btc.Transaction.fromRaw(hex.decode(reveal.hex), { allowUnknownOutputs: true });
    expect(parsed.getInput(0).txid && hex.encode(parsed.getInput(0).txid!)).toBe(commitTxid);
    expect(parsed.getOutput(0).amount).toBe(POSTAGE);
    expect(btc.Address(NET).encode(btc.OutScript.decode(parsed.getOutput(0).script!))).toBe(wallet.receiveAddress);

    // immortal-resurrect reads the envelope back to the exact bytes.
    const envs = envelopesFromTx(parseRawTx(reveal.hex));
    expect(envs).toHaveLength(1);
    expect(envs[0].contentType).toBe("application/json");
    expect(envs[0].contentEncoding).toBeNull();
    expect(Buffer.from(envs[0].body).equals(Buffer.from(body))).toBe(true);
    expect(new TextDecoder().decode(envs[0].body)).toBe(agent.dnaCanonical);

    // And through the network retrieval path (mempool, then confirmed).
    const id = inscriptionIdFor(revealTxid);
    const pending = await retrieveInscription(id, "signet", { fetch: chain.fetch, endpoints: { esplora: "https://mempool.test/signet/api" } });
    expect(pending.confirmed).toBe(false);
    expect(pending.txidVerified).toBe(true);
    expect(pending.warnings).toEqual([]);
    expect(pending.contentCommitted).toBe(true); // BIP 341 proof against the commit output
    expect(pending.warnings).toEqual([]);
    const v = await verifyDnaBytes(pending.bytes, agent.fingerprint);
    expect(v.matchesExpected).toBe(true);
    expect(v.ok).toBe(true);
    chain.confirm(revealTxid, 271_034, 1_765_900_000);
    const done = await retrieveInscription(id, "signet", { fetch: chain.fetch, endpoints: { esplora: "https://mempool.test/signet/api" } });
    expect(done).toMatchObject({ confirmed: true, blockHeight: 271_034, blockTime: new Date(1_765_900_000_000).toISOString(), contentType: "application/json" });

    clearSession(agent.slug, storage);
    expect(loadSession(agent.slug, storage)).toBeNull();
  });

  it("handles a DNA near the 60 kB limit (many 520-byte pushes)", async () => {
    const big = { ...SAMPLE_DNA, knowledge: Array.from({ length: 14 }, (_, i) => ({ title: `Part ${i}`, content: "é".repeat(2000) })) };
    const sealed = await sealDna(big);
    expect(sealed.bytes.length).toBeGreaterThan(55_000);
    const key = generateEphemeralKey();
    const recv = btc.p2tr(btc.utils.pubSchnorr(new Uint8Array(32).fill(9)), undefined, NET).address!;
    const r = buildReveal({ privKey: key, body: sealed.bytes, net: "signet", commit: { txid: "cd".repeat(32), vout: 0, value: 100_000n }, receiveAddress: recv, fee: 20_000n });
    const env = envelopesFromTx(parseRawTx(r.hex))[0];
    expect(Buffer.from(env.body).equals(Buffer.from(sealed.bytes))).toBe(true);
    expect((await verifyDnaBytes(env.body, sealed.fingerprint)).ok).toBe(true);
    expect(r.hex.length).toBeLessThan(800_000);
  });

  it("refuses a reveal that cannot cover fee plus postage", () => {
    const key = generateEphemeralKey();
    const recv = btc.p2tr(btc.utils.pubSchnorr(new Uint8Array(32).fill(9)), undefined, NET).address!;
    expect(() => buildReveal({ privKey: key, body: dnaBytes("{}"), net: "signet", commit: { txid: "cd".repeat(32), vout: 0, value: 1000n }, receiveAddress: recv, fee: 600n })).toThrow(/not enough/);
  });

  it("ephemeral keys are random and valid", () => {
    const a = generateEphemeralKey();
    const b = generateEphemeralKey();
    expect(a).toHaveLength(32);
    expect(hex.encode(a)).not.toBe(hex.encode(b));
    expect(() => btc.utils.pubSchnorr(a)).not.toThrow();
  });
});
