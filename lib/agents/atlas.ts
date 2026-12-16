import "../server-only.js";
import { ATLAS_LIMITS } from "./config.js";
import { arr, num, obj, str, type FetchLike } from "./fetch.js";
import { clean, type ResearchItem } from "./store.js";

/**
 * Atlas — on-demand wallet investigation from the Helius Wallet API (beta, 100 credits per call).
 * Builds a bounded funding/transfer graph (depth ≤ 2, capped nodes/edges/calls). Identity and
 * funded-by need a paid Helius plan; on 403 the first funder is derived from the oldest incoming SOL
 * transfer in the fetched window and labelled as derived. Every edge is an observed transfer;
 * nothing here proves that two wallets share an owner.
 */

export const AGENT = "atlas";
export const DISCLAIMER =
  "Transfers show that value moved between addresses. They are not proof that the addresses share an owner. Exchanges, bots, routers and airdrops create links between unrelated wallets.";
const BASE = "https://api.helius.xyz/v1/wallet";
const SOL_MINTS = new Set(["So11111111111111111111111111111111111111111", "So11111111111111111111111111111111111111112", "SOL"]);

export interface Transfer {
  signature: string;
  timestamp: number | null;
  direction: "in" | "out";
  counterparty: string;
  mint: string;
  symbol: string | null;
  amount: number;
}

export interface AtlasNode {
  address: string;
  depth: number;
  roles: string[];
  label: string | null;
}

export interface AtlasEdge {
  from: string;
  to: string;
  kind: "funding" | "transfer";
  count: number;
  amounts: Record<string, number>;
  firstSeen: string | null;
  lastSeen: string | null;
  signatures: string[];
  basis: string;
}

export interface Funding {
  wallet: string;
  funder: string | null;
  funderName: string | null;
  funderType: string | null;
  amount: number | null;
  symbol: string | null;
  signature: string | null;
  time: string | null;
  basis: "helius funded-by" | "derived: oldest incoming SOL transfer in window" | "none found";
  confidence: "reported" | "medium" | "low" | "none";
  note: string;
}

export interface AtlasReport {
  wallet: string;
  observedAt: string;
  identity: { status: string; name?: string | null; category?: string | null; type?: string | null; tags?: string[] };
  balances: { status: string; solBalance: number | null; totalUsdValuePage: number | null; tokens: { mint: string; symbol: string | null; balance: number; usdValue: number | null }[] };
  funding: Funding;
  nodes: AtlasNode[];
  edges: AtlasEdge[];
  signals: { kind: string; wallets: string[]; strength: "weak" | "moderate"; note: string }[];
  limits: { maxDepth: number; apiCalls: number; maxApiCalls: number; truncated: boolean; transfersWindow: number; notes: string[] };
  sources: { name: string; endpoint: string; observedAt: string; status: number }[];
  disclaimer: string;
}

type ApiResult = { status: number; body: unknown };

class WalletApi {
  calls = 0;
  log: AtlasReport["sources"] = [];
  constructor(private key: string, private f: FetchLike, private max: number, private at: string) {}
  get remaining() {
    return this.max - this.calls;
  }
  async get(wallet: string, path: string, params: Record<string, string> = {}): Promise<ApiResult> {
    if (this.calls >= this.max) return { status: 0, body: null };
    this.calls++;
    const qs = new URLSearchParams(params).toString();
    const endpoint = `/v1/wallet/${wallet}/${path}${qs ? `?${qs}` : ""}`;
    let status = 0;
    let body: unknown = null;
    try {
      const r = await this.f(`${BASE}/${wallet}/${path}${qs ? `?${qs}` : ""}`, {
        headers: { "X-Api-Key": this.key, accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
        cache: "no-store",
        redirect: "error",
      });
      status = r.status;
      body = r.ok ? await r.json().catch(() => null) : null;
    } catch {
      status = 0;
    }
    this.log.push({ name: `Helius Wallet API ${path}`, endpoint, observedAt: this.at, status });
    return { status, body };
  }
}

export function parseTransfers(body: unknown, wallet: string): { transfers: Transfer[]; hasMore: boolean } {
  const b = obj(body);
  const transfers = arr(b.data)
    .map(obj)
    .map((t) => ({
      signature: String(t.signature ?? ""),
      timestamp: num(t.timestamp),
      direction: t.direction === "out" ? ("out" as const) : ("in" as const),
      counterparty: String(t.counterparty ?? ""),
      mint: String(t.mint ?? ""),
      symbol: str(t.symbol),
      amount: num(t.amount) ?? 0,
    }))
    .filter((t) => t.signature && t.counterparty && t.counterparty !== wallet);
  return { transfers, hasMore: !!obj(b.pagination).hasMore };
}

export const isSol = (t: { mint: string; symbol: string | null }) => SOL_MINTS.has(t.mint) || t.symbol === "SOL";
const isoOf = (s: number | null) => (s ? new Date(s * 1000).toISOString() : null);

/** The oldest incoming SOL transfer in the window (Free-plan fallback for funded-by). */
export function deriveFunder(wallet: string, transfers: Transfer[], hasMore: boolean): Funding {
  const first = transfers
    .filter((t) => t.direction === "in" && isSol(t) && t.amount > 0 && t.timestamp !== null)
    .sort((a, b) => a.timestamp! - b.timestamp!)[0];
  if (!first)
    return { wallet, funder: null, funderName: null, funderType: null, amount: null, symbol: null, signature: null, time: null, basis: "none found", confidence: "none", note: "No incoming SOL transfer in the fetched window." };
  return {
    wallet,
    funder: first.counterparty,
    funderName: null,
    funderType: null,
    amount: first.amount,
    symbol: "SOL",
    signature: first.signature,
    time: isoOf(first.timestamp),
    basis: "derived: oldest incoming SOL transfer in window",
    confidence: hasMore ? "low" : "medium",
    note: hasMore
      ? "Derived from the most recent transfers only; the wallet has older history, so the original funder may be different."
      : "Derived from the wallet's full transfer list as returned (no older page); still an inference, not Helius funded-by.",
  };
}

class Graph {
  nodes = new Map<string, AtlasNode>();
  edges = new Map<string, AtlasEdge>();
  truncated = false;
  node(address: string, depth: number, role: string, label: string | null = null) {
    const n = this.nodes.get(address);
    if (n) {
      if (!n.roles.includes(role)) n.roles.push(role);
      n.depth = Math.min(n.depth, depth);
      n.label ??= label;
      return true;
    }
    if (this.nodes.size >= ATLAS_LIMITS.maxNodes) return ((this.truncated = true), false);
    this.nodes.set(address, { address, depth, roles: [role], label });
    return true;
  }
  edge(from: string, to: string, kind: AtlasEdge["kind"], t: { amount: number | null; symbol: string | null; signature: string | null; timestamp: number | null }, basis: string) {
    const key = `${kind}:${from}>${to}`;
    let e = this.edges.get(key);
    if (!e) {
      if (this.edges.size >= ATLAS_LIMITS.maxEdges) return void (this.truncated = true);
      e = { from, to, kind, count: 0, amounts: {}, firstSeen: null, lastSeen: null, signatures: [], basis };
      this.edges.set(key, e);
    }
    e.count++;
    if (t.amount !== null) {
      const sym = t.symbol ?? "token";
      e.amounts[sym] = Math.round(((e.amounts[sym] ?? 0) + t.amount) * 1e6) / 1e6;
    }
    const iso = isoOf(t.timestamp);
    if (iso && (!e.firstSeen || iso < e.firstSeen)) e.firstSeen = iso;
    if (iso && (!e.lastSeen || iso > e.lastSeen)) e.lastSeen = iso;
    if (t.signature && e.signatures.length < 3) e.signatures.push(t.signature);
  }
  addTransfers(owner: string, ts: Transfer[], depth: number, maxCounterparties: number) {
    const ranked = topCounterparties(ts, maxCounterparties);
    for (const cp of ranked) {
      if (!this.node(cp, depth, "counterparty")) continue;
      for (const t of ts.filter((x) => x.counterparty === cp)) {
        const [from, to] = t.direction === "out" ? [owner, cp] : [cp, owner];
        this.edge(from, to, "transfer", { amount: t.amount, symbol: t.symbol ?? (isSol(t) ? "SOL" : t.mint.slice(0, 6)), signature: t.signature, timestamp: t.timestamp }, "observed transfer (Helius Wallet API transfers)");
      }
    }
    return ranked;
  }
}

/** Counterparties ranked by number of transfers, then alphabetically. */
export function topCounterparties(ts: Transfer[], n: number): string[] {
  const c = new Map<string, number>();
  for (const t of ts) c.set(t.counterparty, (c.get(t.counterparty) ?? 0) + 1);
  return [...c.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, n).map(([a]) => a);
}

export async function investigateWallet(wallet: string, deps: { apiKey: string; fetch?: FetchLike; now?: () => Date; maxApiCalls?: number }): Promise<AtlasReport> {
  const at = (deps.now ?? (() => new Date()))().toISOString();
  const api = new WalletApi(deps.apiKey, deps.fetch ?? fetch, deps.maxApiCalls ?? ATLAS_LIMITS.maxApiCalls, at);
  const g = new Graph();
  const notes: string[] = [];
  g.node(wallet, 0, "subject");

  // Root: balances, transfers, identity, funded-by.
  const [bal, tr, id] = await Promise.all([api.get(wallet, "balances", { limit: "20" }), api.get(wallet, "transfers", { limit: "100" }), api.get(wallet, "identity")]);
  const balances: AtlasReport["balances"] = { status: statusText(bal.status), solBalance: null, totalUsdValuePage: null, tokens: [] };
  if (bal.status === 200) {
    const b = obj(bal.body);
    const list = arr(b.balances).map(obj);
    const sol = list.find((x) => SOL_MINTS.has(String(x.mint)));
    balances.solBalance = sol ? num(sol.balance) : 0;
    balances.totalUsdValuePage = num(b.totalUsdValue);
    balances.tokens = list
      .filter((x) => !SOL_MINTS.has(String(x.mint)))
      .slice(0, 10)
      .map((x) => ({ mint: String(x.mint), symbol: clean(x.symbol, 16) || null, balance: num(x.balance) ?? 0, usdValue: num(x.usdValue) }));
  }
  const identity: AtlasReport["identity"] = { status: id.status === 403 ? "not available on this Helius plan (403)" : statusText(id.status) };
  if (id.status === 200) {
    const b = obj(id.body);
    Object.assign(identity, { name: clean(b.name, 80) || null, category: clean(b.category, 60) || null, type: clean(b.type, 40) || null, tags: arr(b.tags).map((t) => clean(t, 40)).slice(0, 8) });
    g.nodes.get(wallet)!.label = identity.name ?? null;
  }
  const { transfers, hasMore } = tr.status === 200 ? parseTransfers(tr.body, wallet) : { transfers: [], hasMore: false };
  if (tr.status !== 200) notes.push(`Transfers unavailable (${statusText(tr.status)}); the graph only contains funding data.`);

  let funding: Funding;
  if (id.status === 403) {
    notes.push("Identity and funded-by need a paid Helius plan; the funder was derived from transfer history instead.");
    funding = deriveFunder(wallet, transfers, hasMore);
  } else {
    const fb = await api.get(wallet, "funded-by");
    if (fb.status === 200) {
      const b = obj(fb.body);
      funding = {
        wallet,
        funder: str(b.funder),
        funderName: clean(b.funderName, 80) || null,
        funderType: clean(b.funderType, 40) || null,
        amount: num(b.amount),
        symbol: str(b.symbol),
        signature: str(b.signature),
        time: str(b.date) ?? isoOf(num(b.timestamp)),
        basis: "helius funded-by",
        confidence: "reported",
        note: "Original funding transaction as reported by Helius.",
      };
    } else {
      if (fb.status === 403) notes.push("funded-by needs a paid Helius plan; the funder was derived from transfer history instead.");
      funding = deriveFunder(wallet, transfers, hasMore);
    }
  }

  // Depth 1.
  if (funding.funder) {
    g.node(funding.funder, 1, "funder", funding.funderName);
    g.edge(funding.funder, wallet, "funding", { amount: funding.amount, symbol: funding.symbol, signature: funding.signature, timestamp: funding.time ? Date.parse(funding.time) / 1000 : null }, funding.basis);
  }
  const depth1 = g.addTransfers(wallet, transfers, 1, ATLAS_LIMITS.maxCounterparties);

  // Depth 2: expand the funder and the most active counterparties while the call budget lasts.
  const signals: AtlasReport["signals"] = [];
  if (funding.funderType && /exchange|cex/i.test(funding.funderType))
    notes.push(`Funded from an exchange (${funding.funderName ?? funding.funderType}); shared exchange funding links many unrelated users and is not a clustering signal.`);
  const expand = [funding.funder, ...depth1].filter((x, i, xs): x is string => !!x && xs.indexOf(x) === i).slice(0, ATLAS_LIMITS.expandPerLevel);
  for (const addr of expand) {
    if (api.remaining <= 0) {
      notes.push("Stopped expanding: the per-investigation API call budget was used.");
      g.truncated = true;
      break;
    }
    const r = await api.get(addr, "transfers", { limit: "50" });
    if (r.status !== 200) continue;
    const p = parseTransfers(r.body, addr);
    const f = deriveFunder(addr, p.transfers, p.hasMore);
    if (f.funder) {
      g.node(f.funder, 2, "funder-of-neighbour");
      g.edge(f.funder, addr, "funding", { amount: f.amount, symbol: "SOL", signature: f.signature, timestamp: f.time ? Date.parse(f.time) / 1000 : null }, f.basis);
      if (funding.funder && f.funder === funding.funder && addr !== funding.funder && !/exchange|cex/i.test(funding.funderType ?? ""))
        signals.push({ kind: "shared_funder", wallets: [wallet, addr], strength: "weak", note: `Both appear to have been first funded by ${f.funder}. A shared funder is a weak signal; it is common for services, exchanges and airdrop distributors.` });
      if (f.funder === wallet) signals.push({ kind: "funded_by_subject", wallets: [wallet, addr], strength: "moderate", note: `${addr} appears to have been first funded by the subject wallet (${f.confidence} confidence). Funding is not ownership.` });
    }
    g.addTransfers(addr, p.transfers, 2, 3);
  }

  // Repeated two-way flows between the subject and a counterparty.
  for (const cp of depth1) {
    const out = g.edges.get(`transfer:${wallet}>${cp}`);
    const inn = g.edges.get(`transfer:${cp}>${wallet}`);
    if (out && inn && out.count + inn.count >= 4)
      signals.push({ kind: "two_way_flow", wallets: [wallet, cp], strength: "weak", note: `${out.count + inn.count} transfers in both directions with ${cp}. Could be a related wallet, a trading counterparty or a service.` });
  }

  return {
    wallet,
    observedAt: at,
    identity,
    balances,
    funding,
    nodes: [...g.nodes.values()],
    edges: [...g.edges.values()],
    signals,
    limits: { maxDepth: ATLAS_LIMITS.maxDepth, apiCalls: api.calls, maxApiCalls: deps.maxApiCalls ?? ATLAS_LIMITS.maxApiCalls, truncated: g.truncated || hasMore, transfersWindow: transfers.length, notes },
    sources: api.log,
    disclaimer: DISCLAIMER,
  };
}

const statusText = (s: number) => (s === 200 ? "ok" : s === 0 ? "unreachable or skipped" : s === 404 ? "not found (404)" : s === 429 ? "rate limited (429)" : `error ${s}`);

export function reportItem(r: AtlasReport): ResearchItem {
  return { agent: AGENT, kind: "atlas.report", subject: r.wallet, payload: r, source: "Helius Wallet API (balances, transfers, identity, funded-by)", observedAt: r.observedAt };
}
