import { json, fail, limited, param, run } from "../../../lib/http.js";
import { isSolAddress } from "../../../lib/wallet-auth.js";
import { networks } from "../../../lib/env.js";
import { verifyMetaQuery, publicOrigin } from "../../../lib/create/meta-sign.js";
import { launchedAgentByMint } from "../../../lib/create/launched-agent.js";
import { getAgent } from "../../../lib/db.js";

/**
 * GET /api/meta/:mint — Pump-compatible token metadata JSON. Served from the published agent once
 * it exists; before that (between launch and publish), from the server-sealed URI query.
 */
export async function GET(req: Request): Promise<Response> {
  return run(async () => {
    const rl = await limited(req, "meta-read", 60, 60);
    if (rl) return rl;
    const mint = (param(req, "/api/meta/:mint", "mint") ?? "").replace(/\.json$/, "");
    if (!isSolAddress(mint)) return fail("Not found", 404);
    const url = new URL(req.url);
    const origin = publicOrigin(req);
    const image = `${origin}/api/meta/${mint}/image`;
    const mainnetOk = networks().pump.network === "mainnet" && networks().pump.launchAllowed;

    const agent = await launchedAgentByMint(mint).catch(() => null);
    if (agent && (agent.tokenNetwork !== "mainnet" || mainnetOk)) {
      return json(
        {
          name: agent.tokenName ?? agent.name,
          symbol: agent.tokenSymbol ?? "",
          description: agent.summary,
          image: agent.hasAvatar ? image : undefined,
          showName: true,
          createdOn: origin,
          website: `${origin}/#/agent/${agent.slug}`,
        },
        200,
        { "cache-control": "public, max-age=300, s-maxage=3600" },
      );
    }

    const draft = verifyMetaQuery(mint, url.searchParams);
    if (!draft) return fail("Not found", 404);
    if (draft.network === "mainnet" && !mainnetOk) return fail("Mainnet metadata is disabled on this deployment.", 403);
    // Between launch and association: the sealed URI may name the published agent the coin is for.
    const forAgent = draft.slug ? await getAgent(draft.slug).catch(() => null) : null;
    if (forAgent) {
      return json(
        {
          name: draft.name,
          symbol: draft.symbol,
          description: forAgent.summary ?? "",
          image: forAgent.hasAvatar ? `${origin}/api/avatar/${encodeURIComponent(forAgent.slug)}` : undefined,
          showName: true,
          createdOn: origin,
          website: `${origin}/#/agent/${forAgent.slug}`,
        },
        200,
        { "cache-control": "public, max-age=300" },
      );
    }
    return json({ name: draft.name, symbol: draft.symbol, description: "", image, showName: true, createdOn: origin }, 200, { "cache-control": "public, max-age=30" });
  });
}
