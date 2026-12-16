import "../server-only.js";
import { ORACLE_LIMITS } from "./config.js";
import { getJson, arr, num, obj, str, type FetchLike } from "./fetch.js";
import { clean, saveItems, type ResearchItem, type ResearchStore } from "./store.js";

/**
 * Oracle — Solana market and narrative intelligence from public sources:
 *  - GeckoTerminal trending + new Solana pools (free, ~30 calls/min)
 *  - DexScreener latest token profiles, top boosts, token pairs (free)
 *  - TwitterAPI.io advanced search (Latest) when TWITTERAPI_IO_KEY is set; otherwise the snapshot
 *    records that social data is not configured.
 * Narratives are deterministic clusters of shared keywords/tickers, each with an evidence list of
 * URLs and timestamps. Nothing is inferred beyond what the sources show.
 */

export const AGENT = "oracle";
const GT = "https://api.geckoterminal.com/api/v2";
const DS = "https://api.dexscreener.com";
const TW = "https://api.twitterapi.io/twitter/tweet/advanced_search";

export interface TokenObs {
  mint: string;
  symbol: string | null;
  name: string | null;
  description: string | null;
  volumeH1Usd: number | null;
  volumeH24Usd: number | null;
  priceChangeH1Pct: number | null;
  marketCapUsd: number | null;
  liquidityUsd: number | null;
  poolCreatedAt: string | null;
  evidence: Evidence[];
}

export interface Evidence {
  kind: "trending_pool" | "new_pool" | "token_profile" | "boost" | "pair" | "tweet";
  source: string;
  url: string;
  observedAt: string;
  /** The source's own timestamp (tweet createdAt, pool creation), when it has one. */
  sourceTime?: string | null;
  text?: string;
  metric?: Record<string, number | null>;
}

export interface Tweet {
  id: string;
  url: string;
  text: string;
  createdAt: string | null;
  author: string | null;
  followers: number | null;
  likes: number | null;
  retweets: number | null;
  views: number | null;
}

export interface SourceStatus {
  name: string;
  ok: boolean;
  count: number;
  error?: string;
  observedAt: string;
}

const STABLE = new Set(["SOL", "WSOL", "USDC", "USDT", "PYUSD", "USDS", "JUPSOL", "MSOL", "JITOSOL", "BSOL"]);

/* ------------------------------------------------------------------ sources */

export async function geckoPools(kind: "trending" | "new", f: FetchLike, observedAt: string): Promise<TokenObs[]> {
  const j = obj(await getJson("GeckoTerminal", `${GT}/networks/solana/${kind}_pools?include=base_token&page=1`, { fetch: f, headers: { accept: "application/json;version=20230302" } }));
  const tokens = new Map<string, Record<string, unknown>>();
  for (const inc of arr(j.included)) {
    const o = obj(inc);
    if (o.type === "token") tokens.set(String(o.id), obj(o.attributes));
  }
  const out: TokenObs[] = [];
  for (const p of arr(j.data).slice(0, ORACLE_LIMITS.maxPools)) {
    const o = obj(p);
    const a = obj(o.attributes);
    const baseId = str(obj(obj(obj(o.relationships).base_token).data).id);
    const t = baseId ? tokens.get(baseId) : undefined;
    const mint = str(t?.address) ?? (baseId?.startsWith("solana_") ? baseId.slice(7) : null);
    const pool = str(a.address);
    if (!mint || !pool) continue;
    const vol = obj(a.volume_usd);
    const pc = obj(a.price_change_percentage);
    const tx1 = obj(obj(a.transactions).h1);
    out.push({
      mint,
      symbol: clean(t?.symbol, 16) || null,
      name: clean(t?.name ?? a.name, 64) || null,
      description: null,
      volumeH1Usd: num(vol.h1),
      volumeH24Usd: num(vol.h24),
      priceChangeH1Pct: num(pc.h1),
      marketCapUsd: num(a.market_cap_usd) ?? num(a.fdv_usd),
      liquidityUsd: num(a.reserve_in_usd),
      poolCreatedAt: str(a.pool_created_at),
      evidence: [
        {
          kind: kind === "trending" ? "trending_pool" : "new_pool",
          source: "GeckoTerminal",
          url: `https://www.geckoterminal.com/solana/pools/${pool}`,
          observedAt,
          sourceTime: str(a.pool_created_at),
          metric: { volumeH1Usd: num(vol.h1), volumeH24Usd: num(vol.h24), priceChangeH1Pct: num(pc.h1), buysH1: num(tx1.buys), sellsH1: num(tx1.sells) },
        },
      ],
    });
  }
  return out;
}

export async function dexProfiles(f: FetchLike, observedAt: string): Promise<TokenObs[]> {
  const j = arr(await getJson("DexScreener profiles", `${DS}/token-profiles/latest/v1`, { fetch: f }));
  return j
    .map(obj)
    .filter((p) => p.chainId === "solana" && str(p.tokenAddress))
    .slice(0, 30)
    .map((p) => ({
      mint: String(p.tokenAddress),
      symbol: null,
      name: null,
      description: clean(p.description, 300) || null,
      volumeH1Usd: null,
      volumeH24Usd: null,
      priceChangeH1Pct: null,
      marketCapUsd: null,
      liquidityUsd: null,
      poolCreatedAt: null,
      evidence: [{ kind: "token_profile" as const, source: "DexScreener", url: str(p.url) ?? `https://dexscreener.com/solana/${p.tokenAddress}`, observedAt }],
    }));
}

export async function dexBoosts(f: FetchLike, observedAt: string): Promise<TokenObs[]> {
  const j = arr(await getJson("DexScreener boosts", `${DS}/token-boosts/top/v1`, { fetch: f }));
  return j
    .map(obj)
    .filter((p) => p.chainId === "solana" && str(p.tokenAddress))
    .slice(0, 30)
    .map((p) => ({
      mint: String(p.tokenAddress),
      symbol: null,
      name: null,
      description: clean(p.description, 300) || null,
      volumeH1Usd: null,
      volumeH24Usd: null,
      priceChangeH1Pct: null,
      marketCapUsd: null,
      liquidityUsd: null,
      poolCreatedAt: null,
      evidence: [{ kind: "boost" as const, source: "DexScreener (paid boost: advertising, not organic demand)", url: str(p.url) ?? `https://dexscreener.com/solana/${p.tokenAddress}`, observedAt, metric: { totalAmount: num(p.totalAmount) } }],
    }));
}

/** Fills symbol/name/market data for up to 30 mints from DexScreener pairs (most liquid pair per token). */
export async function dexPairs(mints: string[], f: FetchLike, observedAt: string): Promise<Map<string, Partial<TokenObs>>> {
  const out = new Map<string, Partial<TokenObs>>();
  if (!mints.length) return out;
  const j = arr(await getJson("DexScreener pairs", `${DS}/tokens/v1/solana/${mints.slice(0, 30).join(",")}`, { fetch: f }));
  for (const p of j.map(obj)) {
    const base = obj(p.baseToken);
    const mint = str(base.address);
    if (!mint) continue;
    const liq = num(obj(p.liquidity).usd);
    const prev = out.get(mint);
    if (prev && (prev.liquidityUsd ?? 0) >= (liq ?? 0)) continue;
    out.set(mint, {
      symbol: clean(base.symbol, 16) || null,
      name: clean(base.name, 64) || null,
      volumeH1Usd: num(obj(p.volume).h1),
      volumeH24Usd: num(obj(p.volume).h24),
      priceChangeH1Pct: num(obj(p.priceChange).h1),
      marketCapUsd: num(p.marketCap) ?? num(p.fdv),
      liquidityUsd: liq,
      poolCreatedAt: num(p.pairCreatedAt) ? new Date(Number(p.pairCreatedAt)).toISOString() : null,
      evidence: [{ kind: "pair", source: "DexScreener", url: str(p.url) ?? `https://dexscreener.com/solana/${mint}`, observedAt }],
    });
  }
  return out;
}

export async function searchTweets(query: string, key: string, f: FetchLike, opts: { max?: number } = {}): Promise<Tweet[]> {
  const q = query.slice(0, 512);
  const j = obj(await getJson("TwitterAPI.io", `${TW}?query=${encodeURIComponent(q)}&queryType=Latest`, { fetch: f, headers: { "X-API-Key": key }, retries: 2 }));
  return arr(j.tweets)
    .map(obj)
    .slice(0, opts.max ?? ORACLE_LIMITS.tweetsPerQuery)
    .map((t) => {
      const a = obj(t.author);
      const id = String(t.id ?? "");
      const user = str(a.userName);
      return {
        id,
        url: str(t.url) ?? (user ? `https://x.com/${user}/status/${id}` : `https://x.com/i/status/${id}`),
        text: clean(t.text, 400),
        createdAt: str(t.createdAt) ? new Date(String(t.createdAt)).toISOString() : null,
        author: user,
        followers: num(a.followers),
        likes: num(t.likeCount),
        retweets: num(t.retweetCount),
        views: num(t.viewCount),
      };
    })
    .filter((t) => !!t.id);
}

/* ------------------------------------------------------------------ narrative clustering */

const STOP = new Set(
  (
    "the and for with this that from your you are our its was has have will not but all can get just new now one out who how why what when " +
    "coin coins token tokens solana sol pump fun pumpfun memecoin meme memes crypto official community ca contract dex dexscreener chart " +
    "buy sell hold holders moon launch launched live first only best more next real big make let lets its it's via join telegram twitter tg " +
    "website http https www com io xyz app twitter x the1 inu"
  ).split(" "),
);

export function terms(text: string | null | undefined): Set<string> {
  const out = new Set<string>();
  if (!text) return out;
  for (const w of text.toLowerCase().normalize("NFKC").split(/[^a-z0-9]+/)) {
    if (w.length < 3 || w.length > 20 || /^\d+$/.test(w) || STOP.has(w)) continue;
    out.add(w);
  }
  return out;
}

export const cashtags = (text: string) => new Set([...text.matchAll(/\$([A-Za-z][A-Za-z0-9]{1,11})\b/g)].map((m) => m[1].toUpperCase()));

export interface Narrative {
  label: string;
  keywords: string[];
  tickers: { symbol: string | null; mint: string }[];
  tokenCount: number;
  tweetCount: number;
  score: number;
  confidence: "low" | "medium" | "high";
  evidence: Evidence[];
  note: string;
}

/**
 * Clusters tokens (and tweets) by shared keywords. A keyword becomes a candidate when it appears in
 * at least two distinct tokens, or one token plus two tweets. Candidates whose token sets overlap
 * (Jaccard ≥ 0.5) are merged. Deterministic: ties break alphabetically.
 */
export function clusterNarratives(tokens: TokenObs[], tweets: Tweet[], observedAt: string = new Date().toISOString(), max: number = ORACLE_LIMITS.maxNarratives): Narrative[] {
  const bySymbol = new Map<string, string>();
  for (const t of tokens) if (t.symbol) bySymbol.set(t.symbol.toUpperCase(), t.mint);
  const termTokens = new Map<string, Set<string>>();
  const termTweets = new Map<string, Set<string>>();
  const add = (m: Map<string, Set<string>>, k: string, v: string) => (m.get(k) ?? m.set(k, new Set()).get(k)!).add(v);
  for (const t of tokens) {
    const ts = new Set([...terms(t.name), ...terms(t.symbol), ...terms(t.description)]);
    for (const w of ts) add(termTokens, w, t.mint);
  }
  for (const tw of tweets) {
    for (const w of terms(tw.text.replace(/\$[A-Za-z0-9]+/g, " "))) add(termTweets, w, tw.id);
    // A cashtag of a token in this snapshot links the tweet to that token's own keywords.
    for (const tag of cashtags(tw.text)) {
      const mint = bySymbol.get(tag);
      if (!mint) continue;
      const tok = tokens.find((x) => x.mint === mint)!;
      for (const w of new Set([...terms(tok.name), ...terms(tok.symbol)])) add(termTweets, w, tw.id);
    }
  }
  const cand = [...termTokens.entries()]
    .map(([w, toks]) => ({ w, toks, tw: termTweets.get(w) ?? new Set<string>() }))
    .filter((c) => c.toks.size >= 2 || (c.toks.size >= 1 && c.tw.size >= 2))
    .map((c) => ({ ...c, score: c.toks.size * 2 + c.tw.size }))
    .sort((a, b) => b.score - a.score || a.w.localeCompare(b.w));

  const clusters: { words: string[]; toks: Set<string>; tw: Set<string> }[] = [];
  for (const c of cand) {
    const hit = clusters.find((k) => jaccard(k.toks, c.toks) >= 0.5);
    if (hit) {
      hit.words.push(c.w);
      for (const x of c.toks) hit.toks.add(x);
      for (const x of c.tw) hit.tw.add(x);
    } else clusters.push({ words: [c.w], toks: new Set(c.toks), tw: new Set(c.tw) });
  }

  const tokenBy = new Map(tokens.map((t) => [t.mint, t]));
  const tweetBy = new Map(tweets.map((t) => [t.id, t]));
  return clusters
    .map((k) => {
      const toks = [...k.toks].map((m) => tokenBy.get(m)!).filter(Boolean);
      const tws = [...k.tw].map((id) => tweetBy.get(id)!).filter(Boolean);
      const score = toks.length * 2 + tws.length;
      const evidence: Evidence[] = [];
      for (const t of toks) evidence.push(...t.evidence.slice(0, 1));
      for (const tw of tws.sort((a, b) => (b.likes ?? 0) - (a.likes ?? 0)))
        evidence.push({ kind: "tweet", source: "X via TwitterAPI.io", url: tw.url, observedAt, sourceTime: tw.createdAt, text: tw.text.slice(0, 200) });
      const confidence: Narrative["confidence"] = toks.length >= 4 && tws.length >= 3 ? "high" : toks.length >= 3 || tws.length >= 3 ? "medium" : "low";
      return {
        label: k.words.slice(0, 2).join(" / "),
        keywords: k.words.slice(0, 8),
        tickers: toks.map((t) => ({ symbol: t.symbol, mint: t.mint })).slice(0, 12),
        tokenCount: toks.length,
        tweetCount: tws.length,
        score,
        confidence,
        evidence: evidence.slice(0, ORACLE_LIMITS.maxEvidencePerNarrative),
        note: "Keyword cluster across sources in this snapshot. Co-occurrence is not evidence of coordination or of future price movement.",
      };
    })
    .sort((a, b) => b.score - a.score || a.label.localeCompare(b.label))
    .slice(0, max);
}

const jaccard = (a: Set<string>, b: Set<string>) => {
  let i = 0;
  for (const x of a) if (b.has(x)) i++;
  const u = a.size + b.size - i;
  return u ? i / u : 0;
};

/* ------------------------------------------------------------------ snapshot (cron) */

export interface SnapshotReport {
  observedAt: string;
  sources: SourceStatus[];
  tokens: number;
  narratives: number;
  social: { configured: boolean; queries: number; tweets: number; note?: string };
  stored: number;
}

export function topTickers(tokens: TokenObs[], n: number): string[] {
  return [...tokens]
    .filter((t) => t.symbol && /^[A-Za-z][A-Za-z0-9]{1,11}$/.test(t.symbol) && !STABLE.has(t.symbol.toUpperCase()))
    .sort((a, b) => (b.volumeH1Usd ?? 0) - (a.volumeH1Usd ?? 0))
    .map((t) => t.symbol!.toUpperCase())
    .filter((s, i, xs) => xs.indexOf(s) === i)
    .slice(0, n);
}

/** A TwitterAPI.io query for a set of tickers within the last `minutes`. */
export function tickerQuery(tickers: string[], sinceUnix: number): string {
  return `(${tickers.map((t) => `$${t}`).join(" OR ")}) -filter:retweets since_time:${sinceUnix}`;
}

export async function runOracleSnapshot(deps: { fetch?: FetchLike; store: ResearchStore; twitterKey: string; socialQueries: number; now?: () => Date }): Promise<SnapshotReport> {
  const f = deps.fetch ?? fetch;
  const now = (deps.now ?? (() => new Date()))();
  const at = now.toISOString();
  const sources: SourceStatus[] = [];
  const track = async <T>(name: string, p: Promise<T[]>): Promise<T[]> => {
    try {
      const v = await p;
      sources.push({ name, ok: true, count: v.length, observedAt: at });
      return v;
    } catch (e) {
      sources.push({ name, ok: false, count: 0, error: (e as Error).message.slice(0, 200), observedAt: at });
      return [];
    }
  };
  const [trending, fresh, profiles, boosts] = await Promise.all([
    track("GeckoTerminal trending_pools", geckoPools("trending", f, at)),
    track("GeckoTerminal new_pools", geckoPools("new", f, at)),
    track("DexScreener token-profiles/latest", dexProfiles(f, at)),
    track("DexScreener token-boosts/top", dexBoosts(f, at)),
  ]);

  // Merge by mint.
  const byMint = new Map<string, TokenObs>();
  for (const t of [...trending, ...fresh, ...profiles, ...boosts]) {
    const cur = byMint.get(t.mint);
    if (!cur) byMint.set(t.mint, { ...t, evidence: [...t.evidence] });
    else {
      for (const k of Object.keys(t) as (keyof TokenObs)[]) if (cur[k] === null && t[k] !== null) (cur as unknown as Record<string, unknown>)[k] = t[k];
      cur.evidence.push(...t.evidence);
    }
  }
  const missing = [...byMint.values()].filter((t) => !t.symbol).map((t) => t.mint);
  if (missing.length) {
    const pairs = await track("DexScreener tokens/v1", dexPairs(missing, f, at).then((m) => [...m.entries()]));
    for (const [mint, p] of pairs) {
      const cur = byMint.get(mint)!;
      for (const k of Object.keys(p) as (keyof TokenObs)[]) {
        if (k === "evidence") cur.evidence.push(...(p.evidence ?? []));
        else if (cur[k] === null && p[k] !== undefined) (cur as unknown as Record<string, unknown>)[k] = p[k];
      }
    }
  }
  const tokens = [...byMint.values()];

  // Social.
  const tweets: Tweet[] = [];
  const social: SnapshotReport["social"] = { configured: !!deps.twitterKey, queries: 0, tweets: 0 };
  if (!deps.twitterKey) social.note = "Social data is not configured on this deployment (TWITTERAPI_IO_KEY is not set). No X/Twitter evidence was collected.";
  else if (deps.socialQueries > 0) {
    const tickers = topTickers(tokens, deps.socialQueries * 5);
    const since = Math.floor(now.getTime() / 1000) - 30 * 60;
    for (let i = 0; i < deps.socialQueries && i * 5 < tickers.length; i++) {
      const q = tickerQuery(tickers.slice(i * 5, i * 5 + 5), since);
      social.queries++;
      const got = await track(`TwitterAPI.io advanced_search`, searchTweets(q, deps.twitterKey, f));
      for (const t of got) if (!tweets.some((x) => x.id === t.id)) tweets.push(t);
    }
    social.tweets = tweets.length;
  }

  const narratives = clusterNarratives(tokens, tweets, at);
  const top = [...tokens].sort((a, b) => (b.volumeH1Usd ?? 0) - (a.volumeH1Usd ?? 0)).slice(0, 30);
  const items: ResearchItem[] = [
    {
      agent: AGENT,
      kind: "oracle.snapshot",
      subject: "solana",
      source: sources.filter((s) => s.ok).map((s) => s.name.split(" ")[0]).filter((s, i, xs) => xs.indexOf(s) === i).join(" + ") || "no source answered",
      observedAt: at,
      payload: {
        sources,
        social,
        tokens: top.map((t) => ({ ...t, evidence: t.evidence.slice(0, 3) })),
        tweets: tweets.slice(0, 20),
        narrativeLabels: narratives.map((n) => n.label),
        note: "Public market data as reported by each source at observedAt. DexScreener boosts are paid promotion.",
      },
    },
    ...narratives.map((n) => ({
      agent: AGENT,
      kind: "oracle.narrative",
      subject: n.label,
      source: [...new Set(n.evidence.map((e) => e.source.split(" (")[0]))].join(" + ").slice(0, 200) || "derived",
      observedAt: at,
      payload: n,
    })),
  ];
  const stored = await saveItems(deps.store, items);
  return { observedAt: at, sources, tokens: tokens.length, narratives: narratives.length, social, stored };
}

export async function latestNarratives(store: ResearchStore, limit = 8) {
  const items = await store.list(AGENT, Math.min(limit * 3, 60), "oracle.narrative");
  if (!items.length) return { observedAt: null, narratives: [] as unknown[] };
  // Narratives from the most recent snapshot only.
  const latest = items[0].observedAt;
  return {
    observedAt: latest,
    narratives: items.filter((i) => i.observedAt === latest).slice(0, limit).map((i) => ({ ...(i.payload as object), source: i.source, observedAt: i.observedAt })),
  };
}
