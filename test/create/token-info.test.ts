import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  parseDexScreener, parseJupiterSearch, parseJupiterPrice, parseMintAccount, parseToken2022Metadata, parseMetaplexMetadata,
  safeMetadataUrl, getTokenInfo, clearTokenCache, TokenNotFound, isPrivateAddress, assertPublicHost, readCapped,
} from "../../lib/token-info.js";
import { bondingCurveAddress, metaplexMetadataAddress, TOKEN_2022_PROGRAM, TOKEN_PROGRAM, PUMP_PROGRAM } from "../../lib/create/pump-layout.js";
import { key, token2022Mint, mintBase, bondingCurveData, mockRpc, jsonResponse, concat, borshStr, pk } from "./helpers.js";

const MINT = key(1);
const AUTH = key(2);
const CREATOR = key(3);

const dexPairs = [
  { chainId: "solana", dexId: "pumpfun", pairAddress: key(10), url: "https://dexscreener.com/solana/a", baseToken: { address: MINT, name: "Archive ", symbol: "ARC" }, priceUsd: "0.00012", marketCap: 120000, liquidity: { usd: 900 } },
  { chainId: "solana", dexId: "pumpswap", pairAddress: key(11), url: "https://dexscreener.com/solana/b", baseToken: { address: MINT, name: "Archive", symbol: "ARC" }, priceUsd: "0.00015", marketCap: 150000, liquidity: { usd: 25000 }, info: { imageUrl: "https://cdn.dexscreener.com/x.png" } },
  { chainId: "solana", dexId: "raydium", pairAddress: key(12), baseToken: { address: key(9), name: "Other", symbol: "OTH" }, priceUsd: "9", liquidity: { usd: 1e9 } },
];

describe("parsers", () => {
  it("DexScreener: most liquid pair where the mint is the base token", () => {
    const r = parseDexScreener(dexPairs, MINT)!;
    expect(r.priceUsd).toBe(0.00015);
    expect(r.marketCapUsd).toBe(150000);
    expect(r.liquidityUsd).toBe(25000);
    expect(r.dex).toEqual({ id: "pumpswap", pairAddress: key(11), url: "https://dexscreener.com/solana/b" });
    expect(r.image).toBe("https://cdn.dexscreener.com/x.png");
    expect(r.name).toBe("Archive");
  });
  it("DexScreener: unknown token returns null", () => {
    expect(parseDexScreener([], MINT)).toBeNull();
    expect(parseDexScreener({ pairs: null }, MINT)).toBeNull();
    expect(parseDexScreener(dexPairs.slice(2), MINT)).toBeNull();
  });
  it("Jupiter search + price", () => {
    const j = parseJupiterSearch([{ id: MINT, name: "Archive", symbol: "ARC", icon: "https://i/x.png", decimals: 6, usdPrice: 0.2, mcap: 2e5, liquidity: 1e4 }], MINT)!;
    expect(j).toMatchObject({ name: "Archive", symbol: "ARC", image: "https://i/x.png", decimals: 6, priceUsd: 0.2, marketCapUsd: 2e5, liquidityUsd: 1e4 });
    expect(parseJupiterSearch([{ id: key(5) }], MINT)).toBeNull();
    expect(parseJupiterPrice({ [MINT]: { usdPrice: 1.5 } }, MINT)).toBe(1.5);
    expect(parseJupiterPrice({}, MINT)).toBeNull();
  });
  it("mint account + Token-2022 metadata extension", () => {
    const data = token2022Mint({ supply: 1_000_000_000_000_000n, decimals: 6, name: "Archive", symbol: "ARC", uri: "https://example.org/m.json", mint: MINT, authority: AUTH });
    expect(parseMintAccount(data)).toEqual({ supply: "1000000000000000", decimals: 6 });
    expect(parseToken2022Metadata(data)).toEqual({ name: "Archive", symbol: "ARC", uri: "https://example.org/m.json", updateAuthority: AUTH });
    expect(parseToken2022Metadata(mintBase(1n, 6))).toBeNull();
  });
  it("Metaplex metadata (null-padded strings)", () => {
    const pad = (s: string, n: number) => s + "\0".repeat(n - s.length);
    const data = concat(Uint8Array.from([4]), pk(AUTH), pk(MINT), borshStr(pad("Legacy", 32)), borshStr(pad("LEG", 10)), borshStr(pad("https://arweave.net/abc", 200)));
    expect(parseMetaplexMetadata(data)).toEqual({ name: "Legacy", symbol: "LEG", uri: "https://arweave.net/abc", updateAuthority: AUTH });
  });
  it("only fetches public https metadata", () => {
    expect(safeMetadataUrl("ipfs://bafy123")).toBe("https://ipfs.io/ipfs/bafy123");
    expect(safeMetadataUrl("http://example.org/x")).toBeNull();
    expect(safeMetadataUrl("https://169.254.169.254/latest")).toBeNull();
    expect(safeMetadataUrl("https://localhost/x")).toBeNull();
    expect(safeMetadataUrl("https://[::1]/x")).toBeNull();
    expect(safeMetadataUrl("javascript:alert(1)")).toBeNull();
  });
});

describe("SSRF guard (M3)", () => {
  it("classifies private, loopback, link-local, CGNAT and mapped addresses", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "::", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "224.0.0.1"])
      expect(isPrivateAddress(ip), ip).toBe(true);
    for (const ip of ["93.184.216.34", "1.1.1.1", "2606:4700:4700::1111"]) expect(isPrivateAddress(ip), ip).toBe(false);
  });
  it("refuses hosts that resolve to an internal address", async () => {
    await expect(assertPublicHost("evil.example", async () => ["93.184.216.34", "10.0.0.5"])).rejects.toThrow(/non-public/);
    await expect(assertPublicHost("ok.example", async () => ["93.184.216.34"])).resolves.toBeUndefined();
  });
  it("never fetches metadata on a private host and never follows redirects", async () => {
    clearTokenCache();
    const t22 = { owner: TOKEN_2022_PROGRAM, lamports: 1, executable: false, data: token2022Mint({ supply: 1n, decimals: 6, name: "A", symbol: "A", uri: "https://rebind.example/a.json", mint: MINT, authority: AUTH }) };
    const f = vi.fn(async (_u: string, _i?: RequestInit) => jsonResponse({ image: "https://x.example/i.png" }));
    const r = await getTokenInfo(MINT, "devnet", { fetch: f as unknown as typeof fetch, rpc: mockRpc({ accounts: { [MINT]: t22 } }), resolveHost: async () => ["169.254.169.254"] });
    expect(r.image).toBeNull();
    expect(f.mock.calls.some(([u]) => String(u).includes("rebind.example"))).toBe(false);
    clearTokenCache();
    await getTokenInfo(MINT, "devnet", { fetch: f as unknown as typeof fetch, rpc: mockRpc({ accounts: { [MINT]: t22 } }), resolveHost: async () => ["93.184.216.34"] });
    const call = f.mock.calls.find(([u]) => String(u).includes("rebind.example"));
    expect(call?.[1]?.redirect).toBe("error");
  });
  it("stops reading a body past the cap", async () => {
    const big = new Response(new ReadableStream({ start(c) { for (let i = 0; i < 10; i++) c.enqueue(new Uint8Array(100_000)); c.close(); } }));
    await expect(readCapped(big, 512_000)).rejects.toThrow(/too large/);
  });
});

describe("getTokenInfo chain", () => {
  beforeEach(() => clearTokenCache());
  const t22 = () => ({ owner: TOKEN_2022_PROGRAM, lamports: 1, executable: false, data: token2022Mint({ supply: 10n ** 15n, decimals: 6, name: "Archive", symbol: "ARC", uri: "https://meta.example.org/a.json", mint: MINT, authority: AUTH }) });

  it("mainnet: DexScreener first, RPC confirms the mint", async () => {
    const f = vi.fn(async (url: string) => (url.includes("dexscreener") ? jsonResponse(dexPairs) : jsonResponse({}, 500)));
    const rpc = mockRpc({ accounts: { [MINT]: t22() } });
    const r = await getTokenInfo(MINT, "mainnet", { fetch: f as unknown as typeof fetch, rpc });
    expect(r.source).toBe("dexscreener");
    expect(r.priceUsd).toBe(0.00015);
    expect(r.decimals).toBe(6);
    expect(r.tokenProgram).toBe("token-2022");
    expect(r.sources).toEqual(["dexscreener", "rpc"]);
    expect(f.mock.calls.some(([u]) => String(u).includes("jup.ag"))).toBe(false);
  });

  it("mainnet: DexScreener down → Jupiter search + price", async () => {
    const f = vi.fn(async (url: string) => {
      if (url.includes("tokens/v2/search")) return jsonResponse([{ id: MINT, name: "Archive", symbol: "ARC", icon: "https://i/a.png", decimals: 6 }]);
      if (url.includes("price/v3")) return jsonResponse({ [MINT]: { usdPrice: 0.3 } });
      return jsonResponse({ error: "x" }, 503);
    });
    const r = await getTokenInfo(MINT, "mainnet", { fetch: f as unknown as typeof fetch, rpc: mockRpc({ accounts: { [MINT]: t22() } }) });
    expect(r.source).toBe("jupiter");
    expect(r.priceUsd).toBe(0.3);
    expect(r.image).toBe("https://i/a.png");
  });

  it("indexers unknown → RPC Token-2022 metadata, uri JSON image, Pump curve price", async () => {
    const f = vi.fn(async (url: string) => {
      if (url === "https://meta.example.org/a.json") return jsonResponse({ image: "https://meta.example.org/a.png" });
      if (url.includes("dexscreener")) return jsonResponse([]);
      if (url.includes("search")) return jsonResponse([]);
      return jsonResponse({});
    });
    const curve = { owner: PUMP_PROGRAM, lamports: 1, executable: false, data: bondingCurveData({ creator: CREATOR, vToken: 1_000_000_000_000_000n, vQuote: 30_000_000_000n, supply: 1_000_000_000_000_000n }) };
    const r = await getTokenInfo(MINT, "mainnet", { fetch: f as unknown as typeof fetch, rpc: mockRpc({ accounts: { [MINT]: t22(), [bondingCurveAddress(MINT)]: curve } }), resolveHost: async () => ["93.184.216.34"] });
    expect(r.source).toBe("rpc");
    expect(r.name).toBe("Archive");
    expect(r.image).toBe("https://meta.example.org/a.png");
    expect(r.priceUsd).toBeNull();
    expect(r.priceSol).toBeCloseTo(0.00000003, 12);
    expect(r.marketCapSol).toBeCloseTo(30, 6);
    expect(r.pump).toEqual({ onCurve: true, complete: false, creator: CREATOR });
  });

  it("devnet never calls market indexers", async () => {
    const f = vi.fn(async (_url: string) => jsonResponse({}));
    const r = await getTokenInfo(MINT, "devnet", { fetch: f as unknown as typeof fetch, rpc: mockRpc({ accounts: { [MINT]: t22() } }) });
    expect(r.network).toBe("devnet");
    expect(f.mock.calls.filter(([u]) => /dexscreener|jup\.ag/.test(String(u)))).toHaveLength(0);
  });

  it("legacy SPL token uses the Metaplex PDA", async () => {
    const md = concat(Uint8Array.from([4]), pk(AUTH), pk(MINT), borshStr("Legacy"), borshStr("LEG"), borshStr(""));
    const rpc = mockRpc({ accounts: { [MINT]: { owner: TOKEN_PROGRAM, lamports: 1, executable: false, data: mintBase(5n, 9) }, [metaplexMetadataAddress(MINT)]: { owner: "x", lamports: 1, executable: false, data: md } } });
    const r = await getTokenInfo(MINT, "devnet", { fetch: (async () => jsonResponse({})) as unknown as typeof fetch, rpc });
    expect(r).toMatchObject({ name: "Legacy", symbol: "LEG", decimals: 9, tokenProgram: "spl-token" });
  });

  it("a non-mint address is reported as not found", async () => {
    const rpc = mockRpc({ accounts: { [MINT]: { owner: "11111111111111111111111111111111", lamports: 1, executable: false, data: new Uint8Array() } } });
    await expect(getTokenInfo(MINT, "devnet", { rpc })).rejects.toBeInstanceOf(TokenNotFound);
  });

  it("everything unreachable → honest error, nothing invented", async () => {
    const f = vi.fn(async () => {
      throw new Error("ENOTFOUND");
    });
    await expect(getTokenInfo(MINT, "mainnet", { fetch: f as unknown as typeof fetch, rpc: mockRpc({ fail: true }) })).rejects.toThrow(/Could not read this token/);
  });

  it("caches for 60 seconds", async () => {
    const rpc = mockRpc({ accounts: { [MINT]: t22() } });
    await getTokenInfo(MINT, "devnet", { rpc });
    const n = rpc.calls.length;
    await getTokenInfo(MINT, "devnet", { rpc });
    expect(rpc.calls.length).toBe(n);
  });
});
