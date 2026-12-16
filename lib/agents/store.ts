import "../server-only.js";
import { insertResearch, listResearch, DbUnavailable, type ResearchItem } from "../db.js";
import { serverEnv, dbConfigured } from "../env.js";

/**
 * Research-item storage for the founding agents (immortal.research_items through the
 * public.immortal_* RPCs). Every item must carry a source and the time it was observed; the
 * payload is capped (the table enforces 64 KiB) and trimmed honestly when too large.
 */

export const PAYLOAD_MAX_BYTES = 60_000;
export type { ResearchItem };

export interface ResearchStore {
  insert(items: ResearchItem[]): Promise<number>;
  list(agent: string, limit?: number, kind?: string | null): Promise<ResearchItem[]>;
  prune?(agent: string, olderThan: string): Promise<number>;
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/** Validates and normalises an item before it is written. Throws on missing provenance. */
export function checkItem(it: ResearchItem): ResearchItem {
  if (!/^[a-z0-9-]{2,48}$/.test(it.agent)) throw new Error(`research item: bad agent ${it.agent}`);
  if (!/^[a-z0-9_.:-]{2,64}$/.test(it.kind)) throw new Error(`research item: bad kind ${it.kind}`);
  if (!it.source || typeof it.source !== "string") throw new Error("research item: source is required");
  if (!it.observedAt || !ISO.test(it.observedAt) || Number.isNaN(Date.parse(it.observedAt))) throw new Error("research item: observedAt must be an ISO timestamp");
  const subject = clean(String(it.subject ?? ""), 200) || "unknown";
  let payload: unknown = it.payload ?? {};
  if (Buffer.byteLength(JSON.stringify(payload)) > PAYLOAD_MAX_BYTES) payload = trimPayload(payload);
  return { agent: it.agent, kind: it.kind, subject, payload, source: clean(it.source, 200), observedAt: new Date(it.observedAt).toISOString() };
}

/** Shrinks arrays in a payload until it fits, marking it truncated. */
export function trimPayload(p: unknown): unknown {
  let cur = JSON.parse(JSON.stringify(p)) as unknown;
  for (let i = 0; i < 12 && Buffer.byteLength(JSON.stringify(cur)) > PAYLOAD_MAX_BYTES; i++) cur = halveArrays(cur);
  if (Buffer.byteLength(JSON.stringify(cur)) > PAYLOAD_MAX_BYTES) return { truncated: true, note: "Payload was too large to store." };
  return cur && typeof cur === "object" && !Array.isArray(cur) ? { ...(cur as object), truncated: true } : { value: cur, truncated: true };
}
function halveArrays(v: unknown): unknown {
  if (Array.isArray(v)) return v.slice(0, Math.max(1, Math.floor(v.length / 2))).map(halveArrays);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, halveArrays(x)]));
  if (typeof v === "string" && v.length > 400) return v.slice(0, 400) + "…";
  return v;
}

/** Strips control characters and caps length. Third-party text (token names, tweets) is untrusted. */
export function clean(s: unknown, max = 300): string {
  if (typeof s !== "string") return "";
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "").replace(/\s+/g, " ").trim().slice(0, max);
}

async function pruneRpc(agent: string, olderThan: string): Promise<number> {
  const e = serverEnv();
  if (e.devStore) return 0; // the local dev store keeps everything
  if (!dbConfigured(e)) throw new DbUnavailable();
  const r = await fetch(`${e.supabaseUrl}/rest/v1/rpc/immortal_prune_research`, {
    method: "POST",
    headers: { apikey: e.supabaseAnon, authorization: `Bearer ${e.supabaseAnon}`, "content-type": "application/json" },
    body: JSON.stringify({ p_secret: e.serverSecret, p_agent: agent, p_older_than: olderThan }),
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error(`Registry error ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return Number(await r.json());
}

/** The real store (Supabase or the dev store). */
export const researchStore: ResearchStore = {
  insert: (items) => insertResearch(items.map(checkItem)),
  list: (agent, limit = 50, kind = null) => listResearch(agent, limit, kind),
  prune: pruneRpc,
};

/** Inserts in chunks of 500 (the RPC's limit). */
export async function saveItems(store: ResearchStore, items: ResearchItem[]): Promise<number> {
  let n = 0;
  const checked = items.map(checkItem);
  for (let i = 0; i < checked.length; i += 500) n += await store.insert(checked.slice(i, i + 500));
  return n;
}
