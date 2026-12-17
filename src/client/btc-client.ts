/**
 * Non-custodial Ordinals inscription, built in the browser.
 *
 * Commit/reveal with micro-ordinals + @scure/btc-signer:
 *  1. An ephemeral taproot key is generated here (crypto.getRandomValues). It only ever
 *     controls the commit output, which holds postage + the reveal fee for a few minutes.
 *  2. The user's own wallet sends that amount to the commit address (a plain send).
 *  3. We sign the reveal with the ephemeral key; its witness carries the DNA bytes exactly,
 *     and its single output (the inscribed sat) goes to the user's ordinals address.
 *
 * Everything in this file is deterministic given its inputs and runs in Node for tests.
 */
import * as btc from "@scure/btc-signer";
import * as ordinals from "micro-ordinals";
import { hex } from "@scure/base";
import type { BtcNet } from "../../lib/types.js";

export const POSTAGE = 546n;
export const DNA_CONTENT_TYPE = "application/json";
/** Upper bound for a standard transaction is 400k weight units; DNA is capped far below this. */
export const MAX_TX_HEX_CHARS = 800_000;

export const NETWORK_LABEL: Record<BtcNet, { name: string; note: string | null; test: boolean }> = {
  signet: { name: "Bitcoin Signet", note: "test network, coins have no value", test: true },
  testnet4: { name: "Bitcoin Testnet4", note: "test network, coins have no value", test: true },
  mainnet: { name: "Bitcoin", note: null, test: false },
};

export const FAUCETS: Record<BtcNet, { label: string; href: string }[]> = {
  signet: [
    { label: "signetfaucet.com", href: "https://signetfaucet.com" },
    { label: "alt.signetfaucet.com", href: "https://alt.signetfaucet.com" },
  ],
  testnet4: [{ label: "mempool.space testnet4 faucet", href: "https://mempool.space/testnet4/faucet" }],
  mainnet: [],
};

export function signerNetwork(net: BtcNet): typeof btc.NETWORK {
  return net === "mainnet" ? btc.NETWORK : btc.TEST_NETWORK;
}

/** Address belongs to the network family (tb1… for signet/testnet4, bc1… for mainnet). */
export function addressOnNetwork(address: string, net: BtcNet): boolean {
  try {
    btc.Address(signerNetwork(net)).decode(address);
    return true;
  } catch {
    return false;
  }
}

/** 32 random bytes from crypto.getRandomValues, re-drawn until they form a valid secp256k1 key. */
export function generateEphemeralKey(): Uint8Array {
  for (let i = 0; i < 8; i++) {
    const k = new Uint8Array(32);
    crypto.getRandomValues(k);
    try {
      btc.utils.pubSchnorr(k);
      return k;
    } catch {
      /* out of range, draw again */
    }
  }
  throw new Error("Could not generate a key with this browser's random number generator");
}

export const dnaBytes = (dnaCanonical: string) => new TextEncoder().encode(dnaCanonical);

export function revealPayment(privKey: Uint8Array, body: Uint8Array, net: BtcNet) {
  const pub = btc.utils.pubSchnorr(privKey);
  const inscription = { tags: { contentType: DNA_CONTENT_TYPE }, body };
  return btc.p2tr(undefined, ordinals.p2tr_ord_reveal(pub, [inscription]), signerNetwork(net), false, [ordinals.OutOrdinalReveal]);
}

export interface CommitUtxo {
  txid: string;
  vout: number;
  value: bigint;
}

/** Smallest overpayment worth returning as its own output (anything less stays with the inscription). */
export const RETURN_EXCESS_MIN = 1_000n;

/**
 * Builds and signs the reveal. The whole commit output minus the fee goes to receiveAddress.
 * With `returnExcess` (manual payments, which may overpay), anything clearly above fee + postage
 * goes back to receiveAddress as a second output, so it isn't locked up with the inscription
 * (which lives on the first output's first sat).
 */
export function buildReveal(p: {
  privKey: Uint8Array;
  body: Uint8Array;
  net: BtcNet;
  commit: CommitUtxo;
  receiveAddress: string;
  fee: bigint;
  returnExcess?: { feeRate: number };
}): { hex: string; txid: string; vsize: number } {
  const pay = revealPayment(p.privKey, p.body, p.net);
  const out = p.commit.value - p.fee;
  if (out < POSTAGE) throw new Error(`The commit output holds ${p.commit.value} sats, not enough for ${p.fee} sats of fee plus ${POSTAGE} sats of postage`);
  const tx = new btc.Transaction({ customScripts: [ordinals.OutOrdinalReveal] });
  tx.addInput({ ...pay, txid: p.commit.txid, index: p.commit.vout, witnessUtxo: { script: pay.script, amount: p.commit.value } });
  const extraFee = p.returnExcess ? BigInt(Math.ceil(43 * Math.max(1, p.returnExcess.feeRate))) : 0n;
  const excess = out - POSTAGE - extraFee;
  if (p.returnExcess && excess >= RETURN_EXCESS_MIN) {
    tx.addOutputAddress(p.receiveAddress, POSTAGE, signerNetwork(p.net));
    tx.addOutputAddress(p.receiveAddress, excess, signerNetwork(p.net));
  } else tx.addOutputAddress(p.receiveAddress, out, signerNetwork(p.net));
  tx.sign(p.privKey, undefined, new Uint8Array(32));
  tx.finalize();
  return { hex: hex.encode(tx.extract()), txid: tx.id, vsize: tx.vsize };
}

/** Exact reveal size, measured by signing a reveal against a placeholder outpoint. */
export function estimateRevealVsize(privKey: Uint8Array, body: Uint8Array, net: BtcNet, receiveAddress: string): number {
  const dummy = buildReveal({
    privKey, body, net, receiveAddress,
    commit: { txid: "00".repeat(32), vout: 0, value: 10_000_000n },
    fee: 1_000n,
  });
  return dummy.vsize;
}

export interface Quote {
  feeRate: number; // sat/vB
  revealVsize: number;
  revealFee: bigint;
  postage: bigint;
  total: bigint; // what the wallet sends to the commit address (wallet adds its own network fee)
}

export function quote(revealVsize: number, feeRate: number): Quote {
  const rate = Math.max(1, Math.ceil(feeRate * 100) / 100);
  const revealFee = BigInt(Math.ceil(revealVsize * rate));
  return { feeRate: rate, revealVsize, revealFee, postage: POSTAGE, total: POSTAGE + revealFee };
}

/** A placeholder taproot receive address used to price a reveal before a wallet is connected. */
export function placeholderReceive(net: BtcNet): string {
  return btc.p2tr(btc.utils.pubSchnorr(new Uint8Array(32).fill(7)), undefined, signerNetwork(net)).address!;
}

export const inscriptionIdFor = (revealTxid: string) => `${revealTxid}i0`;

/* ----------------------------------------------------------- session persistence */

export interface InscribeSession {
  v: 1;
  slug: string;
  network: BtcNet;
  fingerprint: string;
  keyHex: string; // ephemeral key: controls only the commit output, until the reveal confirms
  commitAddress: string;
  amount: string; // sats, decimal string (smallest payment accepted)
  send?: number; // manual payments: the rounded-up amount shown to the user
  revealFee: string;
  feeRate: number;
  receiveAddress: string;
  wallet: string;
  createdAt: string;
  commitTxid?: string;
  commitVout?: number;
  revealTxid?: string;
  revealHex?: string;
  revealBroadcastAt?: string;
}

const sessionKey = (slug: string) => `immortal:inscribe:${slug}`;

export function loadSession(slug: string, storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage): InscribeSession | null {
  try {
    const raw = storage?.getItem(sessionKey(slug));
    if (!raw) return null;
    const s = JSON.parse(raw) as InscribeSession;
    return s && s.v === 1 && s.slug === slug && /^[0-9a-f]{64}$/.test(s.keyHex) ? s : null;
  } catch {
    return null;
  }
}

/** Writes synchronously and reads back, so callers know the key is on disk before a wallet prompt. */
export function saveSession(s: InscribeSession, storage: Pick<Storage, "getItem" | "setItem"> | undefined = globalThis.localStorage): void {
  if (!storage) throw new Error("This browser has no local storage, so the inscription cannot be resumed safely");
  const raw = JSON.stringify(s);
  storage.setItem(sessionKey(s.slug), raw);
  if (storage.getItem(sessionKey(s.slug)) !== raw) throw new Error("Could not save the inscription key in this browser");
}

export function clearSession(slug: string, storage: Pick<Storage, "removeItem"> | undefined = globalThis.localStorage): void {
  try {
    storage?.removeItem(sessionKey(slug));
  } catch {
    /* ignore */
  }
}

/* ----------------------------------------------------------- network (via our proxy) */

export interface Fees { fastestFee: number; halfHourFee: number; hourFee: number; economyFee: number; minimumFee: number }
export interface TxStatus { found: boolean; confirmed: boolean; blockHeight: number | null; blockTime: number | null }
export interface Utxo { txid: string; vout: number; value: number; status: { confirmed: boolean } }

type Fetch = typeof fetch;

async function readJson<T>(r: Response): Promise<T> {
  const data = (await r.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!r.ok || !data) throw new Error(data?.error || `Request failed (${r.status})`);
  return data;
}

export function createBtcApi(base = "", f: Fetch = (...a) => fetch(...a)) {
  const q = (net: BtcNet) => `network=${net}`;
  return {
    async fees(net: BtcNet): Promise<Fees> {
      try {
        return await readJson<Fees>(await f(`${base}/api/btc/fees?${q(net)}`, { cache: "no-store" }));
      } catch (e) {
        // Fallback: ask mempool.space directly from the browser.
        const direct = net === "mainnet" ? "https://mempool.space/api" : `https://mempool.space/${net}/api`;
        try {
          const r = await f(`${direct}/v1/fees/recommended`);
          if (r.ok) return (await r.json()) as Fees;
        } catch {
          /* fall through */
        }
        throw e;
      }
    },
    async utxos(net: BtcNet, address: string): Promise<Utxo[]> {
      return readJson<Utxo[]>(await f(`${base}/api/btc/utxo/${encodeURIComponent(address)}?${q(net)}`, { cache: "no-store" }));
    },
    async tx(net: BtcNet, txid: string): Promise<TxStatus> {
      return readJson<TxStatus>(await f(`${base}/api/btc/tx/${txid}?${q(net)}`, { cache: "no-store" }));
    },
    async broadcast(net: BtcNet, txHex: string): Promise<string> {
      const r = await readJson<{ txid: string }>(
        await f(`${base}/api/btc/broadcast`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ network: net, hex: txHex }) }),
      );
      return r.txid;
    },
  };
}
export type BtcApi = ReturnType<typeof createBtcApi>;

/** Finds the funding output at the commit address, preferring the one with the expected amount. */
export function pickCommitUtxo(utxos: Utxo[], amount: bigint, txid?: string): CommitUtxo | null {
  const usable = utxos.filter((u) => BigInt(u.value) >= amount);
  const u = usable.find((x) => x.txid === txid) ?? usable.find((x) => BigInt(x.value) === amount) ?? usable[0];
  return u ? { txid: u.txid, vout: u.vout, value: BigInt(u.value) } : null;
}

export const fmtSats = (n: bigint | number) => `${BigInt(n).toLocaleString("en-US")} sats`;
