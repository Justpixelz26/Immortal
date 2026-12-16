import { json, fail, limited, sameOrigin, readJson, param, run } from "../../../lib/http.js";
import { listAssociations } from "../../../lib/db.js";
import { signingDomain } from "../../../lib/wallet-auth.js";
import { associateToken } from "../../../lib/association.js";
import { associateDeps } from "../../../lib/deps.js";

const SLUG = /^[a-z0-9-]{1,64}$/;

/** GET /api/agents/:slug/associate — the agent's association records (each re-verifiable from its signed message). */
export async function GET(req: Request): Promise<Response> {
  return run(async () => {
    const slug = param(req, "/api/agents/:slug/associate", "slug");
    if (!slug || !SLUG.test(slug)) return fail("Agent not found.", 404);
    const rl = await limited(req, "associations", 60, 30);
    if (rl) return rl;
    return json({ associations: await listAssociations(slug) });
  });
}

/**
 * POST /api/agents/:slug/associate { wallet, mint, network, kind, evidence, nonce, signature }
 * Links a published "new token" agent to its mint once the mint exists. The creator wallet signs
 * the association message (from POST /api/auth/nonce with purpose "associate"); the server
 * re-checks the launch or creator evidence on chain before storing anything.
 */
export async function POST(req: Request): Promise<Response> {
  return run(async () => {
    if (!sameOrigin(req)) return fail("Cross-site request refused.", 403);
    const slug = param(req, "/api/agents/:slug/associate", "slug");
    if (!slug || !SLUG.test(slug)) return fail("Agent not found.", 404);
    const rl = await limited(req, "associate", 3600, 20);
    if (rl) return rl;
    const raw = await readJson(req, 4_096);
    if (!raw.ok) return raw.res;
    const domain = signingDomain(req);
    if (!domain) return fail("Wallet signing is not configured on this deployment (IMMORTAL_SITE_URL is missing).", 503);
    const r = await associateToken(slug, raw.value, associateDeps(req, domain));
    if (!r.ok) return fail(r.error, r.status);
    return json({ association: r.association, agent: r.agent }, 201);
  });
}
