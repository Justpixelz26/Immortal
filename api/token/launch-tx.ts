import { z } from "zod";
import { json, fail, limited, sameOrigin, readJson, run } from "../../lib/http.js";
import { isSolAddress } from "../../lib/wallet-auth.js";
import { assertPumpLaunch, serverEnv } from "../../lib/env.js";
import { verifyMetaQuery } from "../../lib/create/meta-sign.js";
import { buildCreateTransaction } from "../../lib/create/pump-build.js";

const Body = z.object({
  mint: z.string(),
  user: z.string(),
  network: z.enum(["mainnet", "devnet"]),
  name: z.string().trim().min(1).max(32),
  symbol: z.string().trim().min(1).max(10),
  uri: z.string().url().max(200),
  // A first buy doesn't fit in one legacy transaction alongside create_v2 (tested on devnet), so launches are create-only.
  initialBuySol: z.number().min(0).max(0, "A first buy at launch isn't supported yet. Launch first, then buy on Pump.fun.").default(0),
});

/**
 * POST /api/token/launch-tx — the unsigned Pump.fun create_v2 (+ optional first buy) transaction.
 * The browser co-signs with the mint keypair it generated and the user's wallet signs and pays.
 * Nothing is signed or sent here. Devnet by default; mainnet only when both gates are set.
 */
export async function POST(req: Request): Promise<Response> {
  return run(async () => {
    if (!sameOrigin(req)) return fail("Cross-site request refused.", 403);
    const limit = await limited(req, "launch-tx", 600, 20);
    if (limit) return limit;
    const raw = await readJson(req, 4_096);
    if (!raw.ok) return raw.res;
    const parsed = Body.safeParse(raw.value);
    if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Invalid request", 422);
    const b = parsed.data;
    if (!isSolAddress(b.mint) || !isSolAddress(b.user)) return fail("Invalid address.", 422);
    assertPumpLaunch(b.network);

    // The metadata URI must be one ContinuSI issued for exactly this mint, name and ticker.
    let uri: URL;
    try {
      uri = new URL(b.uri);
    } catch {
      return fail("Invalid metadata address.", 422);
    }
    const sealed = uri.pathname === `/api/meta/${b.mint}` ? verifyMetaQuery(b.mint, uri.searchParams) : null;
    if (!sealed || sealed.name !== b.name || sealed.symbol !== b.symbol || sealed.network !== b.network) return fail("The metadata address doesn't match this token.", 422);

    try {
      return json(await buildCreateTransaction({ rpc: serverEnv().rpc[b.network], ...b }));
    } catch (e) {
      return fail(`Could not prepare the launch transaction. ${(e as Error).message}`, 502);
    }
  });
}
