import { json, fail, param, run } from "../../lib/http.js";
import { serverEnv, dbConfigured } from "../../lib/env.js";
import { CRON_JOBS, cronAuthorized, reverifyPending, pruneResearch, type CronJob } from "../../lib/cron.js";
import { verifyDeps } from "../../lib/deps.js";
import { runGenesisIndexer } from "../../lib/agents/genesis.js";
import { runOracleSnapshot } from "../../lib/agents/oracle.js";
import { genesisDeps } from "../../lib/agents/service.js";
import { researchStore } from "../../lib/agents/store.js";

/**
 * POST /api/cron/:job with `Authorization: Bearer ${CRON_SECRET}` (Supabase pg_cron + pg_net,
 * supabase/migrations/0004_cron.sql). GET is accepted for manual runs.
 */
async function handle(req: Request): Promise<Response> {
  return run(async () => {
    const e = serverEnv();
    const secret = e.cronSecret;
    if (!secret) return fail("Scheduled jobs are not configured on this deployment (CRON_SECRET is missing).", 503);
    if (!cronAuthorized(req, secret)) return fail("Unauthorized.", 401);
    const job = param(req, "/api/cron/:job", "job") ?? "";
    if (!(job in CRON_JOBS)) return fail(`Unknown job. Jobs: ${Object.keys(CRON_JOBS).join(", ")}.`, 404);
    if (!dbConfigured(e)) return fail("The ContinuSI registry is not configured on this deployment.", 503);
    const started = Date.now();
    switch (job as CronJob) {
      case "reverify-pending": {
        const report = await reverifyPending(verifyDeps());
        return json({ job, ok: true, ms: Date.now() - started, ...report });
      }
      case "genesis-indexer": {
        const d = genesisDeps();
        const report = await runGenesisIndexer({ rpc: d.rpc, store: d.store, rules: d.rules });
        return json({ job, ok: true, ms: Date.now() - started, rpc: e.heliusKey ? "helius" : "public", ...report });
      }
      case "oracle-snapshot": {
        const report = await runOracleSnapshot({ store: researchStore, twitterKey: e.twitterApiKey, socialQueries: e.oracleSocialQueriesPerRun });
        return json({ job, ok: report.sources.some((s) => s.ok), ms: Date.now() - started, ...report });
      }
      case "prune": {
        const report = await pruneResearch(researchStore);
        return json({ job, ok: report.errors.length === 0, ms: Date.now() - started, ...report });
      }
    }
  });
}

export const POST = handle;
export const GET = handle;
