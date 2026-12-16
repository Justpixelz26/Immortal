import { describe, it, expect } from "vitest";
import { clusterNarratives, runOracleSnapshot, terms, tickerQuery, topTickers, type TokenObs, type Tweet } from "../../lib/agents/oracle.js";
import { memStore, key } from "./helpers.js";

const AT = "2026-12-16T12:00:00.000Z";
const tok = (i: number, name: string, symbol: string, vol = 0, description: string | null = null): TokenObs => ({
  mint: key(i),
  symbol,
  name,
  description,
  volumeH1Usd: vol,
  volumeH24Usd: null,
  priceChangeH1Pct: null,
  marketCapUsd: null,
  liquidityUsd: null,
  poolCreatedAt: null,
  evidence: [{ kind: "trending_pool", source: "GeckoTerminal", url: `https://www.geckoterminal.com/solana/pools/p${i}`, observedAt: AT }],
});
const tweet = (id: string, text: string, likes = 0): Tweet => ({ id, url: `https://x.com/u/status/${id}`, text, createdAt: "2026-12-16T11:50:00.000Z", author: "u", followers: 10, likes, retweets: 0, views: 0 });

describe("Oracle narrative clustering", () => {
  it("tokenizes without stopwords or noise", () => {
    expect([...terms("The OFFICIAL Penguin coin on Solana!! 2026 $PENG")]).toEqual(["penguin", "peng"]);
  });

  it("clusters tokens sharing keywords, merges overlapping terms, and attaches tweet evidence", () => {
    const tokens = [
      tok(1, "Baby Penguin", "BPENG", 900),
      tok(2, "Penguin King", "PKING", 500),
      tok(3, "Penguin Wizard", "PWIZ", 300, "a wizard penguin"),
      tok(4, "Grumpy Cat", "GCAT", 100),
      tok(5, "Space Cat", "SCAT", 50),
      tok(6, "Lonely Frog", "FROG", 10),
    ];
    const tweets = [tweet("1", "$BPENG penguins everywhere", 10), tweet("2", "this penguin meta is wild $PKING", 5), tweet("3", "unrelated chatter")];
    const n = clusterNarratives(tokens, tweets, AT);
    expect(n[0].label).toMatch(/^penguin/);
    expect(n[0].tokenCount).toBe(3);
    expect(n[0].tweetCount).toBe(2);
    expect(n[0].confidence).toBe("medium");
    expect(n[0].evidence.filter((e) => e.kind === "tweet").map((e) => e.url)).toEqual(["https://x.com/u/status/1", "https://x.com/u/status/2"]);
    for (const e of n[0].evidence) expect(e.observedAt).toBe(AT);
    const cat = n.find((x) => x.keywords.includes("cat"))!;
    expect(cat.tickers.map((t) => t.symbol).sort()).toEqual(["GCAT", "SCAT"]);
    expect(cat.confidence).toBe("low");
    expect(n.some((x) => x.keywords.includes("frog"))).toBe(false); // one token, no posts: not a narrative
    // Deterministic.
    expect(clusterNarratives(tokens, tweets, AT)).toEqual(n);
  });

  it("builds ticker queries for the most active non-stable tokens", () => {
    const tickers = topTickers([tok(1, "a", "SOL", 9e9), tok(2, "b", "AAA", 5), tok(3, "c", "BBB", 50), tok(4, "d", "bad ticker!", 99)], 5);
    expect(tickers).toEqual(["BBB", "AAA"]);
    expect(tickerQuery(tickers, 1765886400)).toBe("($BBB OR $AAA) -filter:retweets since_time:1765886400");
  });
});

/* ---------------------------------------------------------------- snapshot with mocked HTTP */

function geckoBody(prefix: string, names: [string, string][]) {
  return {
    data: names.map(([name, sym], i) => ({
      id: `solana_${prefix}${i}`,
      type: "pool",
      attributes: { address: `${prefix}pool${i}`, name: `${sym} / SOL`, volume_usd: { h1: String(1000 - i), h24: "5000" }, price_change_percentage: { h1: "3.2" }, transactions: { h1: { buys: 10, sells: 4 } }, reserve_in_usd: "20000", fdv_usd: "100000", pool_created_at: AT },
      relationships: { base_token: { data: { id: `solana_${key(i + (prefix === "t" ? 10 : 30))}` } } },
    })),
    included: names.map(([name, sym], i) => ({ id: `solana_${key(i + (prefix === "t" ? 10 : 30))}`, type: "token", attributes: { address: key(i + (prefix === "t" ? 10 : 30)), name, symbol: sym } })),
  };
}

function mockFetch(opts: { twitter?: boolean; failDex?: boolean }) {
  const urls: { url: string; headers: Record<string, string> }[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    urls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    if (url.includes("/trending_pools")) return Response.json(geckoBody("t", [["Moon Penguin", "MPENG"], ["Penguin Party", "PPARTY"], ["Solo Dog", "SDOG"]]));
    if (url.includes("/new_pools")) return Response.json(geckoBody("n", [["Penguin Baby", "BPENG"]]));
    if (url.includes("token-profiles")) return opts.failDex ? new Response("no", { status: 500 }) : Response.json([{ chainId: "solana", tokenAddress: key(50), url: "https://dexscreener.com/solana/x50", description: "the penguin of solana" }, { chainId: "base", tokenAddress: "0xabc" }]);
    if (url.includes("token-boosts")) return Response.json([]);
    if (url.includes("/tokens/v1/solana/")) return Response.json([{ chainId: "solana", url: "https://dexscreener.com/solana/pair50", baseToken: { address: key(50), name: "Ice Penguin", symbol: "ICEP" }, liquidity: { usd: 1000 }, volume: { h1: 10 } }]);
    if (url.startsWith("https://api.twitterapi.io/")) {
      if (!opts.twitter) return new Response("no", { status: 401 });
      return Response.json({ tweets: [{ id: "99", url: "https://x.com/a/status/99", text: "$MPENG and $PPARTY penguin season", createdAt: "Tue Dec 16 11:58:00 +0000 2026", likeCount: 3, author: { userName: "a", followers: 100 } }], has_next_page: false });
    }
    return new Response("blocked", { status: 599 });
  }) as typeof fetch;
  return { f, urls };
}

describe("oracle-snapshot", () => {
  it("without a social key: stores snapshot + narratives and records that social data is not configured", async () => {
    const store = memStore();
    const { f, urls } = mockFetch({});
    const r = await runOracleSnapshot({ fetch: f, store, twitterKey: "", socialQueries: 1, now: () => new Date(AT) });
    expect(urls.some((u) => u.url.includes("twitterapi"))).toBe(false);
    expect(r.social).toMatchObject({ configured: false, tweets: 0, note: expect.stringMatching(/not configured/) });
    expect(r.sources.every((s) => s.ok)).toBe(true);
    const snap = store.items.find((i) => i.kind === "oracle.snapshot")!;
    expect(snap.source).toMatch(/GeckoTerminal/);
    expect(snap.observedAt).toBe(AT);
    const nar = store.items.filter((i) => i.kind === "oracle.narrative");
    expect(nar[0].subject).toMatch(/penguin/);
    expect((nar[0].payload as { tokenCount: number }).tokenCount).toBe(4); // incl. the DexScreener profile resolved via pairs
  });

  it("with a key: queries TwitterAPI.io with the key header and cites tweets", async () => {
    const store = memStore();
    const { f, urls } = mockFetch({ twitter: true, failDex: true });
    const r = await runOracleSnapshot({ fetch: f, store, twitterKey: "tk", socialQueries: 1, now: () => new Date(AT) });
    const tw = urls.find((u) => u.url.includes("twitterapi"))!;
    expect(tw.headers["X-API-Key"]).toBe("tk");
    expect(decodeURIComponent(tw.url)).toMatch(/query=\(\$MPENG OR \$BPENG OR \$PPARTY OR \$SDOG\) -filter:retweets since_time:\d+&queryType=Latest/);
    expect(r.social).toMatchObject({ configured: true, queries: 1, tweets: 1 });
    expect(r.sources.find((s) => s.name.startsWith("DexScreener token-profiles"))).toMatchObject({ ok: false });
    const nar = store.items.find((i) => i.kind === "oracle.narrative")!;
    const ev = (nar.payload as { evidence: { kind: string; url: string; sourceTime: string }[] }).evidence.find((e) => e.kind === "tweet")!;
    expect(ev).toMatchObject({ url: "https://x.com/a/status/99", sourceTime: "2026-12-16T11:58:00.000Z" });
  });
});
