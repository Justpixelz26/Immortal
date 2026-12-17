import { json, limited, run } from "../lib/http.js";
import { getAgent } from "../lib/db.js";
import { serverEnv } from "../lib/env.js";
import { sealDna } from "../lib/resurrect.js";
import { FOUNDING_DNA } from "../lib/agents/founding.js";
import type { FoundingSlug } from "../lib/agents/config.js";

/**
 * GET /api/founders — the founding agents' exact DNA (what the owner publishes and later inscribes),
 * their fingerprints and current registry status. Read-only; publishing is still checked by
 * POST /api/agents, which only accepts these from FOUNDER_WALLET.
 */
export async function GET(req: Request): Promise<Response> {
  return run(async () => {
    const rl = await limited(req, "founders", 60, 60);
    if (rl) return rl;
    const owner = serverEnv().founderWallet;
    const agents = await Promise.all(
      (Object.keys(FOUNDING_DNA) as FoundingSlug[]).map(async (slug) => {
        const dna = FOUNDING_DNA[slug];
        const { fingerprint } = await sealDna(dna);
        const rec = await getAgent(slug).catch(() => null);
        return {
          slug,
          name: dna.name,
          symbol: dna.token.symbol,
          fingerprint,
          dna,
          published: !!rec,
          tokenMint: rec?.tokenMint ?? null,
          preservation: rec?.preservation ?? null,
        };
      }),
    );
    return json({ owner, agents }, 200, { "cache-control": "no-store" });
  });
}
