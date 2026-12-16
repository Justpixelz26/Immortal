import { json, fail, limited, param, run } from "../../../lib/http.js";
import { getAgent } from "../../../lib/db.js";

/** GET /api/agents/:slug — the registry record, including the exact canonical DNA text. */
export async function GET(req: Request): Promise<Response> {
  return run(async () => {
    const slug = param(req, "/api/agents/:slug", "slug");
    if (!slug || !/^[a-z0-9-]{1,64}$/.test(slug)) return fail("Agent not found.", 404);
    const rl = await limited(req, "agent-get", 60, 60);
    if (rl) return rl;
    const agent = await getAgent(slug);
    if (!agent) return fail("Agent not found.", 404);
    return json({ agent }, 200, { "cache-control": "public, max-age=15, s-maxage=15" });
  });
}
