import { z } from "zod";
import { json, fail, limited, sameOrigin, readJson, run } from "../../lib/http.js";
import { isSolAddress } from "../../lib/wallet-auth.js";
import { assertPumpLaunch, serverEnv } from "../../lib/env.js";
import { buildBuyTransaction } from "../../lib/create/pump-build.js";

const Body = z.object({
  mint: z.string(),
  user: z.string(),
  network: z.enum(["mainnet", "devnet"]),
  sol: z.number().gt(0, "Enter an amount above 0 SOL.").max(10, "A buy here is limited to 10 SOL."),
  slippagePct: z.number().min(0.5).max(5).default(3),
});

/**
 * POST /api/token/buy-tx — an unsigned Pump.fun bonding-curve buy, used for a creator's first buy
 * right after launch. The browser checks every instruction and the wallet signs and pays.
 * Nothing is signed or sent here; only the network this deployment launches on is allowed.
 */
export async function POST(req: Request): Promise<Response> {
  return run(async () => {
    if (!sameOrigin(req)) return fail("Cross-site request refused.", 403);
    const limit = await limited(req, "buy-tx", 600, 30);
    if (limit) return limit;
    const raw = await readJson(req, 2_048);
    if (!raw.ok) return raw.res;
    const parsed = Body.safeParse(raw.value);
    if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Invalid request", 422);
    const b = parsed.data;
    if (!isSolAddress(b.mint) || !isSolAddress(b.user)) return fail("Invalid address.", 422);
    assertPumpLaunch(b.network);
    try {
      return json(await buildBuyTransaction({ rpc: serverEnv().rpc[b.network], mint: b.mint, user: b.user, sol: b.sol, slippagePct: b.slippagePct }));
    } catch (e) {
      return fail(`Could not prepare the buy. ${(e as Error).message}`, 502);
    }
  });
}
