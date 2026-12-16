import "./server-only.js";
import type { SolNetwork, SpendSummary } from "./types.js";

/** Life support: real treasury data only. Every value here comes from a live source or is omitted. */

export const LAMPORTS_PER_SOL = 1_000_000_000;
export const SOL_MINT = "So11111111111111111111111111111111111111112";
const DAY_MS = 86_400_000;
/** Spend history needed before a runtime estimate is shown. */
export const MIN_HISTORY_DAYS = 3;

export type RuntimeEstimate =
  | { status: "estimate"; balanceUsd: number; avgDailyUsd: number; days: number; historyDays: number }
  | { status: "insufficient"; reason: string };

/**
 * Remaining runtime = treasury value in USD / average daily inference spend.
 * Only returned when a real SOL/USD price exists and at least MIN_HISTORY_DAYS of spend history.
 */
export function estimateRuntime(p: {
  balanceSol: number | null;
  solUsd: number | null;
  spend: Pick<SpendSummary, "last30dUsd" | "since"> | null;
  now?: number;
}): RuntimeEstimate {
  const now = p.now ?? Date.now();
  if (p.balanceSol === null || !Number.isFinite(p.balanceSol)) return { status: "insufficient", reason: "The treasury balance could not be read." };
  if (p.solUsd === null || !Number.isFinite(p.solUsd) || p.solUsd <= 0) return { status: "insufficient", reason: "No reliable SOL price is available right now." };
  if (!p.spend?.since) return { status: "insufficient", reason: "No inference has been recorded yet." };
  const since = Date.parse(p.spend.since);
  if (Number.isNaN(since)) return { status: "insufficient", reason: "Spend history is unreadable." };
  const historyDays = (now - since) / DAY_MS;
  if (historyDays < MIN_HISTORY_DAYS)
    return { status: "insufficient", reason: `Needs at least ${MIN_HISTORY_DAYS} days of spend history.` };
  const windowDays = Math.min(30, historyDays);
  const avgDailyUsd = p.spend.last30dUsd / windowDays;
  if (!(avgDailyUsd > 0)) return { status: "insufficient", reason: "No inference spend in the last 30 days." };
  const balanceUsd = p.balanceSol * p.solUsd;
  return { status: "estimate", balanceUsd, avgDailyUsd, days: balanceUsd / avgDailyUsd, historyDays };
}

type FetchLike = typeof fetch;

export async function getSolBalance(address: string, rpcUrl: string, f: FetchLike = fetch): Promise<{ lamports: number; sol: number }> {
  const r = await f(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBalance", params: [address, { commitment: "confirmed" }] }),
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new Error(`RPC responded ${r.status}`);
  const j = (await r.json()) as { result?: { value?: number }; error?: { message?: string } };
  if (j.error) throw new Error(j.error.message ?? "RPC error");
  const lamports = j.result?.value;
  if (typeof lamports !== "number" || !Number.isFinite(lamports) || lamports < 0) throw new Error("RPC returned no balance");
  return { lamports, sol: lamports / LAMPORTS_PER_SOL };
}

export interface SolPrice {
  usd: number;
  source: "Jupiter" | "DexScreener";
}

/** SOL/USD from Jupiter Price v3, falling back to the deepest DexScreener pair. Null if neither answers. */
export async function getSolUsd(f: FetchLike = fetch, jupiterKey = ""): Promise<SolPrice | null> {
  try {
    const r = await f(`https://api.jup.ag/price/v3?ids=${SOL_MINT}`, { signal: AbortSignal.timeout(5000), headers: jupiterKey ? { "x-api-key": jupiterKey } : {} });
    if (r.ok) {
      const j = (await r.json()) as Record<string, { usdPrice?: number }>;
      const p = Number(j?.[SOL_MINT]?.usdPrice);
      if (Number.isFinite(p) && p > 0) return { usd: p, source: "Jupiter" };
    }
  } catch {
    /* fall through */
  }
  try {
    const r = await f(`https://api.dexscreener.com/tokens/v1/solana/${SOL_MINT}`, { signal: AbortSignal.timeout(5000) });
    if (r.ok) {
      const pairs = (await r.json()) as { baseToken?: { address?: string }; quoteToken?: { symbol?: string }; priceUsd?: string; liquidity?: { usd?: number } }[];
      const best = (Array.isArray(pairs) ? pairs : [])
        .filter((x) => x.baseToken?.address === SOL_MINT && /^(USDC|USDT)$/.test(x.quoteToken?.symbol ?? ""))
        .sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0];
      const p = Number(best?.priceUsd);
      if (Number.isFinite(p) && p > 0) return { usd: p, source: "DexScreener" };
    }
  } catch {
    /* none */
  }
  return null;
}

export interface TreasuryReport {
  network: SolNetwork;
  declared: boolean;
  treasury: string | null;
  balance: { lamports: number; sol: number } | null;
  balanceError: string | null;
  price: SolPrice | null;
  spend: SpendSummary | null;
  spendError: string | null;
  runtime: RuntimeEstimate;
  checkedAt: string;
}
