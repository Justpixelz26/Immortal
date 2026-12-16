import { json, fail, limited, param, run } from "../../../lib/http.js";
import { isSolAddress } from "../../../lib/wallet-auth.js";
import { getTokenInfo, TokenNotFound } from "../../../lib/token-info.js";
import { serverRpc, parseNetwork } from "../../../lib/create/server-rpc.js";
import { serverEnv } from "../../../lib/env.js";

/**
 * GET /api/token/:mint?network= — real token info for a Solana mint (read-only, any network).
 * - 400 only for input that can never be valid (bad network, malformed address).
 * - 200 with the TokenInfo (plus `available: true`) when a real source answered.
 * - 200 with `{ available: false, reason, message }` when the address is well formed but there is
 *   nothing to show: no mint on that network (`not_found`), or a test-network token whose sources
 *   could not be read (`test_network`). Nothing is estimated in either case.
 * - 502 when a mainnet source failed, so callers can offer a retry.
 */
export type TokenUnavailable = { available: false; reason: "not_found" | "test_network"; message: string; mint: string; network: string };

export async function GET(req: Request): Promise<Response> {
  return run(async () => {
    const mint = param(req, "/api/token/:mint", "mint") ?? "";
    const network = parseNetwork(new URL(req.url).searchParams.get("network"));
    if (!network) return fail("Network must be mainnet or devnet.");
    if (!isSolAddress(mint)) return fail("That is not a valid Solana address.", 400);
    const limit = await limited(req, "token-info", 60, 30);
    if (limit) return limit;
    const cache = { "cache-control": "public, max-age=30, s-maxage=60" };
    try {
      const info = await getTokenInfo(mint, network, { rpc: serverRpc(network), jupiterKey: serverEnv().jupiterKey || undefined });
      return json({ ...info, available: true }, 200, cache);
    } catch (e) {
      const unavailable = (reason: TokenUnavailable["reason"], message: string) =>
        json({ available: false, reason, message, mint, network } satisfies TokenUnavailable, 200, cache);
      if (e instanceof TokenNotFound) return unavailable("not_found", e.message);
      if (network === "devnet") return unavailable("test_network", "Test network token. Its data could not be read and it has no market.");
      return fail((e as Error).message, 502);
    }
  });
}
