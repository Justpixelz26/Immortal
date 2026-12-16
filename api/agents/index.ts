import { json, fail, limited, sameOrigin, readJson, run } from "../../lib/http.js";
import { listAgents } from "../../lib/db.js";
import { signingDomain } from "../../lib/wallet-auth.js";
import { publishAgent } from "../../lib/create/publish.js";
import { publishDeps } from "../../lib/deps.js";

const PRESERVATION = new Set(["none", "pending", "preserved", "mismatch"]);
const ASSOCIATION = new Set(["launched", "verified_creator", "community"]);

/** GET /api/agents?q=&preservation=&association=&limit=&offset= — published agents for Explore. */
export async function GET(req: Request): Promise<Response> {
  return run(async () => {
    const rl = await limited(req, "agents-list", 60, 60);
    if (rl) return rl;
    const q = new URL(req.url).searchParams;
    const query = (q.get("q") ?? "").trim().slice(0, 64) || null;
    const preservation = q.get("preservation");
    const association = q.get("association");
    if (preservation && !PRESERVATION.has(preservation)) return fail("Unknown preservation filter.");
    if (association && !ASSOCIATION.has(association)) return fail("Unknown association filter.");
    const limit = Math.min(100, Math.max(1, Number(q.get("limit")) || 60));
    const offset = Math.max(0, Number(q.get("offset")) || 0);
    const agents = await listAgents({ q: query, preservation, association, limit, offset });
    return json({ agents, limit, offset }, 200, { "cache-control": "public, max-age=15, s-maxage=15" });
  });
}

/** POST /api/agents — publish: wallet-signed, server-validated, on-chain association re-checked. */
export async function POST(req: Request): Promise<Response> {
  return run(async () => {
    if (!sameOrigin(req)) return fail("Cross-site request refused.", 403);
    const limit = await limited(req, "publish", 3600, 12);
    if (limit) return limit;
    const raw = await readJson(req, 400_000);
    if (!raw.ok) return raw.res;
    const domain = signingDomain(req);
    if (!domain) return fail("Wallet signing is not configured on this deployment (IMMORTAL_SITE_URL is missing).", 503);
    const r = await publishAgent(raw.value, publishDeps(req, domain));
    if (!r.ok) return json({ error: r.error, issues: r.issues, secrets: r.secrets }, r.status);
    return json({ agent: r.agent, association: r.association }, 201);
  });
}
