import "../server-only.js";
import { decodeBondingCurve, bondingCurveAddress, curvePrice, PUMP_PROGRAM, TOKEN_PROGRAM, TOKEN_2022_PROGRAM } from "../create/pump-layout.js";
import { b64ToBytes, u64At, type RpcClient } from "../create/solana-rpc.js";
import type { GenesisRules } from "./config.js";
import { createsFromRawTx, createsFromWebhook, PUMP_MINT_AUTHORITY, type PumpCreate } from "./pump-parse.js";
import { saveItems, type ResearchItem, type ResearchStore } from "./store.js";
import { arr, obj, str } from "./fetch.js";

/**
 * Genesis — Pump.fun launch discovery and research (mainnet, read-only).
 * Launches arrive from the Helius webhook (POST /api/webhooks/helius) or from the genesis-indexer
 * cron job, which polls the Pump mint-authority PDA (only create transactions touch it, so no
 * credits are spent on trades). Launches old enough to have traded are enriched with on-chain
 * bonding-curve state and holder concentration and evaluated against GENESIS_RULES.
 */

export const AGENT = "genesis";
/** Pump global config default (793.1M tokens with 6 decimals sold on the curve). */
export const INITIAL_REAL_TOKEN_RESERVES = 793_100_000_000_000n;

export const txUrl = (sig: string) => `https://solscan.io/tx/${sig}`;
export const tokenUrl = (mint: string) => `https://pump.fun/coin/${mint}`;

export interface LaunchPayload extends PumpCreate {
  via: "helius-webhook" | "rpc-poll";
  launchedAt: string | null;
  links: { transaction: string; pump: string };
}

export interface Enrichment {
  mint: string;
  launchSignature: string | null;
  curve: {
    address: string;
    found: boolean;
    complete: boolean | null;
    progressPct: number | null;
    realSolReserves: number | null;
    priceSol: number | null;
    marketCapSol: number | null;
    creator: string | null;
  };
  supply: { raw: string; decimals: number } | null;
  holders: {
    note: string;
    top10Pct: number | null;
    top10PctExcludingCurve: number | null;
    largest: { account: string; uiAmount: number; pct: number | null; isCurve: boolean }[];
  } | null;
  rules: { passed: boolean; checks: { rule: string; value: number | boolean | null; limit: number | boolean; pass: boolean }[] };
  errors: string[];
}

const iso = (sec: number | null) => (sec ? new Date(sec * 1000).toISOString() : null);

export function launchItem(c: PumpCreate, via: LaunchPayload["via"], now: Date): ResearchItem {
  const payload: LaunchPayload = { ...c, via, launchedAt: iso(c.blockTime), links: { transaction: txUrl(c.signature), pump: tokenUrl(c.mint) } };
  return {
    agent: AGENT,
    kind: "genesis.launch",
    subject: c.mint,
    payload,
    source: via === "helius-webhook" ? "Helius webhook (Pump program create instruction)" : "Solana RPC getTransaction (Pump program create instruction)",
    observedAt: now.toISOString(),
  };
}

/** Recently stored launches and enrichments, keyed for dedupe. */
async function recent(store: ResearchStore) {
  const [launches, updates] = await Promise.all([store.list(AGENT, 200, "genesis.launch"), store.list(AGENT, 200, "genesis.update")]);
  return {
    launches,
    updates,
    signatures: new Set(launches.map((l) => (l.payload as LaunchPayload)?.signature).filter(Boolean)),
    mints: new Set(launches.map((l) => l.subject)),
    enriched: new Set(updates.map((u) => u.subject)),
  };
}

/* ------------------------------------------------------------------ webhook */

export interface WebhookResult {
  received: number;
  creates: number;
  stored: number;
  duplicates: number;
}

export async function ingestWebhook(body: unknown, deps: { store: ResearchStore; rules: GenesisRules; now?: () => Date }): Promise<WebhookResult> {
  const now = (deps.now ?? (() => new Date()))();
  const creates = createsFromWebhook(body, deps.rules.maxWebhookCreates);
  const received = Array.isArray(body) ? body.length : arr(obj(body).transactions).length;
  if (!creates.length) return { received, creates: 0, stored: 0, duplicates: 0 };
  const r = await recent(deps.store);
  const fresh = creates.filter((c) => !r.signatures.has(c.signature) && !r.mints.has(c.mint));
  const stored = fresh.length ? await saveItems(deps.store, fresh.map((c) => launchItem(c, "helius-webhook", now))) : 0;
  return { received, creates: creates.length, stored, duplicates: creates.length - fresh.length };
}

/* ------------------------------------------------------------------ enrichment */

export function progressPct(realTokenReserves: bigint, complete: boolean): number {
  if (complete) return 100;
  if (realTokenReserves >= INITIAL_REAL_TOKEN_RESERVES) return 0;
  const sold = INITIAL_REAL_TOKEN_RESERVES - realTokenReserves;
  return Math.round(Number((sold * 10_000n) / INITIAL_REAL_TOKEN_RESERVES)) / 100;
}

export function evaluateRules(e: Omit<Enrichment, "rules">, rules: GenesisRules): Enrichment["rules"] {
  const checks: Enrichment["rules"]["checks"] = [];
  const p = e.curve.progressPct;
  checks.push({ rule: "minCurveProgressPct", value: p, limit: rules.minCurveProgressPct, pass: p !== null && p >= rules.minCurveProgressPct });
  checks.push({ rule: "maxCurveProgressPct", value: p, limit: rules.maxCurveProgressPct, pass: p !== null && p <= rules.maxCurveProgressPct });
  const t = e.holders?.top10PctExcludingCurve ?? null;
  checks.push({ rule: "maxTop10HolderPct", value: t, limit: rules.maxTop10HolderPct, pass: t !== null && t <= rules.maxTop10HolderPct });
  const s = e.curve.realSolReserves;
  checks.push({ rule: "minRealSolReserves", value: s, limit: rules.minRealSolReserves, pass: s !== null && s >= rules.minRealSolReserves });
  if (rules.excludeCompleted) checks.push({ rule: "excludeCompleted", value: e.curve.complete, limit: true, pass: e.curve.complete === false });
  return { passed: checks.every((c) => c.pass), checks };
}

interface EnrichTarget {
  mint: string;
  associatedBondingCurve?: string | null;
  launchSignature?: string | null;
}

/** Reads curve + mint accounts in one getMultipleAccounts call, then holders per mint. Returns RPC calls used. */
export async function enrich(targets: EnrichTarget[], rpc: RpcClient, rules: GenesisRules): Promise<{ results: Enrichment[]; rpcCalls: number }> {
  if (!targets.length) return { results: [], rpcCalls: 0 };
  let rpcCalls = 0;
  const curves = targets.map((t) => bondingCurveAddress(t.mint));
  const accts: ({ owner: string; data: [string, string] } | null)[] = [];
  const all = [...curves, ...targets.map((t) => t.mint)];
  const batchErrors: string[] = [];
  for (let i = 0; i < all.length; i += 100) {
    rpcCalls++;
    try {
      const r = await rpc.call<{ value: ({ owner: string; data: [string, string] } | null)[] }>("getMultipleAccounts", [all.slice(i, i + 100), { encoding: "base64", commitment: "confirmed" }]);
      accts.push(...(r?.value ?? []));
    } catch (e) {
      batchErrors.push(`getMultipleAccounts: ${(e as Error).message}`);
      accts.push(...all.slice(i, i + 100).map(() => null));
    }
  }
  const results: Enrichment[] = [];
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i];
    const errors = [...batchErrors];
    const ca = accts[i];
    const ma = accts[targets.length + i];
    const curve: Enrichment["curve"] = { address: curves[i], found: false, complete: null, progressPct: null, realSolReserves: null, priceSol: null, marketCapSol: null, creator: null };
    if (ca && ca.owner === PUMP_PROGRAM) {
      const c = decodeBondingCurve(b64ToBytes(ca.data[0]));
      if (c) {
        const price = curvePrice(c);
        Object.assign(curve, {
          found: true,
          complete: c.complete,
          progressPct: progressPct(c.realTokenReserves, c.complete),
          realSolReserves: Number(c.realQuoteReserves) / 1e9,
          priceSol: price?.priceSol ?? null,
          marketCapSol: price?.marketCapSol ?? null,
          creator: c.creator,
        });
      }
    }
    let supply: Enrichment["supply"] = null;
    if (ma && (ma.owner === TOKEN_PROGRAM || ma.owner === TOKEN_2022_PROGRAM)) {
      const d = b64ToBytes(ma.data[0]);
      if (d.length >= 45) supply = { raw: u64At(d, 36).toString(), decimals: d[44] };
    }
    let holders: Enrichment["holders"] = null;
    rpcCalls++;
    try {
      const r = await rpc.call<{ value: { address: string; amount: string; uiAmount: number | null; decimals: number }[] }>("getTokenLargestAccounts", [t.mint, { commitment: "confirmed" }]);
      const total = supply ? Number(supply.raw) : null;
      const largest = (r?.value ?? []).slice(0, 20).map((a) => ({
        account: a.address,
        uiAmount: a.uiAmount ?? 0,
        pct: total ? Math.round((Number(a.amount) / total) * 10_000) / 100 : null,
        isCurve: !!t.associatedBondingCurve && a.address === t.associatedBondingCurve,
      }));
      const sum = (xs: typeof largest) => (total ? Math.round(xs.slice(0, 10).reduce((n, x) => n + (x.pct ?? 0), 0) * 100) / 100 : null);
      holders = {
        note: "Largest token accounts (not owners); one owner can hold several accounts. The bonding-curve account holds unsold supply.",
        top10Pct: sum(largest),
        top10PctExcludingCurve: t.associatedBondingCurve ? sum(largest.filter((x) => !x.isCurve)) : null,
        largest: largest.slice(0, 12),
      };
    } catch (e) {
      errors.push(`getTokenLargestAccounts: ${(e as Error).message}`);
    }
    const base = { mint: t.mint, launchSignature: t.launchSignature ?? null, curve, supply, holders, errors };
    results.push({ ...base, rules: evaluateRules(base, rules) });
  }
  return { results, rpcCalls };
}

export function updateItem(e: Enrichment, now: Date, via = "genesis-indexer"): ResearchItem {
  return {
    agent: AGENT,
    kind: "genesis.update",
    subject: e.mint,
    payload: { ...e, via, links: { pump: tokenUrl(e.mint), curve: `https://solscan.io/account/${e.curve.address}` } },
    source: "Solana RPC getMultipleAccounts + getTokenLargestAccounts (Pump bonding curve)",
    observedAt: now.toISOString(),
  };
}

/* ------------------------------------------------------------------ indexer (cron) */

export interface IndexerReport {
  signaturesSeen: number;
  newTransactions: number;
  creates: number;
  stored: number;
  enriched: number;
  passed: number;
  rpcCalls: number;
  coverage: string;
  errors: string[];
}

export async function runGenesisIndexer(deps: { rpc: RpcClient; store: ResearchStore; rules: GenesisRules; now?: () => Date }): Promise<IndexerReport> {
  const now = (deps.now ?? (() => new Date()))();
  const { rules, rpc, store } = deps;
  const report: IndexerReport = { signaturesSeen: 0, newTransactions: 0, creates: 0, stored: 0, enriched: 0, passed: 0, rpcCalls: 0, coverage: "", errors: [] };
  const r = await recent(store);

  // 1. New create transactions (the mint-authority PDA appears only in create instructions).
  const fresh: PumpCreate[] = [];
  if (rules.maxTransactionsPerRun > 0) {
    report.rpcCalls++;
    let sigs: { signature: string; err: unknown; blockTime: number | null }[] = [];
    try {
      sigs = await rpc.getSignaturesForAddress(PUMP_MINT_AUTHORITY, { limit: rules.signaturesPerRun });
    } catch (e) {
      report.errors.push(`getSignaturesForAddress: ${(e as Error).message}`);
    }
    report.signaturesSeen = sigs.length;
    const unseen = sigs.filter((s) => !s.err && !r.signatures.has(s.signature));
    const take = unseen.slice(0, rules.maxTransactionsPerRun);
    report.newTransactions = take.length;
    report.coverage =
      unseen.length > take.length
        ? `Sampled ${take.length} of ${unseen.length} new create transactions this run (cap maxTransactionsPerRun=${rules.maxTransactionsPerRun}); the rest are skipped, newest first.`
        : `All ${take.length} new create transactions seen this run were read.`;
    for (const s of take) {
      report.rpcCalls++;
      try {
        const tx = await rpc.getTransaction(s.signature);
        for (const c of createsFromRawTx(tx)) if (!r.mints.has(c.mint) && !fresh.some((f) => f.mint === c.mint)) fresh.push(c);
      } catch (e) {
        report.errors.push(`getTransaction ${s.signature.slice(0, 8)}…: ${(e as Error).message}`);
      }
    }
    report.creates = fresh.length;
    if (fresh.length) report.stored = await saveItems(store, fresh.map((c) => launchItem(c, "rpc-poll", now)));
  }

  // 2. Enrich launches that are old enough to have traded and not yet enriched (newest first).
  const nowSec = now.getTime() / 1000;
  const pool: (LaunchPayload | PumpCreate)[] = [...fresh, ...r.launches.map((l) => l.payload as LaunchPayload)];
  const eligible = pool
    .filter((p) => p && typeof p.mint === "string" && !r.enriched.has(p.mint))
    .filter((p) => {
      const t = p.blockTime ?? null;
      if (t === null) return false;
      const age = nowSec - t;
      return age >= rules.enrichAfterSeconds && age <= rules.maxAgeMinutes * 60;
    })
    .sort((a, b) => (b.blockTime ?? 0) - (a.blockTime ?? 0));
  const seen = new Set<string>();
  const targets = eligible.filter((p) => (seen.has(p.mint) ? false : (seen.add(p.mint), true))).slice(0, rules.maxEnrichPerRun);
  if (targets.length) {
    const { results, rpcCalls } = await enrich(
      targets.map((t) => ({ mint: t.mint, associatedBondingCurve: t.associatedBondingCurve, launchSignature: t.signature })),
      rpc,
      rules,
    );
    report.rpcCalls += rpcCalls;
    await saveItems(store, results.map((e) => updateItem(e, now)));
    report.enriched = results.length;
    report.passed = results.filter((x) => x.rules.passed).length;
  }
  return report;
}

/* ------------------------------------------------------------------ read side (API + chat tools) */

export interface LaunchView {
  mint: string;
  name: string | null;
  symbol: string | null;
  creator: string | null;
  launchedAt: string | null;
  launch: { source: string; observedAt: string; transaction: string | null };
  research: (Omit<Enrichment, "errors"> & { source: string; observedAt: string }) | null;
  pump: string;
}

export async function recentLaunches(store: ResearchStore, opts: { limit?: number; passedOnly?: boolean } = {}): Promise<LaunchView[]> {
  const r = await recent(store);
  const upd = new Map<string, ResearchItem>();
  for (const u of r.updates) if (!upd.has(u.subject)) upd.set(u.subject, u);
  const seen = new Set<string>();
  const out: LaunchView[] = [];
  for (const l of r.launches) {
    if (seen.has(l.subject)) continue;
    seen.add(l.subject);
    const p = obj(l.payload) as unknown as LaunchPayload;
    const u = upd.get(l.subject);
    const e = u ? (obj(u.payload) as unknown as Enrichment) : null;
    if (opts.passedOnly && !e?.rules?.passed) continue;
    out.push({
      mint: l.subject,
      name: str(p.name),
      symbol: str(p.symbol),
      creator: str(p.creator),
      launchedAt: str(p.launchedAt),
      launch: { source: l.source, observedAt: l.observedAt, transaction: str(p.links?.transaction) },
      research: e && u ? { mint: e.mint, launchSignature: e.launchSignature, curve: e.curve, supply: e.supply, holders: e.holders, rules: e.rules, source: u.source, observedAt: u.observedAt } : null,
      pump: tokenUrl(l.subject),
    });
    if (out.length >= (opts.limit ?? 20)) break;
  }
  return out;
}

/** Live read of one token: bonding curve, holders, and indexer market data. */
export async function inspectToken(
  mint: string,
  deps: { rpc: RpcClient; rules: GenesisRules; market?: (mint: string) => Promise<unknown>; now?: () => Date },
): Promise<{ mint: string; observedAt: string; onChain: Enrichment; market: unknown; sources: string[] }> {
  const now = (deps.now ?? (() => new Date()))();
  // Find the curve's associated token account from the largest accounts: it is owned by the curve PDA,
  // which we can't see without another call, so report holders with and without the largest account.
  const { results } = await enrich([{ mint }], deps.rpc, deps.rules);
  const onChain = results[0];
  if (onChain.holders && onChain.holders.top10PctExcludingCurve === null && onChain.curve.found && !onChain.curve.complete) {
    const xs = onChain.holders.largest;
    if (xs.length) {
      xs[0].isCurve = true; // on an active curve the curve's token account holds the unsold supply, the largest balance
      onChain.holders.top10PctExcludingCurve = Math.round(xs.slice(1, 11).reduce((n, x) => n + (x.pct ?? 0), 0) * 100) / 100;
      onChain.holders.note += " The largest account is assumed to be the curve's while the curve is active.";
      onChain.rules = evaluateRules(onChain, deps.rules);
    }
  }
  let market: unknown = null;
  const sources = ["Solana RPC (Pump bonding curve, getTokenLargestAccounts)"];
  if (deps.market) {
    try {
      market = await deps.market(mint);
      sources.push("DexScreener / Jupiter (via token lookup)");
    } catch (e) {
      market = { error: (e as Error).message };
    }
  }
  return { mint, observedAt: now.toISOString(), onChain, market, sources };
}

