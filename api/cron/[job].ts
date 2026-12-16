import { json, fail, param, run } from "../../lib/http.js";
import { serverEnv } from "../../lib/env.js";
import { CRON_JOBS, cronAuthorized, reverifyPending, type CronJob } from "../../lib/cron.js";
import { verifyDeps } from "../../lib/deps.js";

/** POST /api/cron/:job with `Authorization: Bearer ${CRON_SECRET}`. GET is accepted for manual runs. */
async function handle(req: Request): Promise<Response> {
  return run(async () => {
    const secret = serverEnv().cronSecret;
    if (!secret) return fail("Scheduled jobs are not configured on this deployment (CRON_SECRET is missing).", 503);
    if (!cronAuthorized(req, secret)) return fail("Unauthorized.", 401);
    const job = param(req, "/api/cron/:job", "job") ?? "";
    if (!(job in CRON_JOBS)) return fail(`Unknown job. Jobs: ${Object.keys(CRON_JOBS).join(", ")}.`, 404);
    const started = Date.now();
    switch (job as CronJob) {
      case "reverify-pending": {
        const report = await reverifyPending(verifyDeps());
        return json({ job, ok: true, ms: Date.now() - started, ...report });
      }
      default:
        return fail(`The ${job} job is not implemented yet. It runs no work and reports no data until its data adapter ships.`, 501, { job, implemented: false });
    }
  });
}

export const POST = handle;
export const GET = handle;
