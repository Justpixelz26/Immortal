/**
 * Real token information for an existing Solana token.
 * Order: DexScreener tokens/v1 → Jupiter tokens v2 + price v3 → RPC (mint account,
 * Token-2022 metadata extension or Metaplex metadata PDA, Pump.fun bonding curve).
 * Every field is either read from one of those sources or left null. Nothing is estimated.
 */
import type { SolNetwork } from "./types.js";
import { rpcClient, type FetchLike, type RpcClient, u64At, pubkeyAt } from "./create/solana-rpc.js";
import { TOKEN_PROGRAM, TOKEN_2022_PROGRAM, PUMP_PROGRAM, bondingCurveAddress, metaplexMetadataAddress, decodeBondingCurve, curvePrice } from "./create/pump-layout.js";

export type TokenSource = "dexscreener" | "jupiter" | "rpc" | "pump-curve";

export interface TokenInfo {
  mint: string;
  network: SolNetwork;
  name: string | null;
  symbol: string | null;
  image: string | null;
  decimals: number | null;
  supply: string | null; // raw integer supply as a string
  tokenProgram: "spl-token" | "token-2022" | null;
  priceUsd: number | null;
  marketCapUsd: number | null;
  liquidityUsd: number | null;
  priceSol: number | null; // from the Pump.fun bonding curve when no USD market exists
  marketCapSol: number | null;
  pump: { onCurve: boolean; complete: boolean; creator: string } | null;
  dex: { id: string; pairAddress: string; url: string | null } | null;
  source: TokenSource; // where name/symbol came from
  sources: TokenSource[]; // every source that contributed
  fetchedAt: string;
}

export class TokenNotFound extends Error {}

/* ---------------------------------------------------------------- parsers (pure) */

type DexPair = {
  chainId?: string;
  dexId?: string;
  url?: string;
  pairAddress?: string;
  baseToken?: { address?: string; name?: string; symbol?: string };
  quoteToken?: { address?: string };
  priceUsd?: string;
  marketCap?: number;
  fdv?: number;
  liquidity?: { usd?: number };
  info?: { imageUrl?: string };
};

const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : null;
};

/** DexScreener returns an array of pairs; use the most liquid pair where our mint is the base token. */
export function parseDexScreener(json: unknown, mint: string): Partial<TokenInfo> | null {
  const pairs = (Array.isArray(json) ? json : (json as { pairs?: unknown })?.pairs) as DexPair[] | undefined;
  if (!Array.isArray(pairs)) return null;
  const mine = pairs.filter((p) => p?.chainId === "solana" && p.baseToken?.address === mint);
  if (!mine.length) return null;
  const best = [...mine].sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0];
  return {
    name: best.baseToken?.name?.trim() || null,
    symbol: best.baseToken?.symbol?.trim() || null,
    image: mine.find((p) => p.info?.imageUrl)?.info?.imageUrl ?? null,
    priceUsd: num(best.priceUsd),
    marketCapUsd: num(best.marketCap) ?? num(best.fdv),
    liquidityUsd: num(best.liquidity?.usd),
    dex: best.pairAddress ? { id: best.dexId ?? "unknown", pairAddress: best.pairAddress, url: best.url ?? null } : null,
  };
}

type JupToken = { id?: string; name?: string; symbol?: string; icon?: string; decimals?: number; usdPrice?: number; mcap?: number; liquidity?: number };

export function parseJupiterSearch(json: unknown, mint: string): Partial<TokenInfo> | null {
  if (!Array.isArray(json)) return null;
  const t = (json as JupToken[]).find((x) => x?.id === mint);
  if (!t) return null;
  return {
    name: t.name?.trim() || null,
    symbol: t.symbol?.trim() || null,
    image: t.icon || null,
    decimals: typeof t.decimals === "number" ? t.decimals : null,
    priceUsd: num(t.usdPrice),
    marketCapUsd: num(t.mcap),
    liquidityUsd: num(t.liquidity),
  };
}

export function parseJupiterPrice(json: unknown, mint: string): number | null {
  const row = (json as Record<string, { usdPrice?: number } | undefined> | null)?.[mint];
  return row ? num(row.usdPrice) : null;
}

/** SPL / Token-2022 mint base layout: supply u64 @36, decimals u8 @44, initialized @45. */
export function parseMintAccount(data: Uint8Array): { supply: string; decimals: number } | null {
  if (data.length < 82 || data[45] !== 1) return null;
  return { supply: u64At(data, 36).toString(), decimals: data[44] };
}

const TOKEN_METADATA_EXTENSION = 19;
const readBorshString = (data: Uint8Array, o: number): [string, number] => {
  const len = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(o, true);
  if (o + 4 + len > data.length || len > 4096) throw new Error("bad string");
  return [new TextDecoder().decode(data.subarray(o + 4, o + 4 + len)), o + 4 + len];
};
const clean = (s: string) => s.replace(/\0/g, "").trim();
const readStrings = (data: Uint8Array, o: number, n: number): string[] => {
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const [s, next] = readBorshString(data, o);
    out.push(s);
    o = next;
  }
  return out;
};

/** Token-2022 TLV extensions start after the 165-byte base + 1 account-type byte. TokenMetadata is type 19. */
export function parseToken2022Metadata(data: Uint8Array): { name: string; symbol: string; uri: string; updateAuthority: string } | null {
  if (data.length <= 166 || data[165] !== 1) return null;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let o = 166;
  while (o + 4 <= data.length) {
    const type = dv.getUint16(o, true);
    const len = dv.getUint16(o + 2, true);
    const start = o + 4;
    if (type === 0 && len === 0) break; // uninitialised padding
    if (type === TOKEN_METADATA_EXTENSION) {
      try {
        const updateAuthority = pubkeyAt(data, start);
        const [name, symbol, uri] = readStrings(data, start + 64, 3);
        return { name: clean(name), symbol: clean(symbol), uri: clean(uri), updateAuthority };
      } catch {
        return null;
      }
    }
    o = start + len;
  }
  return null;
}

/** Metaplex Metadata: key u8 | update_authority | mint | name | symbol | uri (borsh strings, null padded). */
export function parseMetaplexMetadata(data: Uint8Array): { name: string; symbol: string; uri: string; updateAuthority: string } | null {
  if (data.length < 65 + 12 || data[0] !== 4) return null;
  try {
    const [name, symbol, uri] = readStrings(data, 65, 3);
    return { name: clean(name), symbol: clean(symbol), uri: clean(uri), updateAuthority: pubkeyAt(data, 1) };
  } catch {
    return null;
  }
}

/** Only fetch public https URLs (or ipfs://) from token metadata, never internal hosts. */
export function safeMetadataUrl(uri: string): string | null {
  let u = uri.trim();
  if (u.startsWith("ipfs://")) u = `https://ipfs.io/ipfs/${u.slice(7).replace(/^ipfs\//, "")}`;
  if (u.startsWith("ar://")) u = `https://arweave.net/${u.slice(5)}`;
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  const h = url.hostname;
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || /^[\d.]+$/.test(h) || h.includes(":") || !h.includes(".")) return null;
  if (url.username || url.password) return null;
  if (url.port && url.port !== "443") return null;
  return url.toString();
}

/* ---------------------------------------------------------------- SSRF guard */

function v4Private(ip: string): boolean {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p;
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && p[2] === 0) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

/** True for loopback, private, link-local, CGNAT, multicast, unspecified and other non-public addresses. */
export function isPrivateAddress(ip: string): boolean {
  const a = ip.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (/^\d+\.\d+\.\d+\.\d+$/.test(a)) return v4Private(a);
  if (!a.includes(":")) return true;
  const mapped = a.match(/^(?:::ffff:|::|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return v4Private(mapped[1]);
  if (a === "::" || a === "::1") return true;
  const first = parseInt(a.split(":")[0] || "0", 16);
  if (Number.isNaN(first)) return true;
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00 || first === 0;
}

export type ResolveHost = (host: string) => Promise<string[]>;

const dnsResolve: ResolveHost = async (host) => {
  const { lookup } = await import("node:dns/promises");
  return (await lookup(host, { all: true, verbatim: true })).map((x) => x.address);
};

/** Resolves a metadata host and refuses it if any address is not public. */
export async function assertPublicHost(host: string, resolve: ResolveHost = dnsResolve): Promise<void> {
  let addrs: string[];
  try {
    addrs = await resolve(host);
  } catch {
    throw new Error(`could not resolve ${host}`);
  }
  if (!addrs.length) throw new Error(`could not resolve ${host}`);
  if (addrs.some(isPrivateAddress)) throw new Error(`${host} resolves to a non-public address; refused`);
}

/** Reads a response body with a hard byte cap, without buffering more than the cap. */
export async function readCapped(r: Response, maxBytes: number): Promise<string> {
  const declared = Number(r.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error("response too large");
  if (!r.body) return "";
  const reader = r.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error("response too large");
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    buf.set(c, o);
    o += c.byteLength;
  }
  return new TextDecoder().decode(buf);
}

/* ---------------------------------------------------------------- fetch chain */

export interface TokenInfoDeps {
  fetch?: FetchLike;
  rpc?: RpcClient;
  rpcEndpoint?: string;
  jupiterKey?: string;
  timeoutMs?: number;
  /** DNS resolver for metadata hosts (injectable for tests). */
  resolveHost?: ResolveHost;
}

export const METADATA_MAX_BYTES = 512_000;

async function getJson(f: FetchLike, url: string, timeoutMs: number, headers: Record<string, string> = {}): Promise<unknown> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    // Never follow redirects: a public host could bounce the request to an internal address.
    const r = await f(url, { headers: { accept: "application/json", ...headers }, signal: ctrl.signal, cache: "no-store", redirect: "error" });
    if (!r.ok) throw new Error(`${new URL(url).host} answered ${r.status}`);
    return JSON.parse(await readCapped(r, METADATA_MAX_BYTES));
  } finally {
    clearTimeout(t);
  }
}

const cache = new Map<string, { at: number; value: TokenInfo }>();
export const TOKEN_CACHE_MS = 60_000;
export function clearTokenCache() {
  cache.clear();
}

export async function getTokenInfo(mint: string, network: SolNetwork, deps: TokenInfoDeps = {}): Promise<TokenInfo> {
  const key = `${network}:${mint}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TOKEN_CACHE_MS) return hit.value;

  const f = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 6000;
  const rpc = deps.rpc ?? (deps.rpcEndpoint ? rpcClient(deps.rpcEndpoint, f) : null);
  const errors: string[] = [];
  const info: TokenInfo = {
    mint, network, name: null, symbol: null, image: null, decimals: null, supply: null, tokenProgram: null,
    priceUsd: null, marketCapUsd: null, liquidityUsd: null, priceSol: null, marketCapSol: null, pump: null, dex: null,
    source: "rpc", sources: [], fetchedAt: new Date().toISOString(),
  };
  let nameSource: TokenSource | null = null;
  const merge = (p: Partial<TokenInfo> | null, src: TokenSource) => {
    if (!p) return false;
    let used = false;
    if (p.name && !info.name) nameSource = src;
    for (const [k, v] of Object.entries(p) as [keyof TokenInfo, unknown][]) {
      if (v !== null && v !== undefined && (info[k] === null || info[k] === undefined)) {
        (info as unknown as Record<string, unknown>)[k] = v;
        used = true;
      }
    }
    if (used && !info.sources.includes(src)) info.sources.push(src);
    return used;
  };

  // Market indexers only cover mainnet.
  if (network === "mainnet") {
    try {
      const d = parseDexScreener(await getJson(f, `https://api.dexscreener.com/tokens/v1/solana/${mint}`, timeoutMs), mint);
      merge(d, "dexscreener");
    } catch (e) {
      errors.push(`DexScreener: ${(e as Error).message}`);
    }
    if (!info.name || info.priceUsd === null) {
      const h: Record<string, string> = deps.jupiterKey ? { "x-api-key": deps.jupiterKey } : {};
      try {
        const j = parseJupiterSearch(await getJson(f, `https://api.jup.ag/tokens/v2/search?query=${mint}`, timeoutMs, h), mint);
        merge(j, "jupiter");
      } catch (e) {
        errors.push(`Jupiter tokens: ${(e as Error).message}`);
      }
      if (info.priceUsd === null) {
        try {
          const p = parseJupiterPrice(await getJson(f, `https://api.jup.ag/price/v3?ids=${mint}`, timeoutMs, h), mint);
          if (p !== null) merge({ priceUsd: p }, "jupiter");
        } catch (e) {
          errors.push(`Jupiter price: ${(e as Error).message}`);
        }
      }
    }
  }

  // RPC: confirms the mint exists, and fills name/symbol/uri when indexers don't know the token.
  let mintExists: boolean | null = null;
  if (rpc) {
    try {
      const acct = await rpc.getAccount(mint);
      mintExists = !!acct && (acct.owner === TOKEN_PROGRAM || acct.owner === TOKEN_2022_PROGRAM);
      if (acct && mintExists) {
        const base = parseMintAccount(acct.data);
        if (base) merge({ decimals: base.decimals, supply: base.supply }, "rpc");
        info.tokenProgram = acct.owner === TOKEN_2022_PROGRAM ? "token-2022" : "spl-token";
        let meta = acct.owner === TOKEN_2022_PROGRAM ? parseToken2022Metadata(acct.data) : null;
        if (!meta && (!info.name || !info.image)) {
          const m = await rpc.getAccount(metaplexMetadataAddress(mint)).catch(() => null);
          if (m) meta = parseMetaplexMetadata(m.data);
        }
        if (meta) {
          merge({ name: meta.name || null, symbol: meta.symbol || null }, "rpc");
          if (!info.image && meta.uri) {
            const url = safeMetadataUrl(meta.uri);
            if (url) {
              try {
                // Attacker-controlled URI: the host must resolve only to public addresses.
                await assertPublicHost(new URL(url).hostname, deps.resolveHost);
                const j = (await getJson(f, url, timeoutMs)) as { image?: unknown };
                const img = typeof j?.image === "string" ? safeMetadataUrl(j.image) : null;
                if (img) merge({ image: img }, "rpc");
              } catch (e) {
                errors.push(`Metadata JSON: ${(e as Error).message}`);
              }
            }
          }
        }
        // Pump.fun bonding curve: creator + SOL price for coins indexers haven't seen (and every devnet coin).
        const curveAcct = await rpc.getAccount(bondingCurveAddress(mint)).catch(() => null);
        if (curveAcct && curveAcct.owner === PUMP_PROGRAM) {
          const c = decodeBondingCurve(curveAcct.data);
          if (c) {
            info.pump = { onCurve: !c.complete, complete: c.complete, creator: c.creator };
            const p = curvePrice(c);
            if (p && !c.complete) merge({ priceSol: p.priceSol, marketCapSol: p.marketCapSol }, "pump-curve");
          }
        }
      }
    } catch (e) {
      errors.push((e as Error).message);
    }
  }

  if (mintExists === false) throw new TokenNotFound(`No Solana token mint exists at this address on ${network}.`);
  if (!info.sources.length) {
    throw new Error(errors.length ? `Could not read this token right now. ${errors.join(" · ")}` : "Could not read this token right now.");
  }
  info.source = nameSource ?? info.sources[0];
  cache.set(key, { at: Date.now(), value: info });
  if (cache.size > 500) cache.delete(cache.keys().next().value as string);
  return info;
}
