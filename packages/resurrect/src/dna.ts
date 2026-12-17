/**
 * ContinuSI Agent DNA — schemaVersion "2.0".
 *
 * The DNA is a JSON document that keeps the field names of the original ContinuSI frontend
 * (schemaVersion 1.0) and adds a canonical serialisation. The canonical bytes (see canonicalize)
 * are what gets inscribed on Bitcoin, and the SHA-256 of exactly those bytes is the fingerprint.
 * Zero dependencies; runs in browsers and Node 18+.
 *
 * Legacy 1.0 files (pretty-printed JSON exported by the frontend prototype) can still be imported:
 * they are hashed as the exact uploaded bytes and flagged "legacy, not canonical".
 */
import { findBip39Mnemonic, isSolanaKeypairBase58, isSolanaKeypairBytes, base58Decode } from "./keys.js";

export const DNA_SCHEMA_VERSION = "2.0" as const;
export const LEGACY_SCHEMA_VERSION = "1.0" as const;
export const DNA_MAX_BYTES = 60_000;

/** Field limits (UTF-16 code units, as String.length counts them). Shared with the frontend. */
export const DNA_LIMITS = {
  name: 60,
  description: 1200,
  purpose: 100,
  personality: 250,
  instructions: 4000,
  knowledgeEntries: 24,
  knowledgeTitle: 120,
  knowledgeContent: 4000,
  modelId: 120,
  symbol: 10,
  parent: 200,
} as const;

export interface DnaKnowledge {
  title: string;
  content: string;
}

export interface DnaImage {
  sha256: string; // hex digest of the image bytes
  mime: "image/webp" | "image/png" | "image/jpeg";
  uri?: string; // where the image can be fetched (not guaranteed to persist)
  data?: string; // optional strict base64 bytes, so the face survives with the identity
}

export interface DnaToken {
  chain: "solana";
  network: "mainnet" | "devnet";
  /** "new": a token launched for this agent; "existing": an existing community token. */
  mode: "new" | "existing";
  /** Required for "existing". For "new" it may be null when the mint is only known after preservation (see association records). */
  mint: string | null;
  symbol: string | null;
}

/** Agent DNA v2. Every member is immutable identity: no status, balances, conversations or secrets. */
export interface AgentDNA {
  schemaVersion: typeof DNA_SCHEMA_VERSION;
  identityId: string; // UUID v4
  name: string;
  description: string;
  purpose: string;
  personality: string;
  instructions: string;
  knowledge: DnaKnowledge[];
  model: {
    preferred: string; // e.g. "anthropic/claude-haiku-5.5"
    temperature: number; // 0..1
    maxOutputTokens: number;
    minContextTokens: number;
  };
  image?: DnaImage;
  createdAt: string; // ISO 8601, UTC
  token: DnaToken;
  lineage: {
    version: number; // 1 for the original identity
    parent: string | null; // inscription id or fingerprint of the previous DNA, for Eternal Memory updates
  };
}

/** The frontend prototype's export format. Importable, never canonical. */
export interface LegacyDnaV1 {
  schemaVersion: typeof LEGACY_SCHEMA_VERSION;
  identityId: string;
  name: string;
  description: string;
  purpose: string;
  personality: string;
  instructions: string;
  knowledge: string;
  model: string;
  createdAt: string;
  token?: { mode?: string; mint?: string | null; symbol?: string | null };
  preservation?: { status?: string };
}

export type DnaIssue = { path: string; message: string };

/* ----------------------------------------------------------------- canonical form */

/**
 * Deterministic JSON: object keys sorted by UTF-16 code unit order, no insignificant
 * whitespace, strings NFC-normalised, numbers must be finite. `undefined` members are dropped.
 */
export function canonicalize(value: unknown): string {
  return ser(value);
}

function ser(v: unknown): string {
  if (v === null) return "null";
  switch (typeof v) {
    case "boolean":
      return v ? "true" : "false";
    case "number":
      if (!Number.isFinite(v)) throw new Error("DNA numbers must be finite");
      return JSON.stringify(Object.is(v, -0) ? 0 : v);
    case "string":
      return JSON.stringify(v.normalize("NFC"));
    case "object": {
      if (Array.isArray(v)) return "[" + v.map((x) => (x === undefined ? "null" : ser(x))).join(",") + "]";
      const o = v as Record<string, unknown>;
      const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
      return "{" + keys.map((k) => JSON.stringify(k.normalize("NFC")) + ":" + ser(o[k])).join(",") + "}";
    }
    default:
      throw new Error(`Unsupported value in DNA: ${typeof v}`);
  }
}

export const utf8 = {
  encode: (s: string) => new TextEncoder().encode(s),
  decode: (b: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(b),
};

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? utf8.encode(data) : data;
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("Web Crypto is not available in this runtime (needs Node 18+ or a modern browser)");
  const digest = await subtle.digest("SHA-256", bytes as BufferSource);
  return toHex(new Uint8Array(digest));
}

export function toHex(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, "0");
  return s;
}

export function fromHex(h: string): Uint8Array {
  if (h.length % 2 || /[^0-9a-f]/i.test(h)) throw new Error("Invalid hex");
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Canonical bytes + fingerprint for a DNA object. */
export async function sealDna(dna: AgentDNA): Promise<{ canonical: string; bytes: Uint8Array; fingerprint: string }> {
  const canonical = canonicalize(dna);
  const bytes = utf8.encode(canonical);
  if (bytes.length > DNA_MAX_BYTES) throw new Error(`DNA is ${bytes.length} bytes; the limit is ${DNA_MAX_BYTES}`);
  return { canonical, bytes, fingerprint: await sha256Hex(bytes) };
}

/* ----------------------------------------------------------------- validation */

const isStr = (v: unknown, max: number, min = 0) => typeof v === "string" && v.length >= min && v.length <= max;

/** ISO 8601 UTC timestamp, e.g. 2026-12-16T00:00:00.000Z (milliseconds optional). */
export const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
/** RFC 4122 version 4 UUID, lowercase. */
export const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** Strict, padded standard base64. */
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
/** Max embedded image: 120 kB of bytes as base64. */
export const IMAGE_DATA_MAX_CHARS = 160_004;
const SYMBOL = /^[A-Za-z0-9$._-]+$/;

/** True for canonical, strictly padded base64 that round-trips (no stray bits, no other alphabet). */
export function isStrictBase64(s: string): boolean {
  if (typeof s !== "string" || s.length % 4 !== 0 || !BASE64.test(s)) return false;
  try {
    return btoa(atob(s)) === s;
  } catch {
    return false;
  }
}

/** A Solana public key: base58 that decodes to exactly 32 bytes. */
export function isSolanaAddress(s: unknown): s is string {
  if (typeof s !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return false;
  const b = base58Decode(s);
  return !!b && b.length === 32;
}

const IMAGE_URI = /^(?:https:\/\/[^\s<>"']+|http:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?\/[^\s<>"']*|ipfs:\/\/[A-Za-z0-9./_-]+|ar:\/\/[A-Za-z0-9_-]+)$/;

function unknownKeys(o: unknown, allowed: string[], path: string, add: (p: string, m: string) => void) {
  if (!o || typeof o !== "object" || Array.isArray(o)) return;
  const set = new Set(allowed);
  for (const k of Object.keys(o)) if (!set.has(k)) add(path ? `${path}.${k}` : k, "Unknown field");
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export const DNA_TOP_LEVEL = [
  "schemaVersion", "identityId", "name", "description", "purpose", "personality", "instructions",
  "knowledge", "model", "image", "createdAt", "token", "lineage",
] as const;

/** Validates a v2 DNA. Returns every problem found; an empty list means valid. */
export function validateDna(input: unknown): DnaIssue[] {
  const issues: DnaIssue[] = [];
  const add = (path: string, message: string) => issues.push({ path, message });
  if (!isObj(input)) return [{ path: "", message: "DNA must be a JSON object" }];
  const d = input as Partial<AgentDNA> & Record<string, unknown>;
  const L = DNA_LIMITS;

  if (d.schemaVersion !== DNA_SCHEMA_VERSION)
    add("schemaVersion", d.schemaVersion === LEGACY_SCHEMA_VERSION ? 'Legacy 1.0 DNA is not canonical; import it as legacy or upgrade it to "2.0"' : `Expected "${DNA_SCHEMA_VERSION}"`);
  if (typeof d.identityId !== "string" || !UUID_V4.test(d.identityId)) add("identityId", "Must be a lowercase UUID v4");
  if (!isStr(d.name, L.name, 1) || !(d.name as string).trim()) add("name", `Name must be 1–${L.name} characters`);
  if (!isStr(d.description, L.description)) add("description", `Description must be at most ${L.description} characters`);
  if (!isStr(d.purpose, L.purpose, 1) || !(d.purpose as string).trim()) add("purpose", `Purpose must be 1–${L.purpose} characters`);
  if (!isStr(d.personality, L.personality)) add("personality", `Personality must be at most ${L.personality} characters`);
  if (!isStr(d.instructions, L.instructions)) add("instructions", `Instructions must be at most ${L.instructions} characters`);

  if (!Array.isArray(d.knowledge) || d.knowledge.length > L.knowledgeEntries) add("knowledge", `Knowledge must be a list of at most ${L.knowledgeEntries} entries`);
  else
    d.knowledge.forEach((k, i) => {
      if (!isObj(k)) return add(`knowledge[${i}]`, "Must be an object with title and content");
      if (!isStr(k.title, L.knowledgeTitle, 1)) add(`knowledge[${i}].title`, `Title must be 1–${L.knowledgeTitle} characters`);
      if (!isStr(k.content, L.knowledgeContent, 1)) add(`knowledge[${i}].content`, `Content must be 1–${L.knowledgeContent} characters`);
      unknownKeys(k, ["title", "content"], `knowledge[${i}]`, add);
    });

  const m = d.model;
  if (!isObj(m)) add("model", "Missing model requirements");
  else {
    if (!isStr(m.preferred, L.modelId, 1)) add("model.preferred", "Preferred model is required");
    if (typeof m.temperature !== "number" || !(m.temperature >= 0 && m.temperature <= 1)) add("model.temperature", "Temperature must be between 0 and 1");
    if (!Number.isInteger(m.maxOutputTokens) || m.maxOutputTokens < 64 || m.maxOutputTokens > 8192) add("model.maxOutputTokens", "Must be an integer from 64 to 8192");
    if (!Number.isInteger(m.minContextTokens) || m.minContextTokens < 1024 || m.minContextTokens > 2_000_000) add("model.minContextTokens", "Must be an integer of at least 1024");
    unknownKeys(m, ["preferred", "temperature", "maxOutputTokens", "minContextTokens"], "model", add);
  }

  if (d.image !== undefined) {
    const im = d.image as unknown;
    if (!isObj(im)) add("image", "Must be an object");
    else {
      if (typeof im.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(im.sha256)) add("image.sha256", "Must be a SHA-256 hex digest");
      if (!["image/webp", "image/png", "image/jpeg"].includes(String(im.mime))) add("image.mime", "Must be image/webp, image/png or image/jpeg");
      if (im.uri !== undefined && (typeof im.uri !== "string" || im.uri.length > 512 || !IMAGE_URI.test(im.uri)))
        add("image.uri", "Must be an https://, ipfs:// or ar:// address (http only for localhost)");
      if (im.data !== undefined && (typeof im.data !== "string" || im.data.length > IMAGE_DATA_MAX_CHARS || !isStrictBase64(im.data)))
        add("image.data", "Must be standard base64 image bytes");
      unknownKeys(im, ["sha256", "mime", "uri", "data"], "image", add);
    }
  }

  if (typeof d.createdAt !== "string" || !ISO_UTC.test(d.createdAt) || Number.isNaN(Date.parse(d.createdAt)))
    add("createdAt", "Must be an ISO 8601 UTC date, like 2026-12-16T00:00:00.000Z");

  const t = d.token;
  if (!isObj(t)) add("token", "Missing token");
  else {
    if (t.chain !== "solana") add("token.chain", 'Must be "solana"');
    if (t.network !== "mainnet" && t.network !== "devnet") add("token.network", "Must be mainnet or devnet");
    if (t.mode !== "new" && t.mode !== "existing") add("token.mode", 'Must be "new" or "existing"');
    if (t.mint !== null && !isSolanaAddress(t.mint)) add("token.mint", "Must be a Solana address or null");
    if (t.mode === "existing" && t.mint === null) add("token.mint", "An existing token needs its mint address");
    if (t.symbol !== null && (typeof t.symbol !== "string" || !isStr(t.symbol, L.symbol, 1) || !SYMBOL.test(t.symbol)))
      add("token.symbol", `Symbol must be null or 1–${L.symbol} letters, numbers or $ . _ -`);
    if (t.mode === "new" && t.symbol === null) add("token.symbol", "A new token needs a symbol");
    unknownKeys(t, ["chain", "network", "mode", "mint", "symbol"], "token", add);
  }

  const l = d.lineage;
  if (!isObj(l)) add("lineage", "Missing lineage");
  else {
    if (!Number.isInteger(l.version) || (l.version as number) < 1) add("lineage.version", "Must be an integer ≥ 1");
    if (l.parent !== null && !isStr(l.parent, L.parent, 1)) add("lineage.parent", "Must be null or a string");
    if (l.version === 1 && l.parent !== null) add("lineage.parent", "The original identity (version 1) has no parent");
    unknownKeys(l, ["version", "parent"], "lineage", add);
  }

  const allowedTop = new Set<string>(DNA_TOP_LEVEL);
  for (const k of Object.keys(d)) if (!allowedTop.has(k)) add(k, "Unknown field");
  return issues;
}

/* ----------------------------------------------------------------- legacy 1.0 */

/** Structural check of a frontend-prototype 1.0 file (the frontend's own validateDNA rules). */
export function validateLegacyDna(input: unknown): DnaIssue[] {
  if (!isObj(input)) return [{ path: "", message: "DNA must be a JSON object" }];
  const d = input;
  const issues: DnaIssue[] = [];
  if (d.schemaVersion !== LEGACY_SCHEMA_VERSION) issues.push({ path: "schemaVersion", message: `Expected "${LEGACY_SCHEMA_VERSION}"` });
  if (typeof d.name !== "string" || !d.name.trim() || d.name.length > 60) issues.push({ path: "name", message: "Name must be 1–60 characters" });
  if (typeof d.purpose !== "string" || d.purpose.length > 100) issues.push({ path: "purpose", message: "Purpose must be at most 100 characters" });
  if (typeof d.identityId !== "string") issues.push({ path: "identityId", message: "Missing identityId" });
  for (const k of ["description", "personality", "instructions", "knowledge", "model"])
    if (typeof d[k] !== "string") issues.push({ path: k, message: "Must be a string" });
  return issues;
}

/**
 * Converts a legacy 1.0 identity into a v2 draft. The result is a NEW identity (new identityId,
 * new createdAt, new fingerprint); it must be reviewed and sealed like any other DNA.
 */
export function upgradeLegacyDna(
  legacy: LegacyDnaV1,
  opts: { identityId: string; createdAt: string; network: "mainnet" | "devnet"; preferredModel: string },
): AgentDNA {
  const mode = legacy.token?.mode === "existing" ? "existing" : "new";
  const knowledge = legacy.knowledge?.trim() ? [{ title: "Knowledge", content: legacy.knowledge.trim().slice(0, DNA_LIMITS.knowledgeContent) }] : [];
  return {
    schemaVersion: DNA_SCHEMA_VERSION,
    identityId: opts.identityId,
    name: legacy.name.trim(),
    description: legacy.description ?? "",
    purpose: legacy.purpose.trim(),
    personality: legacy.personality ?? "",
    instructions: legacy.instructions ?? "",
    knowledge,
    model: { preferred: opts.preferredModel, temperature: 0.6, maxOutputTokens: 700, minContextTokens: 8192 },
    createdAt: opts.createdAt,
    token: {
      chain: "solana",
      network: opts.network,
      mode,
      mint: legacy.token?.mint && isSolanaAddress(legacy.token.mint) ? legacy.token.mint : null,
      symbol: legacy.token?.symbol && SYMBOL.test(legacy.token.symbol) && legacy.token.symbol.length <= DNA_LIMITS.symbol ? legacy.token.symbol : null,
    },
    lineage: { version: 1, parent: null },
  };
}

/* ----------------------------------------------------------------- secret scanning */

export type SecretFinding = { path: string; kind: string; excerpt: string; severity: "block" | "warn" };

/** Heuristic matches that may be innocent. Proven key material (a consistent Ed25519 keypair, a checksum-valid BIP-39 phrase) always blocks. */
const WARN_KINDS = new Set(["Possible Solana secret key (base58)", "Possible seed phrase", "Password assignment", "Hex private key"]);

const SECRET_PATTERNS: Array<{ kind: string; re: RegExp }> = [
  { kind: "Private key block", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { kind: "Anthropic API key", re: /sk-ant-[A-Za-z0-9_-]{20,}/ },
  { kind: "OpenAI-style API key", re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/ },
  { kind: "AWS access key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { kind: "GitHub token", re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/ },
  { kind: "Slack token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { kind: "Google API key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { kind: "Vercel AI Gateway key", re: /\bvck_[A-Za-z0-9]{20,}/ },
  { kind: "Supabase secret key", re: /\bsb_secret_[A-Za-z0-9_-]{10,}/ },
  { kind: "JSON web token", re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  { kind: "Solana secret key (byte array)", re: /\[\s*(?:\d{1,3}\s*,\s*){63}\d{1,3}\s*\]/ },
  { kind: "Possible Solana secret key (base58)", re: /\b[1-9A-HJ-NP-Za-km-z]{86,88}\b/ },
  { kind: "Bitcoin WIF private key", re: /\b[5KL][1-9A-HJ-NP-Za-km-z]{50,51}\b/ },
  { kind: "Extended private key", re: /\b[xtyz]prv[1-9A-HJ-NP-Za-km-z]{100,}\b/ },
  { kind: "Hex private key", re: /(?:private|secret|priv)[^\n]{0,24}\b[0-9a-fA-F]{64}\b/i },
  { kind: "Password assignment", re: /\b(?:password|passwd|api[_-]?key|secret)\s*[:=]\s*\S{6,}/i },
  { kind: "Possible seed phrase", re: /(?:^|[^a-z])(?:[a-z]{3,8}\s){11}[a-z]{3,8}(?:\s(?:[a-z]{3,8}\s){11}[a-z]{3,8})?(?![a-z])/ },
];

const excerptOf = (s: string) => (s.length > 14 ? `${s.slice(0, 6)}…${s.slice(-4)}` : "…");
const B58_RUN = /[1-9A-HJ-NP-Za-km-z]{86,90}/g;

/**
 * Looks for credentials anywhere in a DNA. A finding means the DNA must not be inscribed as-is.
 * Real Solana keypairs (base58 or byte array whose halves are a consistent Ed25519 pair) and
 * checksum-valid BIP-39 mnemonics are always "block".
 */
export function scanSecrets(input: unknown): SecretFinding[] {
  const found: SecretFinding[] = [];
  const walk = (v: unknown, path: string) => {
    if (typeof v === "string") {
      // The embedded image is validated as strict base64 bytes; scanning it as text false-positives.
      if (path === "image.data") return;
      for (const { kind, re } of SECRET_PATTERNS) {
        const m = v.match(re);
        if (m) {
          // seed-phrase heuristic: only flag when the run is all lowercase words with single spaces
          if (kind === "Possible seed phrase" && !/^(?:[a-z]{3,8} ){11}[a-z]{3,8}/.test(m[0].trim())) continue;
          const s = m[0].trim();
          found.push({ path, kind, excerpt: excerptOf(s), severity: WARN_KINDS.has(kind) ? "warn" : "block" });
        }
      }
      for (const m of v.match(B58_RUN) ?? []) {
        if (isSolanaKeypairBase58(m)) {
          found.push({ path, kind: "Solana secret key (base58 keypair)", excerpt: excerptOf(m), severity: "block" });
          break;
        }
      }
      if (v.length >= 40) {
        const mn = findBip39Mnemonic(v);
        if (mn) found.push({ path, kind: "Seed phrase (valid BIP-39 checksum)", excerpt: excerptOf(mn), severity: "block" });
      }
    } else if (Array.isArray(v)) {
      if (v.length === 64 && v.every((x) => typeof x === "number") && isSolanaKeypairBytes(v as number[]))
        found.push({ path, kind: "Solana secret key (byte array)", excerpt: "[…]", severity: "block" });
      v.forEach((x, i) => walk(x, `${path}[${i}]`));
    } else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k);
  };
  walk(input, "");
  return found;
}

/* ----------------------------------------------------------------- verification */

export type Verification = {
  ok: boolean;
  fingerprint: string;
  /** Retrieved bytes are exactly the canonical form of their own JSON. Always false for legacy files. */
  canonical: boolean;
  /** A schemaVersion 1.0 file: hashed as exact bytes, "legacy, not canonical", never Bitcoin-verified by this check. */
  legacy: boolean;
  schemaVersion: string | null;
  matchesExpected: boolean | null; // null when no expected fingerprint was given
  issues: DnaIssue[];
  secrets: SecretFinding[];
  dna: AgentDNA | null;
  legacyDna: LegacyDnaV1 | null;
  bytes: number;
};

/**
 * Verifies DNA bytes: parse, validate, canonical-form check, fingerprint, secret scan and optional
 * expected-fingerprint match. Legacy 1.0 files are rejected unless `allowLegacy` is set; then they
 * are checked structurally, hashed as given, and returned in `legacyDna` (never in `dna`).
 */
export async function verifyDnaBytes(bytes: Uint8Array, expectedFingerprint?: string | null, opts: { allowLegacy?: boolean } = {}): Promise<Verification> {
  const fingerprint = await sha256Hex(bytes);
  let parsed: unknown = null;
  let text = "";
  const issues: DnaIssue[] = [];
  if (bytes.length > DNA_MAX_BYTES) issues.push({ path: "", message: `DNA is ${bytes.length} bytes; the limit is ${DNA_MAX_BYTES}` });
  try {
    text = utf8.decode(bytes);
    parsed = JSON.parse(text);
  } catch {
    issues.push({ path: "", message: "Content is not valid UTF-8 JSON" });
  }
  const schemaVersion = isObj(parsed) && typeof parsed.schemaVersion === "string" ? parsed.schemaVersion : null;
  const legacy = schemaVersion === LEGACY_SCHEMA_VERSION;
  const matchesExpected = expectedFingerprint ? expectedFingerprint.toLowerCase() === fingerprint : null;
  const secrets = parsed !== null ? scanSecrets(parsed) : [];

  if (legacy) {
    if (!opts.allowLegacy) issues.push({ path: "schemaVersion", message: 'Legacy 1.0 DNA is not canonical. Import it as a legacy file or upgrade it to "2.0".' });
    else issues.push(...validateLegacyDna(parsed));
    return {
      ok: issues.length === 0 && matchesExpected !== false,
      fingerprint,
      canonical: false,
      legacy: true,
      schemaVersion,
      matchesExpected,
      issues,
      secrets,
      dna: null,
      legacyDna: issues.length === 0 ? (parsed as LegacyDnaV1) : null,
      bytes: bytes.length,
    };
  }

  if (parsed !== null) issues.push(...validateDna(parsed));
  let canonical = false;
  try {
    canonical = parsed !== null && canonicalize(parsed) === text;
  } catch {
    canonical = false;
  }
  if (parsed !== null && !canonical) issues.push({ path: "", message: "Bytes are not in canonical form, so the fingerprint is not the ContinuSI fingerprint of this DNA" });
  return {
    ok: issues.length === 0 && matchesExpected !== false,
    fingerprint,
    canonical,
    legacy: false,
    schemaVersion,
    matchesExpected,
    issues,
    secrets,
    dna: issues.length === 0 ? (parsed as AgentDNA) : null,
    legacyDna: null,
    bytes: bytes.length,
  };
}

/**
 * Imports a DNA file chosen by a person (not retrieved from Bitcoin). v2 files must be canonical;
 * legacy 1.0 files are accepted and flagged. This is a local fingerprint, never provenance.
 */
export async function importDnaFile(bytes: Uint8Array, expectedFingerprint?: string | null): Promise<Verification & { provenance: "local-file" }> {
  return { ...(await verifyDnaBytes(bytes, expectedFingerprint, { allowLegacy: true })), provenance: "local-file" };
}
