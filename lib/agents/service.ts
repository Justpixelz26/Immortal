import "../server-only.js";
import { serverEnv } from "../env.js";
import { rateHit } from "../db.js";
import { rpcClient } from "../create/solana-rpc.js";
import { isSolanaAddress } from "../resurrect.js";
import { getTokenInfo } from "../token-info.js";
import { ATLAS_LIMITS, ORACLE_LIMITS, genesisRules } from "./config.js";
import { researchStore, saveItems, type ResearchStore } from "./store.js";
import { investigateWallet, reportItem, type AtlasReport } from "./atlas.js";
import { searchTweets, type Tweet } from "./oracle.js";
import type { FetchLike } from "./fetch.js";

/** Wiring of the founding-agent modules to real services, shared by routes, cron and chat tools. */

export const genesisDeps = () => {
  const e = serverEnv();
  return { rpc: rpcClient(e.rpc.mainnet), store: researchStore, rules: genesisRules(), market: (mint: string) => getTokenInfo(mint, "mainnet", { rpcEndpoint: e.rpc.mainnet, jupiterKey: e.jupiterKey }) };
};

export type AtlasOutcome = { ok: true; cached: boolean; report: AtlasReport; observedAt: string } | { ok: false; status: number; error: string };

/**
 * Atlas investigation with a cache (atlas.report items newer than ATLAS_LIMITS.cacheHours), a
 * per-client hourly limit and a deployment-wide daily limit (ATLAS_DAILY_LIMIT). Each fresh
 * investigation uses at most ATLAS_LIMITS.maxApiCalls Helius Wallet API calls.
 */
export async function atlasInvestigate(
  wallet: string,
  client: string,
  deps: { store?: ResearchStore; fetch?: FetchLike; now?: () => Date; rate?: typeof rateHit } = {},
): Promise<AtlasOutcome> {
  if (!isSolanaAddress(wallet)) return { ok: false, status: 400, error: "Enter a valid Solana wallet address." };
  const e = serverEnv();
  const store = deps.store ?? researchStore;
  const now = (deps.now ?? (() => new Date()))();
  const cached = (await store.list("atlas", 200, "atlas.report")).find(
    (r) => r.subject === wallet && now.getTime() - Date.parse(r.observedAt) < ATLAS_LIMITS.cacheHours * 3_600_000,
  );
  if (cached) return { ok: true, cached: true, report: cached.payload as AtlasReport, observedAt: cached.observedAt };
  if (!e.heliusKey) return { ok: false, status: 503, error: "Atlas is not configured on this deployment (HELIUS_API_KEY is missing)." };
  const rate = deps.rate ?? rateHit;
  if (!(await rate(`atlas-ip:${client}`, 3600, ATLAS_LIMITS.ipPerHour))) return { ok: false, status: 429, error: "Too many wallet investigations from you this hour. Try again later." };
  if (!(await rate("atlas-day", 86_400, e.atlasDailyLimit))) return { ok: false, status: 429, error: "Atlas has reached today's investigation limit on this deployment." };
  const report = await investigateWallet(wallet, { apiKey: e.heliusKey, fetch: deps.fetch, now: deps.now });
  await saveItems(store, [reportItem(report)]);
  return { ok: true, cached: false, report, observedAt: report.observedAt };
}

/** Live X search for chat, bounded per day across the deployment. */
export async function oracleSocialSearch(
  query: string,
  deps: { fetch?: FetchLike; rate?: typeof rateHit; now?: () => Date } = {},
): Promise<{ configured: boolean; source: string; observedAt: string; query: string; tweets: Tweet[]; note?: string }> {
  const e = serverEnv();
  const observedAt = (deps.now ?? (() => new Date()))().toISOString();
  const q = query.replace(/[\r\n]+/g, " ").trim().slice(0, 200);
  if (!e.twitterApiKey) return { configured: false, source: "TwitterAPI.io", observedAt, query: q, tweets: [], note: "Social data is not configured on this deployment (TWITTERAPI_IO_KEY is not set)." };
  if (!(await (deps.rate ?? rateHit)("oracle-social-day", 86_400, ORACLE_LIMITS.chatSocialPerDay)))
    return { configured: true, source: "TwitterAPI.io", observedAt, query: q, tweets: [], note: "Today's live social-search budget is used up. Use the stored narratives instead." };
  const tweets = await searchTweets(`${q} -filter:retweets`, e.twitterApiKey, deps.fetch ?? fetch);
  return { configured: true, source: "X via TwitterAPI.io advanced_search (Latest)", observedAt, query: q, tweets };
}
