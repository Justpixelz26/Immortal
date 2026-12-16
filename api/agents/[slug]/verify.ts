import { json, fail, limited, sameOrigin, readJson, param, run } from "../../../lib/http.js";
import { verifyAgentInscription } from "../../../lib/verify.js";
import { verifyDeps } from "../../../lib/deps.js";
import { DbUnavailable } from "../../../lib/db.js";

/**
 * POST /api/agents/:slug/verify { inscriptionId?, network? }
 * Re-reads an agent's inscription from Bitcoin and records only what the chain proves.
 * Anyone may trigger it: it only reads chain data and only matching bytes are ever attached.
 */
export async function POST(req: Request): Promise<Response> {
  return run(async () => {
    if (!sameOrigin(req)) return fail("Cross-site request refused", 403);
    const rl = await limited(req, "verify", 60, 12);
    if (rl) return rl;
    const slug = param(req, "/api/agents/:slug/verify", "slug");
    if (!slug || !/^[a-z0-9-]{1,80}$/.test(slug)) return fail("Agent not found", 404);
    const raw = await readJson<{ inscriptionId?: unknown; network?: unknown } | null>(req, 2_048);
    if (!raw.ok) return raw.res;
    const body = raw.value && typeof raw.value === "object" ? raw.value : {};
    try {
      const out = await verifyAgentInscription(slug, body, verifyDeps());
      return json(out.body, out.status);
    } catch (e) {
      if (e instanceof DbUnavailable) throw e;
      console.error("verify failed", e);
      return fail("Verification failed. Try again shortly.", 500);
    }
  });
}
