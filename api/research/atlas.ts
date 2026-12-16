import { json, fail, run, limited, clientKey } from "../../lib/http.js";
import { atlasInvestigate } from "../../lib/agents/service.js";
import { listResearch } from "../../lib/agents/read.js";

/**
 * GET /api/research/atlas?wallet=<address> — Atlas wallet investigation (cached, rate-limited).
 * Without `wallet`: recent Atlas reports, like /api/research/:agent.
 */
export async function GET(req: Request): Promise<Response> {
  return run(async () => {
    const url = new URL(req.url);
    const wallet = (url.searchParams.get("wallet") ?? "").trim();
    if (!wallet) {
      const tooMany = await limited(req, "research-read", 60, 60);
      if (tooMany) return tooMany;
      const r = await listResearch("atlas", url.searchParams.get("kind"), url.searchParams.get("limit"));
      return r.ok ? json(r.body) : fail(r.error, r.status);
    }
    const r = await atlasInvestigate(wallet, clientKey(req));
    if (!r.ok) return fail(r.error, r.status);
    return json({
      agent: "atlas",
      kind: "atlas.report",
      cached: r.cached,
      source: "Helius Wallet API (balances, transfers, identity, funded-by)",
      observedAt: r.observedAt,
      report: r.report,
    });
  });
}
