import { fail, limited, param, run } from "../../../lib/http.js";
import { isSolAddress } from "../../../lib/wallet-auth.js";
import { getAvatar } from "../../../lib/db.js";
import { launchedAgentByMint } from "../../../lib/create/launched-agent.js";

/** GET /api/meta/:mint/image — the launched token's image: the agent's image, once the agent is published. */
export async function GET(req: Request): Promise<Response> {
  return run(async () => {
    const rl = await limited(req, "meta-image", 60, 60);
    if (rl) return rl;
    const mint = param(req, "/api/meta/:mint/image", "mint");
    if (!mint || !isSolAddress(mint)) return fail("Not found", 404);
    const agent = await launchedAgentByMint(mint);
    const av = agent ? await getAvatar(agent.slug) : null;
    if (!av) return fail("Not found", 404);
    return new Response(new Uint8Array(av.bytes), {
      headers: { "content-type": av.mime, "cache-control": "public, max-age=86400, immutable", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox" },
    });
  });
}
