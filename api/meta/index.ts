import { z } from "zod";
import { json, fail, limited, sameOrigin, readJson, run } from "../../lib/http.js";
import { isSolAddress } from "../../lib/wallet-auth.js";
import { assertPumpLaunch } from "../../lib/env.js";
import { getAgent } from "../../lib/db.js";
import { signedMetaUri, metaSigningAvailable, publicOrigin, META_URI_MAX } from "../../lib/create/meta-sign.js";

const Body = z.object({
  mint: z.string(),
  network: z.enum(["mainnet", "devnet"]),
  name: z.string().trim().min(1).max(32),
  symbol: z.string().trim().min(1).max(10).regex(/^[A-Za-z0-9$._-]+$/, "Ticker may use letters, numbers and $ . _ -"),
  /** The published agent this coin is for: its picture and summary go into the metadata from the start. */
  slug: z.string().regex(/^[a-z0-9-]{3,48}$/).optional(),
});

/** POST /api/meta — issues the metadata URI a Pump.fun launch will point at (server-sealed). */
export async function POST(req: Request): Promise<Response> {
  return run(async () => {
    if (!sameOrigin(req)) return fail("Cross-site request refused.", 403);
    const limit = await limited(req, "meta-issue", 600, 20);
    if (limit) return limit;
    const raw = await readJson(req, 4_096);
    if (!raw.ok) return raw.res;
    const parsed = Body.safeParse(raw.value);
    if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Invalid request", 422);
    const b = parsed.data;
    if (!isSolAddress(b.mint)) return fail("Invalid mint address.", 422);
    assertPumpLaunch(b.network);
    if (!metaSigningAvailable()) return fail("Token metadata hosting is not configured on this deployment (IMMORTAL_SERVER_SECRET is missing).", 503);
    if (b.slug && !(await getAgent(b.slug).catch(() => null))) return fail("That agent is not published.", 404);
    const uri = signedMetaUri(publicOrigin(req), b.mint, b.network, b.name, b.symbol, b.slug ?? null);
    if (!uri) return fail("Token metadata hosting is not configured.", 503);
    if (uri.length > META_URI_MAX) return fail(`The metadata address would be ${uri.length} characters; Pump.fun allows ${META_URI_MAX}. Use a shorter token name.`, 422);
    return json({ uri });
  });
}
