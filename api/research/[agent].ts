import { json, fail, param, run, limited } from "../../lib/http.js";
import { listResearch } from "../../lib/agents/read.js";

/**
 * GET /api/research/:agent?kind=&limit= — recent research items of a founding agent
 * (genesis | oracle | atlas), newest observation first. Every item carries `source` and `observedAt`.
 */
export async function GET(req: Request): Promise<Response> {
  return run(async () => {
    const agent = param(req, "/api/research/:agent", "agent") ?? "";
    const tooMany = await limited(req, "research-read", 60, 60);
    if (tooMany) return tooMany;
    const url = new URL(req.url);
    const r = await listResearch(agent, url.searchParams.get("kind"), url.searchParams.get("limit"));
    if (!r.ok) return fail(r.error, r.status);
    return json(r.body, 200, { "cache-control": "public, max-age=0, s-maxage=30, stale-while-revalidate=60" });
  });
}
