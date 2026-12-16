import { json, fail, limited, param, run } from "../../../lib/http.js";
import { getAgent, getSpend } from "../../../lib/db.js";
import { serverEnv } from "../../../lib/env.js";
import { estimateRuntime, getSolBalance, getSolUsd, type TreasuryReport } from "../../../lib/treasury.js";

/** Agents whose creator is proven on chain; only their declared treasury gets a runtime estimate. */
const PROVEN = new Set(["launched", "verified_creator"]);

/** GET /api/agents/:slug/treasury — live treasury balance, spend and a runtime estimate when honest. */
export async function GET(req: Request): Promise<Response> {
  return run(async () => {
    const rl = await limited(req, "treasury", 60, 20);
    if (rl) return rl;
    const slug = param(req, "/api/agents/:slug/treasury", "slug");
    if (!slug || !/^[a-z0-9-]{1,64}$/.test(slug)) return fail("Agent not found.", 404);
    const agent = await getAgent(slug);
    if (!agent) return fail("Agent not found.", 404);

    const e = serverEnv();
    const treasury = agent.treasuryWallet ?? null;
    const network = agent.tokenNetwork;
    const [balanceR, spendR, priceR] = await Promise.allSettled([
      treasury ? getSolBalance(treasury, e.rpc[network]) : Promise.resolve(null),
      getSpend(agent.slug),
      // Devnet SOL has no market value, so it is never priced.
      treasury && network === "mainnet" ? getSolUsd(fetch, e.jupiterKey) : Promise.resolve(null),
    ]);
    const balance = balanceR.status === "fulfilled" ? balanceR.value : null;
    const spend = spendR.status === "fulfilled" ? spendR.value : null;
    const price = priceR.status === "fulfilled" ? priceR.value : null;

    const report: TreasuryReport = {
      network,
      declared: !!treasury,
      treasury,
      balance,
      balanceError: treasury && balanceR.status === "rejected" ? `The Solana ${network} RPC did not answer, so the balance is unknown.` : null,
      price,
      spend,
      spendError: spendR.status === "rejected" ? "Inference spend could not be read from the registry." : null,
      runtime: !treasury
        ? { status: "insufficient", reason: "No treasury is declared." }
        : !agent.association || !PROVEN.has(agent.association)
          ? { status: "insufficient", reason: "Only agents whose creator is proven on chain get an estimate. This treasury address is declared, not proven." }
          : treasury !== agent.creatorWallet
            ? { status: "insufficient", reason: "The treasury is not the proven creator wallet, so control of it is not proven." }
            : network !== "mainnet"
              ? { status: "insufficient", reason: "Devnet SOL has no market value, so no runtime is estimated." }
              : estimateRuntime({ balanceSol: balance?.sol ?? null, solUsd: price?.usd ?? null, spend }),
      checkedAt: new Date().toISOString(),
    };
    // Short shared cache: each miss costs an RPC call and price lookups.
    return json(report, 200, { "cache-control": "public, max-age=30, s-maxage=30, stale-while-revalidate=60" });
  });
}
