import { json, fail, limited, param, run } from "../../../lib/http.js";
import { isSolAddress } from "../../../lib/wallet-auth.js";
import { checkCreator } from "../../../lib/create/creator-check.js";
import { serverRpc, parseNetwork } from "../../../lib/create/server-rpc.js";

/** GET /api/token/:mint/creator?network=&wallet= — read-only creator check. Publishing re-runs it; this answer grants nothing. */
export async function GET(req: Request): Promise<Response> {
  return run(async () => {
    const mint = param(req, "/api/token/:mint/creator", "mint") ?? "";
    const q = new URL(req.url).searchParams;
    const network = parseNetwork(q.get("network"));
    const wallet = q.get("wallet");
    if (!network) return fail("Network must be mainnet or devnet.");
    if (!isSolAddress(mint)) return fail("That is not a valid Solana address.", 422);
    if (!isSolAddress(wallet)) return fail("Connect a wallet to check creator status.", 422);
    const limit = await limited(req, "token-creator", 60, 12);
    if (limit) return limit;
    try {
      return json(await checkCreator(mint, wallet, serverRpc(network)));
    } catch (e) {
      return fail(`Could not check the creator right now. ${(e as Error).message}`, 502);
    }
  });
}
