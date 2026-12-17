import "./server-only.js";
import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { serverEnv as readServerEnv, dbConfigured } from "./env.js";
import type { AgentRecord, AssociationRecord, SpendSummary, SolNetwork, Association } from "./types.js";

/**
 * Data access. Production: Supabase RPC (public.immortal_* functions; tables are private).
 * Development without Supabase: IMMORTAL_DEV_STORE=1 uses .data/dev-store.json (never in production).
 */

const env = () => readServerEnv();

export class DbUnavailable extends Error {
  constructor() {
    super("The ContinuSI registry database is not configured on this deployment.");
  }
}

async function rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
  const e = env();
  if (!e.supabaseUrl || !e.supabaseAnon) throw new DbUnavailable();
  const r = await fetch(`${e.supabaseUrl}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: { apikey: e.supabaseAnon, authorization: `Bearer ${e.supabaseAnon}`, "content-type": "application/json" },
    body: JSON.stringify(args),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) {
    const t = await r.text();
    if (/duplicate key|unique/i.test(t)) throw new Error("duplicate");
    throw new Error(`Registry error ${r.status}: ${t.slice(0, 200)}`);
  }
  // Functions that return void answer 204 / an empty body.
  const text = await r.text();
  return (text ? JSON.parse(text) : null) as T;
}

/* ------------------------------------------------------------- dev store */
type DevRow = AgentRecord & { dnaCanonical: string; avatarB64?: string | null; avatarMime?: string | null; published: boolean };
type DevDb = { associations?: (AssociationRecord & { id: string; createdAt: string; verifiedAt: string })[]; research?: ResearchItem[]; agents: DevRow[]; nonces: { nonce: string; wallet: string; purpose: string; exp: number; used: boolean }[]; rate: Record<string, number>; log: { id?: number; slug: string; cost: number; at: number; status?: "reserved" | "settled" }[] };
const devPath = () => process.env.IMMORTAL_DEV_STORE_PATH || path.join(process.cwd(), ".data", "dev-store.json");
async function devLoad(): Promise<DevDb> {
  try {
    return JSON.parse(await fs.readFile(devPath(), "utf8"));
  } catch {
    return { agents: [], nonces: [], rate: {}, log: [], associations: [], research: [] };
  }
}
async function devSave(d: DevDb) {
  await fs.mkdir(path.dirname(devPath()), { recursive: true });
  await fs.writeFile(devPath(), JSON.stringify(d));
}
const strip = (r: DevRow): AgentRecord => {
  const { avatarB64, avatarMime, published, dnaCanonical, ...rest } = r;
  void avatarB64; void avatarMime; void published; void dnaCanonical;
  return rest;
};

/* ------------------------------------------------------------- API */

export interface ListFilter {
  q?: string | null;
  preservation?: string | null;
  association?: string | null;
  limit?: number;
  offset?: number;
}

export async function listAgents(f: ListFilter = {}): Promise<AgentRecord[]> {
  if (!dbConfigured()) throw new DbUnavailable();
  if (env().devStore) {
    const d = await devLoad();
    const q = f.q?.toLowerCase();
    return d.agents
      .filter((a) => a.published)
      .filter((a) => !q || a.name.toLowerCase().includes(q) || (a.tokenSymbol ?? "").toLowerCase().includes(q) || (!!a.tokenMint && a.tokenMint === f.q) || a.slug.includes(q))
      .filter((a) => !f.preservation || a.preservation === f.preservation)
      .filter((a) => !f.association || a.association === f.association)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(f.offset ?? 0, (f.offset ?? 0) + (f.limit ?? 60))
      .map(strip);
  }
  return rpc<AgentRecord[]>("immortal_list_agents", {
    p_query: f.q || null,
    p_preservation: f.preservation || null,
    p_association: f.association || null,
    p_limit: f.limit ?? 60,
    p_offset: f.offset ?? 0,
  });
}

export async function getAgent(slug: string): Promise<AgentRecord | null> {
  if (!dbConfigured()) throw new DbUnavailable();
  if (env().devStore) {
    const a = (await devLoad()).agents.find((x) => x.slug === slug && x.published);
    return a ? { ...strip(a), dnaCanonical: a.dnaCanonical } : null;
  }
  return rpc<AgentRecord | null>("immortal_get_agent", { p_slug: slug });
}

export async function getAvatar(slug: string): Promise<{ mime: string; bytes: Buffer } | null> {
  if (!dbConfigured()) throw new DbUnavailable();
  if (env().devStore) {
    const a = (await devLoad()).agents.find((x) => x.slug === slug);
    return a?.avatarB64 && a.avatarMime ? { mime: a.avatarMime, bytes: Buffer.from(a.avatarB64, "base64") } : null;
  }
  const rows = await rpc<{ mime: string; data_b64: string }[]>("immortal_get_avatar", { p_slug: slug });
  return rows[0] ? { mime: rows[0].mime, bytes: Buffer.from(rows[0].data_b64, "base64") } : null;
}

export async function getSpend(slug: string): Promise<SpendSummary> {
  if (env().devStore) {
    const d = await devLoad();
    const l = d.agents.some((a) => a.slug === slug && a.published) ? d.log.filter((x) => x.slug === slug) : [];
    const cut = Date.now() - 30 * 864e5;
    return { messages: l.length, costUsd: l.reduce((n, x) => n + x.cost, 0), last30dUsd: l.filter((x) => x.at > cut).reduce((n, x) => n + x.cost, 0), since: l[0] ? new Date(l[0].at).toISOString() : null };
  }
  const s = await rpc<SpendSummary>("immortal_agent_spend", { p_slug: slug });
  return { ...s, costUsd: Number(s.costUsd), last30dUsd: Number(s.last30dUsd) };
}

export interface NewAgent {
  slug: string;
  identityId: string;
  name: string;
  summary: string;
  dnaCanonical: string;
  fingerprint: string;
  dnaVersion: string;
  avatarB64?: string | null;
  avatarMime?: string | null;
  avatarSha256?: string | null;
  tokenMint: string | null;
  tokenNetwork: SolNetwork;
  tokenName?: string | null;
  tokenSymbol?: string | null;
  tokenImage?: string | null;
  association: Association | null;
  creatorWallet: string;
  launchSignature?: string | null;
  treasuryWallet?: string | null;
  /** Wallet-signed association proven at publish time, stored atomically with the agent. */
  associationRecord?: AssociationRecord | null;
}

export async function insertAgent(a: NewAgent): Promise<AgentRecord> {
  if (!dbConfigured()) throw new DbUnavailable();
  if (env().devStore) {
    const d = await devLoad();
    if (d.agents.some((x) => x.slug === a.slug || x.fingerprint === a.fingerprint || (!!x.identityId && x.identityId === a.identityId))) throw new Error("duplicate");
    const row: DevRow = {
      id: randomUUID(), slug: a.slug, identityId: a.identityId, name: a.name, summary: a.summary, fingerprint: a.fingerprint, dnaVersion: a.dnaVersion,
      hasAvatar: !!a.avatarB64, avatarSha256: a.avatarSha256 ?? null, tokenMint: a.tokenMint, tokenNetwork: a.tokenNetwork,
      tokenName: a.tokenName ?? null, tokenSymbol: a.tokenSymbol ?? null, tokenImage: a.tokenImage ?? null, association: a.association,
      creatorWallet: a.creatorWallet, launchSignature: a.launchSignature ?? null, btcNetwork: null, inscriptionId: null, revealTxid: null,
      commitTxid: null, preservation: "none", blockHeight: null, inscribedAt: null, verifiedAt: null, treasuryWallet: a.treasuryWallet ?? null,
      chatEnabled: true, createdAt: new Date().toISOString(), dnaCanonical: a.dnaCanonical, avatarB64: a.avatarB64 ?? null, avatarMime: a.avatarMime ?? null, published: true,
    };
    d.agents.push(row);
    if (a.associationRecord) (d.associations ??= []).push({ ...a.associationRecord, id: randomUUID(), createdAt: row.createdAt, verifiedAt: row.createdAt });
    await devSave(d);
    return strip(row);
  }
  return rpc<AgentRecord>("immortal_insert_agent", { p_secret: env().serverSecret, p: a });
}

export interface PreservationUpdate {
  btcNetwork?: string;
  inscriptionId?: string;
  revealTxid?: string;
  commitTxid?: string | null;
  preservation?: "none" | "pending" | "preserved" | "mismatch";
  blockHeight?: number | null;
  inscribedAt?: string | null;
}

export async function setPreservation(slug: string, p: PreservationUpdate): Promise<AgentRecord> {
  if (!dbConfigured()) throw new DbUnavailable();
  if (env().devStore) {
    const d = await devLoad();
    const a = d.agents.find((x) => x.slug === slug);
    if (!a) throw new Error("not found");
    // Keys present are written as given (null clears), mirroring immortal_set_preservation.
    Object.assign(a, Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined)));
    if (p.preservation === "preserved") a.verifiedAt = new Date().toISOString();
    else if (p.preservation === "mismatch" || p.preservation === "none" || p.preservation === "pending") {
      a.verifiedAt = null;
      if (p.blockHeight === undefined) a.blockHeight = null;
      if (p.inscribedAt === undefined) a.inscribedAt = null;
    }
    await devSave(d);
    return strip(a);
  }
  return rpc<AgentRecord>("immortal_set_preservation", { p_secret: env().serverSecret, p_slug: slug, p });
}

export async function issueNonce(nonce: string, wallet: string, purpose: string) {
  if (env().devStore) {
    const d = await devLoad();
    d.nonces = d.nonces.filter((n) => n.exp > Date.now() - 36e5);
    d.nonces.push({ nonce, wallet, purpose, exp: Date.now() + 6e5, used: false });
    return devSave(d);
  }
  await rpc("immortal_issue_nonce", { p_secret: env().serverSecret, p_nonce: nonce, p_wallet: wallet, p_purpose: purpose });
}

export async function consumeNonce(nonce: string, wallet: string, purpose: string): Promise<boolean> {
  if (env().devStore) {
    const d = await devLoad();
    const n = d.nonces.find((x) => x.nonce === nonce && x.wallet === wallet && x.purpose === purpose && !x.used && x.exp > Date.now());
    if (!n) return false;
    n.used = true;
    await devSave(d);
    return true;
  }
  return rpc<boolean>("immortal_consume_nonce", { p_secret: env().serverSecret, p_nonce: nonce, p_wallet: wallet, p_purpose: purpose });
}

/** Returns true when the hit is within the limit. Fails closed when the registry is unreachable; throws DbUnavailable when it is not configured. */
export async function rateHit(bucket: string, windowSeconds: number, limit: number): Promise<boolean> {
  if (env().devStore) {
    const d = await devLoad();
    const key = `${bucket}:${Math.floor(Date.now() / 1000 / windowSeconds)}`;
    d.rate[key] = (d.rate[key] ?? 0) + 1;
    await devSave(d);
    return d.rate[key] <= limit;
  }
  if (!dbConfigured()) throw new DbUnavailable();
  try {
    return await rpc<boolean>("immortal_rate_hit", { p_secret: env().serverSecret, p_bucket: bucket, p_window_seconds: windowSeconds, p_limit: limit });
  } catch (e) {
    if (e instanceof DbUnavailable) throw e;
    return false;
  }
}

/** Records one settled inference call. Always recorded by slug (agent or not); throws on failure. */
export async function logInference(slug: string, model: string, inTok: number, outTok: number, cost: number): Promise<void> {
  if (!slug) throw new Error("logInference: slug required");
  if (env().devStore) {
    const d = await devLoad();
    d.log.push({ id: nextId(d), slug, cost, at: Date.now(), status: "settled" });
    return devSave(d);
  }
  await rpc("immortal_log_inference", { p_secret: env().serverSecret, p_slug: slug, p_model: model, p_in: inTok, p_out: outTok, p_cost: cost });
}

const nextId = (d: DevDb) => d.log.reduce((n, x) => Math.max(n, x.id ?? 0), 0) + 1;
const startOfUtcDay = () => {
  const s = new Date();
  s.setUTCHours(0, 0, 0, 0);
  return s.getTime();
};

/**
 * Atomically reserves the worst-case cost of one call against the daily budget.
 * Returns the reservation id, or null when the reservation would exceed the budget. Throws when
 * the registry cannot be reached (callers fail closed).
 */
export async function reserveInference(slug: string, model: string, worstCaseUsd: number, budgetUsd: number): Promise<number | null> {
  if (!slug) throw new Error("reserveInference: slug required");
  if (!(worstCaseUsd >= 0) || !Number.isFinite(budgetUsd)) throw new Error("reserveInference: invalid amounts");
  if (env().devStore) {
    const d = await devLoad();
    const spent = d.log.filter((x) => x.at >= startOfUtcDay()).reduce((n, x) => n + x.cost, 0);
    if (spent + worstCaseUsd > budgetUsd) return null;
    const id = nextId(d);
    d.log.push({ id, slug, cost: worstCaseUsd, at: Date.now(), status: "reserved" });
    await devSave(d);
    return id;
  }
  const id = await rpc<number | null>("immortal_reserve_inference", { p_secret: env().serverSecret, p_slug: slug, p_model: model, p_cost: worstCaseUsd, p_budget: budgetUsd });
  return id === null || id === undefined ? null : Number(id);
}

/** Replaces a reservation with the real usage. Throws when the reservation does not exist. */
export async function settleInference(id: number, inTok: number, outTok: number, cost: number): Promise<void> {
  if (env().devStore) {
    const d = await devLoad();
    const row = d.log.find((x) => x.id === id && x.status === "reserved");
    if (!row) throw new Error(`reservation ${id} not found`);
    row.cost = cost;
    row.status = "settled";
    return devSave(d);
  }
  await rpc("immortal_settle_inference", { p_secret: env().serverSecret, p_id: id, p_in: inTok, p_out: outTok, p_cost: cost });
}

/** Everything spent today, all slugs, reservations included at their worst case. */
export async function spendToday(): Promise<number> {
  if (env().devStore) {
    return (await devLoad()).log.filter((x) => x.at >= startOfUtcDay()).reduce((n, x) => n + x.cost, 0);
  }
  return Number(await rpc<number>("immortal_spend_today", { p_secret: env().serverSecret }));
}

/* ------------------------------------------------------------- v2: associations */

/** Agents whose preservation is pending (re-verified by the reverify-pending cron job). */
export async function listPendingPreservation(limit = 25): Promise<AgentRecord[]> {
  if (!dbConfigured()) throw new DbUnavailable();
  if (env().devStore) {
    return (await devLoad()).agents.filter((a) => a.published && a.preservation === "pending" && a.inscriptionId).slice(0, limit).map(strip);
  }
  return rpc<AgentRecord[]>("immortal_list_pending", { p_secret: env().serverSecret, p_limit: limit });
}

/**
 * Stores a verified association and sets the agent's token fields. Only called after the
 * signature and on-chain evidence were checked on the server.
 */
export async function insertAssociation(a: AssociationRecord, token: { name: string | null; symbol: string | null; image: string | null; launchSignature: string | null }): Promise<{ association: AssociationRecord; agent: AgentRecord }> {
  if (!dbConfigured()) throw new DbUnavailable();
  if (env().devStore) {
    const d = await devLoad();
    d.associations ??= [];
    const agent = d.agents.find((x) => x.slug === a.agentSlug);
    if (!agent) throw new Error("not found");
    if (d.associations.some((x) => x.fingerprint === a.fingerprint && x.mint === a.mint && x.network === a.network)) throw new Error("duplicate");
    const row = { ...a, id: randomUUID(), createdAt: new Date().toISOString(), verifiedAt: new Date().toISOString() };
    d.associations.push(row);
    Object.assign(agent, {
      tokenMint: a.mint, tokenNetwork: a.network, association: a.kind,
      tokenName: token.name, tokenSymbol: token.symbol, tokenImage: token.image, launchSignature: token.launchSignature,
    });
    await devSave(d);
    return { association: row, agent: strip(agent) };
  }
  return rpc<{ association: AssociationRecord; agent: AgentRecord }>("immortal_insert_association", {
    p_secret: env().serverSecret,
    p: { ...a, tokenName: token.name, tokenSymbol: token.symbol, tokenImage: token.image, launchSignature: token.launchSignature },
  });
}

/** Public association records for an agent (each carries the signed message, so anyone can re-verify). */
export async function listAssociations(slug: string): Promise<AssociationRecord[]> {
  if (!dbConfigured()) throw new DbUnavailable();
  if (env().devStore) return ((await devLoad()).associations ?? []).filter((x) => x.agentSlug === slug);
  return rpc<AssociationRecord[]>("immortal_list_associations", { p_slug: slug });
}

/* ------------------------------------------------------------- research items (later phases) */

export interface ResearchItem {
  id?: number;
  agent: "genesis" | "oracle" | "atlas" | string;
  kind: string;
  subject: string;
  payload: unknown;
  source: string;
  observedAt: string;
  createdAt?: string;
}

export async function insertResearch(items: ResearchItem[]): Promise<number> {
  if (!dbConfigured()) throw new DbUnavailable();
  if (!items.length) return 0;
  if (env().devStore) {
    const d = await devLoad();
    d.research ??= [];
    for (const it of items) d.research.push({ ...it, id: d.research.length + 1, createdAt: new Date().toISOString() });
    await devSave(d);
    return items.length;
  }
  return Number(await rpc<number>("immortal_insert_research", { p_secret: env().serverSecret, p_items: items }));
}

export async function listResearch(agent: string, limit = 50, kind?: string | null): Promise<ResearchItem[]> {
  if (!dbConfigured()) throw new DbUnavailable();
  if (env().devStore) {
    return ((await devLoad()).research ?? [])
      .filter((r) => r.agent === agent && (!kind || r.kind === kind))
      .sort((a, b) => b.observedAt.localeCompare(a.observedAt))
      .slice(0, limit);
  }
  return rpc<ResearchItem[]>("immortal_list_research", { p_agent: agent, p_kind: kind ?? null, p_limit: limit });
}

/** The published agent with exactly this DNA fingerprint, if any. */
export async function getAgentByFingerprint(fingerprint: string): Promise<AgentRecord | null> {
  if (!dbConfigured()) throw new DbUnavailable();
  if (!/^[0-9a-f]{64}$/.test(fingerprint)) return null;
  if (env().devStore) {
    const a = (await devLoad()).agents.find((x) => x.fingerprint === fingerprint && x.published);
    return a ? strip(a) : null;
  }
  return rpc<AgentRecord | null>("immortal_get_agent_by_fingerprint", { p_fingerprint: fingerprint });
}
