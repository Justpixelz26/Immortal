/**
 * Scheduled jobs, called by Supabase pg_cron + pg_net as POST /api/cron/<job> with
 * `Authorization: Bearer ${CRON_SECRET}` (Vercel Hobby crons are daily only).
 */
import "./server-only.js";
import { timingSafeEqual, createHash } from "node:crypto";
import { listPendingPreservation } from "./db.js";
import { verifyAgentInscription, type VerifyDeps } from "./verify.js";
import { RETENTION } from "./agents/config.js";
import type { ResearchStore } from "./agents/store.js";

export const CRON_JOBS = {
  "genesis-indexer": { every: "1 min", implemented: true },
  "oracle-snapshot": { every: "5 min", implemented: true },
  "reverify-pending": { every: "10 min", implemented: true },
  prune: { every: "1 hour", implemented: true },
} as const;
export type CronJob = keyof typeof CRON_JOBS;

/** Constant-time bearer check. False when CRON_SECRET is not configured. */
export function cronAuthorized(req: Request, secret: string): boolean {
  if (!secret) return false;
  const h = req.headers.get("authorization") ?? "";
  const m = /^Bearer (.+)$/.exec(h);
  if (!m) return false;
  const a = createHash("sha256").update(m[1]).digest();
  const b = createHash("sha256").update(secret).digest();
  return timingSafeEqual(a, b);
}

export interface ReverifyReport {
  checked: number;
  outcomes: { slug: string; inscriptionId: string | null; status: number; outcome: string | null; error: string | null }[];
}

/** Re-runs inscription verification for agents whose preservation is pending (confirmations may have arrived). */
export async function reverifyPending(deps: VerifyDeps & { listPending?: typeof listPendingPreservation }, limit = 10): Promise<ReverifyReport> {
  const pending = await (deps.listPending ?? listPendingPreservation)(limit);
  const outcomes: ReverifyReport["outcomes"] = [];
  for (const a of pending) {
    try {
      const r = await verifyAgentInscription(a.slug, {}, deps);
      outcomes.push({ slug: a.slug, inscriptionId: a.inscriptionId, status: r.status, outcome: r.body.outcome ?? null, error: r.body.error ?? null });
    } catch (e) {
      outcomes.push({ slug: a.slug, inscriptionId: a.inscriptionId, status: 500, outcome: null, error: (e as Error).message });
    }
  }
  return { checked: pending.length, outcomes };
}

/** Deletes research items older than each founding agent's retention (lib/agents/config.ts RETENTION). */
export async function pruneResearch(store: Pick<ResearchStore, "prune">): Promise<{ deleted: Record<string, number>; retention: typeof RETENTION; errors: string[] }> {
  const deleted: Record<string, number> = {};
  const errors: string[] = [];
  for (const [agent, interval] of Object.entries(RETENTION)) {
    try {
      deleted[agent] = store.prune ? await store.prune(agent, interval) : 0;
    } catch (e) {
      errors.push(`${agent}: ${(e as Error).message.slice(0, 200)}`);
    }
  }
  return { deleted, retention: RETENTION, errors };
}
