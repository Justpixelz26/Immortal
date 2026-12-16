/**
 * Synchronous, zero-dependency checks used by the secret scanner to tell real key material from
 * look-alikes: base58 decoding, SHA-256, SHA-512, Ed25519 public-key derivation and the BIP-39
 * mnemonic checksum. Detection only; nothing here signs or stores anything.
 */
import { BIP39_ENGLISH } from "./bip39-words.js";

/* ----------------------------------------------------------------- base58 */

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function base58Decode(s: string): Uint8Array | null {
  if (!s || s.length > 200) return null;
  let n = 0n;
  for (const c of s) {
    const v = B58.indexOf(c);
    if (v < 0) return null;
    n = n * 58n + BigInt(v);
  }
  const out: number[] = [];
  while (n > 0n) {
    out.push(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const c of s) {
    if (c !== "1") break;
    out.push(0);
  }
  return Uint8Array.from(out.reverse());
}

/* ----------------------------------------------------------------- SHA-256 (sync) */

const K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256Sync(msg: Uint8Array): Uint8Array {
  const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const len = msg.length;
  const padded = new Uint8Array(Math.ceil((len + 9) / 64) * 64);
  padded.set(msg);
  padded[len] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 8, Math.floor((len * 8) / 2 ** 32));
  dv.setUint32(padded.length - 4, (len * 8) >>> 0);
  const W = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let o = 0; o < padded.length; o += 64) {
    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(o + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3);
      const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K256[i] + W[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] += a; H[1] += b; H[2] += c; H[3] += d; H[4] += e; H[5] += f; H[6] += g; H[7] += h;
  }
  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  H.forEach((v, i) => odv.setUint32(i * 4, v));
  return out;
}

/* ----------------------------------------------------------------- SHA-512 (sync, BigInt) */

const K512 = [
  "428a2f98d728ae22", "7137449123ef65cd", "b5c0fbcfec4d3b2f", "e9b5dba58189dbbc", "3956c25bf348b538", "59f111f1b605d019", "923f82a4af194f9b", "ab1c5ed5da6d8118",
  "d807aa98a3030242", "12835b0145706fbe", "243185be4ee4b28c", "550c7dc3d5ffb4e2", "72be5d74f27b896f", "80deb1fe3b1696b1", "9bdc06a725c71235", "c19bf174cf692694",
  "e49b69c19ef14ad2", "efbe4786384f25e3", "0fc19dc68b8cd5b5", "240ca1cc77ac9c65", "2de92c6f592b0275", "4a7484aa6ea6e483", "5cb0a9dcbd41fbd4", "76f988da831153b5",
  "983e5152ee66dfab", "a831c66d2db43210", "b00327c898fb213f", "bf597fc7beef0ee4", "c6e00bf33da88fc2", "d5a79147930aa725", "06ca6351e003826f", "142929670a0e6e70",
  "27b70a8546d22ffc", "2e1b21385c26c926", "4d2c6dfc5ac42aed", "53380d139d95b3df", "650a73548baf63de", "766a0abb3c77b2a8", "81c2c92e47edaee6", "92722c851482353b",
  "a2bfe8a14cf10364", "a81a664bbc423001", "c24b8b70d0f89791", "c76c51a30654be30", "d192e819d6ef5218", "d69906245565a910", "f40e35855771202a", "106aa07032bbd1b8",
  "19a4c116b8d2d0c8", "1e376c085141ab53", "2748774cdf8eeb99", "34b0bcb5e19b48a8", "391c0cb3c5c95a63", "4ed8aa4ae3418acb", "5b9cca4f7763e373", "682e6ff3d6b2b8a3",
  "748f82ee5defb2fc", "78a5636f43172f60", "84c87814a1f0ab72", "8cc702081a6439ec", "90befffa23631e28", "a4506cebde82bde9", "bef9a3f7b2c67915", "c67178f2e372532b",
  "ca273eceea26619c", "d186b8c721c0c207", "eada7dd6cde0eb1e", "f57d4f7fee6ed178", "06f067aa72176fba", "0a637dc5a2c898a6", "113f9804bef90dae", "1b710b35131c471b",
  "28db77f523047d84", "32caab7b40c72493", "3c9ebe0a15c9bebc", "431d67c49c100d4c", "4cc5d4becb3e42b6", "597f299cfc657e2a", "5fcb6fab3ad6faec", "6c44198c4a475817",
].map((h) => BigInt("0x" + h));
const M64 = (1n << 64n) - 1n;

export function sha512Sync(msg: Uint8Array): Uint8Array {
  const H = [
    "6a09e667f3bcc908", "bb67ae8584caa73b", "3c6ef372fe94f82b", "a54ff53a5f1d36f1", "510e527fade682d1", "9b05688c2b3e6c1f", "1f83d9abfb41bd6b", "5be0cd19137e2179",
  ].map((h) => BigInt("0x" + h));
  const len = msg.length;
  const padded = new Uint8Array(Math.ceil((len + 17) / 128) * 128);
  padded.set(msg);
  padded[len] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setBigUint64(padded.length - 8, BigInt(len) * 8n);
  const rotr = (x: bigint, n: bigint) => ((x >> n) | (x << (64n - n))) & M64;
  const W: bigint[] = new Array(80);
  for (let o = 0; o < padded.length; o += 128) {
    for (let i = 0; i < 16; i++) W[i] = dv.getBigUint64(o + i * 8);
    for (let i = 16; i < 80; i++) {
      const s0 = rotr(W[i - 15], 1n) ^ rotr(W[i - 15], 8n) ^ (W[i - 15] >> 7n);
      const s1 = rotr(W[i - 2], 19n) ^ rotr(W[i - 2], 61n) ^ (W[i - 2] >> 6n);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) & M64;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 80; i++) {
      const t1 = (h + (rotr(e, 14n) ^ rotr(e, 18n) ^ rotr(e, 41n)) + ((e & f) ^ (~e & M64 & g)) + K512[i] + W[i]) & M64;
      const t2 = ((rotr(a, 28n) ^ rotr(a, 34n) ^ rotr(a, 39n)) + ((a & b) ^ (a & c) ^ (b & c))) & M64;
      h = g; g = f; f = e; e = (d + t1) & M64; d = c; c = b; b = a; a = (t1 + t2) & M64;
    }
    const v = [a, b, c, d, e, f, g, h];
    for (let i = 0; i < 8; i++) H[i] = (H[i] + v[i]) & M64;
  }
  const out = new Uint8Array(64);
  const odv = new DataView(out.buffer);
  H.forEach((v, i) => odv.setBigUint64(i * 8, v));
  return out;
}

/* ----------------------------------------------------------------- Ed25519 public key */

const EP = (1n << 255n) - 19n;
const mod = (a: bigint) => ((a % EP) + EP) % EP;
function pow(b: bigint, e: bigint): bigint {
  let r = 1n;
  b = mod(b);
  while (e > 0n) {
    if (e & 1n) r = (r * b) % EP;
    b = (b * b) % EP;
    e >>= 1n;
  }
  return r;
}
const ED_D = mod(-121665n * pow(121666n, EP - 2n));
const ED_D2 = mod(2n * ED_D);
type Ext = [bigint, bigint, bigint, bigint];
const BX = 15112221349535400772501151409588531511454012693041857206046113283949847762202n;
const BY = 46316835694926478169428394003475163141307993866256225615783033603165251855960n;
const BASE: Ext = [BX, BY, 1n, mod(BX * BY)];

function edAdd([X1, Y1, Z1, T1]: Ext, [X2, Y2, Z2, T2]: Ext): Ext {
  const A = mod((Y1 - X1) * (Y2 - X2));
  const B = mod((Y1 + X1) * (Y2 + X2));
  const C = mod(T1 * ED_D2 * T2);
  const D = mod(Z1 * 2n * Z2);
  const E = B - A, F = D - C, G = D + C, H = B + A;
  return [mod(E * F), mod(G * H), mod(F * G), mod(E * H)];
}

/** Ed25519 public key for a 32-byte seed (RFC 8032 §5.1.5). */
export function ed25519PublicKey(seed: Uint8Array): Uint8Array {
  const h = sha512Sync(seed);
  const a = h.slice(0, 32);
  a[0] &= 248;
  a[31] &= 127;
  a[31] |= 64;
  let k = 0n;
  for (let i = 31; i >= 0; i--) k = (k << 8n) | BigInt(a[i]);
  let R: Ext = [0n, 1n, 1n, 0n];
  let Q: Ext = BASE;
  while (k > 0n) {
    if (k & 1n) R = edAdd(R, Q);
    Q = edAdd(Q, Q);
    k >>= 1n;
  }
  const zi = pow(R[2], EP - 2n);
  const x = mod(R[0] * zi);
  let y = mod(R[1] * zi);
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = Number(y & 0xffn);
    y >>= 8n;
  }
  out[31] |= Number(x & 1n) << 7;
  return out;
}

/** True when a base58 string decodes to a 64-byte Solana keypair whose second half is the public key of its first half. */
export function isSolanaKeypairBase58(s: string): boolean {
  const b = base58Decode(s);
  if (!b || b.length !== 64) return false;
  const pub = ed25519PublicKey(b.subarray(0, 32));
  for (let i = 0; i < 32; i++) if (pub[i] !== b[32 + i]) return false;
  return true;
}

/** True when a JSON-style byte array (64 numbers) is a consistent Ed25519 keypair. */
export function isSolanaKeypairBytes(bytes: number[]): boolean {
  if (bytes.length !== 64 || bytes.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return false;
  const b = Uint8Array.from(bytes);
  const pub = ed25519PublicKey(b.subarray(0, 32));
  return pub.every((x, i) => x === b[32 + i]);
}

/* ----------------------------------------------------------------- BIP-39 */

let INDEX: Map<string, number> | null = null;
const wordIndex = () => (INDEX ??= new Map(BIP39_ENGLISH.map((w, i) => [w, i])));

/** True when the words form a BIP-39 English mnemonic of 12–24 words with a valid checksum. */
export function isBip39Mnemonic(words: string[]): boolean {
  if (![12, 15, 18, 21, 24].includes(words.length)) return false;
  const idx = wordIndex();
  let bits = "";
  for (const w of words) {
    const i = idx.get(w);
    if (i === undefined) return false;
    bits += i.toString(2).padStart(11, "0");
  }
  const csLen = words.length / 3;
  const entBits = bits.slice(0, bits.length - csLen);
  const entropy = new Uint8Array(entBits.length / 8);
  for (let i = 0; i < entropy.length; i++) entropy[i] = parseInt(entBits.slice(i * 8, i * 8 + 8), 2);
  const hash = sha256Sync(entropy);
  const want = Array.from(hash, (b) => b.toString(2).padStart(8, "0")).join("").slice(0, csLen);
  return want === bits.slice(bits.length - csLen);
}

/** Finds a checksum-valid BIP-39 mnemonic among runs of consecutive wordlist words in free text. */
export function findBip39Mnemonic(text: string): string | null {
  const tokens = text.toLowerCase().split(/[^a-z]+/).filter(Boolean);
  const idx = wordIndex();
  let run: string[] = [];
  const check = (r: string[]) => {
    for (const n of [24, 21, 18, 15, 12])
      for (let s = 0; s + n <= r.length; s++) {
        const w = r.slice(s, s + n);
        if (isBip39Mnemonic(w)) return w.join(" ");
      }
    return null;
  };
  for (const t of [...tokens, ""]) {
    if (t && idx.has(t)) {
      run.push(t);
      continue;
    }
    if (run.length >= 12) {
      const hit = check(run);
      if (hit) return hit;
    }
    run = [];
  }
  return null;
}
