import { timingSafeEqual, createHash } from "node:crypto";
import { json, fail, run, readBody, BodyTooLarge } from "../../lib/http.js";
import { serverEnv, dbConfigured } from "../../lib/env.js";
import { genesisRules } from "../../lib/agents/config.js";
import { ingestWebhook } from "../../lib/agents/genesis.js";
import { researchStore } from "../../lib/agents/store.js";

/**
 * POST /api/webhooks/helius — Helius webhook (raw or enhanced) for Pump.fun launches.
 * Helius sends the webhook's authHeader value verbatim as the Authorization header; it must equal
 * HELIUS_WEBHOOK_AUTH. Work is parse + one registry write (no RPC), so the 200 returns well within
 * Helius's delivery timeout; enrichment happens later in the genesis-indexer cron job.
 * Parse problems still answer 200 (with counts) so Helius does not retry a payload it will resend unchanged.
 */
export const WEBHOOK_MAX_BYTES = 3_000_000;

export function webhookAuthorized(req: Request, secret: string): boolean {
  if (!secret) return false;
  const got = req.headers.get("authorization") ?? "";
  const a = createHash("sha256").update(got).digest();
  const b = createHash("sha256").update(secret).digest();
  const c = createHash("sha256").update(`Bearer ${secret}`).digest();
  return timingSafeEqual(a, b) || timingSafeEqual(a, c);
}

export async function POST(req: Request): Promise<Response> {
  return run(async () => {
    const e = serverEnv();
    if (!e.heliusWebhookAuth) return fail("The Helius webhook is not configured on this deployment (HELIUS_WEBHOOK_AUTH is missing).", 503);
    if (!webhookAuthorized(req, e.heliusWebhookAuth)) return fail("Unauthorized.", 401);
    if (!dbConfigured(e)) return fail("The ContinuSI registry is not configured on this deployment.", 503);
    let body: unknown;
    try {
      body = JSON.parse(await readBody(req, WEBHOOK_MAX_BYTES));
    } catch (err) {
      if (err instanceof BodyTooLarge) return fail("Payload is too large.", 413);
      return json({ ok: false, error: "Body must be JSON." }, 200);
    }
    const result = await ingestWebhook(body, { store: researchStore, rules: genesisRules() });
    return json({ ok: true, ...result });
  });
}
