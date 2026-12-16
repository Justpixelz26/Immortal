/**
 * Read an Ordinals inscription straight from a Bitcoin transaction.
 *
 * No indexer is required: we download the reveal transaction, find the inscription
 * envelope in its taproot witness, and reassemble the body bytes. An ord server
 * (e.g. ordinals.com) is used as a second, independent source on mainnet.
 */

import { fromHex, toHex } from "./dna.js";

export type BtcNetwork = "mainnet" | "signet" | "testnet4";

export interface Endpoints {
  /** mempool.space-compatible Esplora REST base, e.g. https://mempool.space/api */
  esplora: string;
  /** ord server base, e.g. https://ordinals.com (mainnet only by default) */
  ord?: string;
}

export const DEFAULT_ENDPOINTS: Record<BtcNetwork, Endpoints> = {
  mainnet: { esplora: "https://mempool.space/api", ord: "https://ordinals.com" },
  signet: { esplora: "https://mempool.space/signet/api" },
  testnet4: { esplora: "https://mempool.space/testnet4/api" },
};

export const EXPLORERS: Record<BtcNetwork, { tx: (id: string) => string; inscription: (id: string) => string }> = {
  mainnet: { tx: (t) => `https://mempool.space/tx/${t}`, inscription: (i) => `https://ordinals.com/inscription/${i}` },
  signet: { tx: (t) => `https://mempool.space/signet/tx/${t}`, inscription: (i) => `https://mempool.space/signet/tx/${i.split("i")[0]}` },
  testnet4: { tx: (t) => `https://mempool.space/testnet4/tx/${t}`, inscription: (i) => `https://mempool.space/testnet4/tx/${i.split("i")[0]}` },
};

export function parseInscriptionId(id: string): { txid: string; index: number } {
  const m = /^([0-9a-f]{64})i(\d+)$/.exec(id.trim().toLowerCase());
  if (!m) throw new Error("An inscription ID looks like <64 hex characters>i<number>, for example …a1b2i0");
  return { txid: m[1], index: Number(m[2]) };
}

/* ----------------------------------------------------------------- raw tx parsing */

class Reader {
  o = 0;
  constructor(public b: Uint8Array) {}
  need(n: number) {
    if (this.o + n > this.b.length) throw new Error("Truncated transaction");
  }
  u8() {
    this.need(1);
    return this.b[this.o++];
  }
  bytes(n: number) {
    this.need(n);
    const s = this.b.subarray(this.o, this.o + n);
    this.o += n;
    return s;
  }
  u32() {
    const s = this.bytes(4);
    return (s[0] | (s[1] << 8) | (s[2] << 16)) + s[3] * 0x1000000;
  }
  varint(): number {
    const f = this.u8();
    if (f < 0xfd) return f;
    if (f === 0xfd) {
      const s = this.bytes(2);
      return s[0] | (s[1] << 8);
    }
    if (f === 0xfe) return this.u32();
    const lo = this.u32();
    const hi = this.u32();
    if (hi) throw new Error("varint too large");
    return lo;
  }
}

export interface ParsedTx {
  version: number;
  /** The transaction serialised without segwit marker, flag and witnesses: the bytes its txid commits to. */
  stripped: Uint8Array;
  inputs: { prevTxid: string; vout: number; witness: Uint8Array[] }[];
  outputs: { value: bigint; script: Uint8Array }[];
}

export function parseRawTx(hexOrBytes: string | Uint8Array): ParsedTx {
  const r = new Reader(typeof hexOrBytes === "string" ? fromHex(hexOrBytes.trim()) : hexOrBytes);
  const version = r.u32();
  let segwit = false;
  if (r.b[r.o] === 0x00 && r.b[r.o + 1] === 0x01) {
    segwit = true;
    r.o += 2;
  }
  const ioStart = r.o;
  const nIn = r.varint();
  const inputs: ParsedTx["inputs"] = [];
  for (let i = 0; i < nIn; i++) {
    const prev = r.bytes(32);
    const vout = r.u32();
    r.bytes(r.varint()); // scriptSig
    r.u32(); // sequence
    inputs.push({ prevTxid: toHex(Uint8Array.from(prev).reverse()), vout, witness: [] });
  }
  const nOut = r.varint();
  const outputs: ParsedTx["outputs"] = [];
  for (let i = 0; i < nOut; i++) {
    const v = r.bytes(8);
    let value = 0n;
    for (let k = 7; k >= 0; k--) value = (value << 8n) | BigInt(v[k]);
    outputs.push({ value, script: r.bytes(r.varint()) });
  }
  const ioEnd = r.o;
  if (segwit) for (const inp of inputs) {
    const n = r.varint();
    for (let k = 0; k < n; k++) inp.witness.push(r.bytes(r.varint()));
  }
  const lockStart = r.o;
  r.u32(); // locktime
  if (r.o !== r.b.length) throw new Error("Unexpected bytes after the transaction");
  const stripped = new Uint8Array(4 + (ioEnd - ioStart) + 4);
  stripped.set(r.b.subarray(0, 4), 0);
  stripped.set(r.b.subarray(ioStart, ioEnd), 4);
  stripped.set(r.b.subarray(lockStart, lockStart + 4), 4 + (ioEnd - ioStart));
  return { version, stripped, inputs, outputs };
}

/** The txid of a parsed transaction: double SHA-256 of its stripped serialisation, byte-reversed, as hex. */
export async function computeTxid(tx: ParsedTx): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("Web Crypto is not available in this runtime (needs Node 18+ or a modern browser)");
  const once = new Uint8Array(await subtle.digest("SHA-256", tx.stripped as BufferSource));
  const twice = new Uint8Array(await subtle.digest("SHA-256", once as BufferSource));
  return toHex(twice.reverse());
}

/* ----------------------------------------------------------------- envelope parsing */

type Op = { op: number; data?: Uint8Array };

function decodeScript(s: Uint8Array): Op[] {
  const out: Op[] = [];
  let i = 0;
  while (i < s.length) {
    const op = s[i++];
    let len = -1;
    if (op >= 0x01 && op <= 0x4b) len = op;
    else if (op === 0x4c) len = s[i++];
    else if (op === 0x4d) {
      len = s[i] | (s[i + 1] << 8);
      i += 2;
    } else if (op === 0x4e) {
      len = s[i] | (s[i + 1] << 8) | (s[i + 2] << 16) | (s[i + 3] << 24);
      i += 4;
    }
    if (len >= 0) {
      if (i + len > s.length) throw new Error("Malformed script push");
      out.push({ op, data: s.subarray(i, i + len) });
      i += len;
    } else if (op === 0x00) out.push({ op, data: new Uint8Array(0) });
    else out.push({ op });
  }
  return out;
}

/** Push value of an op, treating OP_1..OP_16 as single-byte numbers (ord accepts both forms for tags). */
function pushValue(o: Op): Uint8Array | null {
  if (o.data) return o.data;
  if (o.op >= 0x51 && o.op <= 0x60) return Uint8Array.of(o.op - 0x50);
  if (o.op === 0x4f) return Uint8Array.of(0x81);
  return null;
}

export interface Envelope {
  contentType: string | null;
  contentEncoding: string | null;
  body: Uint8Array;
  fields: Record<number, Uint8Array[]>;
  /** Index of the transaction input whose witness carries this envelope. */
  input: number;
}

const ORD = [0x6f, 0x72, 0x64];

function parseEnvelopes(script: Uint8Array, input: number): Envelope[] {
  let ops: Op[];
  try {
    ops = decodeScript(script);
  } catch {
    return [];
  }
  const envs: Envelope[] = [];
  for (let i = 0; i + 2 < ops.length; i++) {
    if (!(ops[i].op === 0x00 && ops[i + 1].op === 0x63)) continue;
    const tag = ops[i + 2].data;
    if (!tag || tag.length !== 3 || tag[0] !== ORD[0] || tag[1] !== ORD[1] || tag[2] !== ORD[2]) continue;
    let j = i + 3;
    const fields: Record<number, Uint8Array[]> = {};
    const body: Uint8Array[] = [];
    let inBody = false;
    let closed = false;
    for (; j < ops.length; j++) {
      const o = ops[j];
      if (o.op === 0x68) {
        closed = true;
        break;
      }
      if (inBody) {
        const v = pushValue(o);
        if (!v) break;
        body.push(v);
        continue;
      }
      if (o.op === 0x00) {
        inBody = true;
        continue;
      }
      const k = pushValue(o);
      const val = j + 1 < ops.length ? pushValue(ops[j + 1]) : null;
      if (!k || !val) break;
      const key = k.length === 1 ? k[0] : -1;
      (fields[key] ||= []).push(val);
      j++;
    }
    if (!closed) continue;
    const total = body.reduce((n, b) => n + b.length, 0);
    const joined = new Uint8Array(total);
    let off = 0;
    for (const b of body) {
      joined.set(b, off);
      off += b.length;
    }
    const dec = new TextDecoder();
    envs.push({
      contentType: fields[1]?.[0] ? dec.decode(fields[1][0]) : null,
      contentEncoding: fields[9]?.[0] ? dec.decode(fields[9][0]) : null,
      body: joined,
      fields,
      input,
    });
    i = j;
  }
  return envs;
}

/** All inscription envelopes in a reveal transaction, in inscription-index order. */
export function envelopesFromTx(tx: ParsedTx): Envelope[] {
  const all: Envelope[] = [];
  tx.inputs.forEach((inp, n) => {
    const s = scriptPathOf(inp.witness);
    if (s) all.push(...parseEnvelopes(s.script, n));
  });
  return all;
}

function scriptPathOf(witness: Uint8Array[]): { script: Uint8Array; control: Uint8Array } | null {
  const w = [...witness];
  if (w.length >= 2 && w[w.length - 1][0] === 0x50) w.pop(); // annex
  if (w.length < 2) return null; // key-path spend, no script
  return { script: w[w.length - 2], control: w[w.length - 1] };
}

/* ----------------------------------------------------------------- taproot commitment (BIP 341) */

// secp256k1, Jacobian coordinates. Only what is needed to recompute a taproot output key.
const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const G: [bigint, bigint] = [
  0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
];
type Jac = [bigint, bigint, bigint];
const mod = (a: bigint, m = P) => ((a % m) + m) % m;
function powMod(b: bigint, e: bigint, m = P): bigint {
  let r = 1n;
  b = mod(b, m);
  while (e > 0n) {
    if (e & 1n) r = (r * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return r;
}
function jDouble([x, y, z]: Jac): Jac {
  if (y === 0n || z === 0n) return [0n, 1n, 0n];
  const s = mod(4n * x * y * y);
  const m = mod(3n * x * x);
  const x3 = mod(m * m - 2n * s);
  return [x3, mod(m * (s - x3) - 8n * y * y * y * y), mod(2n * y * z)];
}
function jAdd(a: Jac, b: Jac): Jac {
  if (a[2] === 0n) return b;
  if (b[2] === 0n) return a;
  const z1z1 = mod(a[2] * a[2]);
  const z2z2 = mod(b[2] * b[2]);
  const u1 = mod(a[0] * z2z2);
  const u2 = mod(b[0] * z1z1);
  const s1 = mod(a[1] * b[2] * z2z2);
  const s2 = mod(b[1] * a[2] * z1z1);
  if (u1 === u2) return s1 === s2 ? jDouble(a) : [0n, 1n, 0n];
  const h = mod(u2 - u1);
  const r = mod(s2 - s1);
  const h2 = mod(h * h);
  const h3 = mod(h * h2);
  const x3 = mod(r * r - h3 - 2n * u1 * h2);
  return [x3, mod(r * (u1 * h2 - x3) - s1 * h3), mod(h * a[2] * b[2])];
}
function jMul(k: bigint, pt: Jac): Jac {
  let acc: Jac = [0n, 1n, 0n];
  for (let bit = 255n; bit >= 0n; bit--) {
    acc = jDouble(acc);
    if ((k >> bit) & 1n) acc = jAdd(acc, pt);
  }
  return acc;
}
function toAffine([x, y, z]: Jac): [bigint, bigint] | null {
  if (z === 0n) return null;
  const zi = powMod(z, P - 2n);
  const zi2 = mod(zi * zi);
  return [mod(x * zi2), mod(y * zi2 * zi)];
}
function liftX(x: bigint): Jac | null {
  if (x >= P) return null;
  const c = mod(x * x * x + 7n);
  const y = powMod(c, (P + 1n) / 4n);
  if (mod(y * y) !== c) return null;
  return [x, y & 1n ? P - y : y, 1n];
}
const big = (b: Uint8Array) => BigInt("0x" + (toHex(b) || "0"));
const bytes32 = (n: bigint) => fromHex(n.toString(16).padStart(64, "0"));

async function taggedHash(tag: string, ...parts: Uint8Array[]): Promise<Uint8Array> {
  const subtle = globalThis.crypto.subtle;
  const t = new Uint8Array(await subtle.digest("SHA-256", new TextEncoder().encode(tag)));
  const len = parts.reduce((n, p) => n + p.length, 64);
  const buf = new Uint8Array(len);
  buf.set(t, 0);
  buf.set(t, 32);
  let o = 64;
  for (const p of parts) {
    buf.set(p, o);
    o += p.length;
  }
  return new Uint8Array(await subtle.digest("SHA-256", buf));
}

function compactSize(n: number): Uint8Array {
  if (n < 0xfd) return Uint8Array.of(n);
  if (n <= 0xffff) return Uint8Array.of(0xfd, n & 0xff, n >> 8);
  return Uint8Array.of(0xfe, n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff);
}

function lessThan(a: Uint8Array, b: Uint8Array): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}

/**
 * Checks that a script-path witness (leaf script + control block) is committed to by a
 * P2TR output script: recomputes the tapleaf hash, walks the merkle path, tweaks the internal
 * key and compares the result with the output key (BIP 341). Signatures are not checked; the
 * point is that the leaf script, and so the inscription inside it, is the one the output locked.
 */
export async function taprootCommits(script: Uint8Array, control: Uint8Array, outputScript: Uint8Array): Promise<boolean> {
  if (outputScript.length !== 34 || outputScript[0] !== 0x51 || outputScript[1] !== 0x20) return false;
  if (control.length < 33 || (control.length - 33) % 32 !== 0) return false;
  const leafVersion = control[0] & 0xfe;
  const parity = control[0] & 1;
  const internal = liftX(big(control.subarray(1, 33)));
  if (!internal) return false;
  let k = await taggedHash("TapLeaf", Uint8Array.of(leafVersion), compactSize(script.length), script);
  for (let i = 33; i < control.length; i += 32) {
    const e = control.subarray(i, i + 32);
    k = lessThan(k, e) ? await taggedHash("TapBranch", k, e) : await taggedHash("TapBranch", e, k);
  }
  const t = big(await taggedHash("TapTweak", control.subarray(1, 33), k));
  if (t >= N) return false;
  const q = toAffine(jAdd(internal, jMul(t, [G[0], G[1], 1n])));
  if (!q) return false;
  return toHex(bytes32(q[0])) === toHex(outputScript.subarray(2)) && Number(q[1] & 1n) === parity;
}

/* ----------------------------------------------------------------- network retrieval */

export interface Retrieved {
  inscriptionId: string;
  network: BtcNetwork;
  txid: string;
  contentType: string | null;
  bytes: Uint8Array;
  confirmed: boolean;
  blockHeight: number | null;
  blockTime: string | null; // ISO
  sources: string[]; // which independent sources agreed on these bytes
  txidVerified?: boolean; // always true when returned: the raw transaction was hashed locally and matched the requested txid
  /** The inscription's leaf script was proven (BIP 341) to be committed to by the output it spends. */
  contentCommitted?: boolean;
  /** Index of the reveal input that carries the envelope, and the txid of the output it spends (the commit). */
  envelopeInput?: number;
  commitTxid?: string;
  warnings: string[];
}

async function getText(url: string, f: typeof fetch): Promise<string> {
  const r = await f(url, { headers: { accept: "*/*" } });
  if (!r.ok) throw new Error(`${new URL(url).host} answered ${r.status} for ${new URL(url).pathname}`);
  return r.text();
}

/**
 * Fetches an inscription from Bitcoin and returns its exact bytes.
 * The transaction is parsed locally; on mainnet the ord server copy is compared byte-for-byte.
 */
export async function retrieveInscription(
  inscriptionId: string,
  network: BtcNetwork,
  opts: { endpoints?: Partial<Endpoints>; fetch?: typeof fetch } = {},
): Promise<Retrieved> {
  const f = opts.fetch ?? globalThis.fetch.bind(globalThis);
  const ep = { ...DEFAULT_ENDPOINTS[network], ...opts.endpoints };
  const { txid, index } = parseInscriptionId(inscriptionId);
  const warnings: string[] = [];
  const sources: string[] = [];

  const [hex, statusText] = await Promise.all([getText(`${ep.esplora}/tx/${txid}/hex`, f), getText(`${ep.esplora}/tx/${txid}/status`, f)]);
  const tx = parseRawTx(hex);
  // The source is not trusted: the bytes it returned must hash to the txid we asked for.
  const actualTxid = await computeTxid(tx);
  if (actualTxid !== txid)
    throw new Error(`${new URL(ep.esplora).host} returned a transaction whose txid is ${actualTxid}, not ${txid}; refusing it`);
  const envs = envelopesFromTx(tx);
  const env = envs[index];
  if (!env) throw new Error(envs.length ? `Transaction has ${envs.length} inscription(s); index i${index} does not exist` : "No inscription envelope found in this transaction");
  if (env.contentEncoding) throw new Error(`Inscription body uses content-encoding "${env.contentEncoding}", which this module does not decode`);
  sources.push(new URL(ep.esplora).host + " (raw transaction)");

  // The txid does not cover witness data, so also prove the inscription script is the one the
  // spent output committed to: fetch the previous transaction, check its txid, recompute the key.
  let contentCommitted = false;
  const spent = tx.inputs[env.input];
  const path = scriptPathOf(spent.witness);
  try {
    // Binary form (/raw), so callers that watch for "/hex" responses only ever see the reveal.
    const pr = await f(`${ep.esplora}/tx/${spent.prevTxid}/raw`, { headers: { accept: "*/*" } });
    if (!pr.ok) throw new Error(`${new URL(ep.esplora).host} answered ${pr.status} for the spent transaction`);
    const prev = parseRawTx(new Uint8Array(await pr.arrayBuffer()));
    if ((await computeTxid(prev)) !== spent.prevTxid) throw new Error("previous transaction does not hash to its txid");
    const out = prev.outputs[spent.vout];
    if (!out || !path) throw new Error("spent output not found");
    contentCommitted = await taprootCommits(path.script, path.control, out.script);
    if (!contentCommitted) throw new Error("the inscription script is not committed to by the spent output");
  } catch (e) {
    warnings.push(`Could not prove the witness commitment: ${(e as Error).message}`);
  }

  let bytes = env.body;
  if (ep.ord && network === "mainnet") {
    try {
      const r = await f(`${ep.ord}/content/${inscriptionId}`);
      if (r.ok) {
        const ordBytes = new Uint8Array(await r.arrayBuffer());
        if (ordBytes.length === bytes.length && ordBytes.every((b, i) => b === bytes[i])) sources.push(new URL(ep.ord).host);
        else warnings.push(`${new URL(ep.ord).host} returned different bytes than the transaction; using the transaction`);
      } else warnings.push(`${new URL(ep.ord).host} answered ${r.status}`);
    } catch (e) {
      warnings.push(`${new URL(ep.ord).host} unreachable: ${(e as Error).message}`);
    }
  }

  const status = JSON.parse(statusText) as { confirmed: boolean; block_height?: number; block_time?: number };
  return {
    inscriptionId: `${txid}i${index}`,
    network,
    txid,
    contentType: env.contentType,
    bytes,
    confirmed: !!status.confirmed,
    blockHeight: status.block_height ?? null,
    blockTime: status.block_time ? new Date(status.block_time * 1000).toISOString() : null,
    sources,
    txidVerified: true,
    contentCommitted,
    envelopeInput: env.input,
    commitTxid: spent.prevTxid,
    warnings,
  };
}
