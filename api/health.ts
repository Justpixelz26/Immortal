import { json, run } from "../lib/http.js";
import { chatConfigured, dbConfigured, networks, readEnv, serverEnv, EnvError } from "../lib/env.js";

/**
 * GET /api/health — which integrations are configured on this deployment. Booleans and network
 * names only; never a secret, URL with a key, or value derived from one.
 */
export async function GET(_req: Request): Promise<Response> {
  return run(async () => {
    try {
      readEnv();
    } catch (e) {
      if (e instanceof EnvError) return json({ ok: false, config: e.problems.map((p) => p.split(":")[0]) }, 500);
      throw e;
    }
    const e = serverEnv();
    const n = networks();
    return json({
      ok: true,
      checkedAt: new Date().toISOString(),
      integrations: {
        registry: dbConfigured(e) ? (e.devStore ? "dev-store" : "supabase") : false,
        ai: chatConfigured(e) ? (e.aiKey ? "gateway-key" : "gateway-oidc") : false,
        solanaRpc: { mainnet: e.rpc.mainnet.includes("helius") ? "helius" : e.rpc.mainnet.includes("api.mainnet-beta.solana.com") ? "public" : "custom", devnet: e.rpc.devnet.includes("helius") ? "helius" : e.rpc.devnet.includes("api.devnet.solana.com") ? "public" : "custom" },
        jupiter: !!e.jupiterKey,
        bitcoin: { esplora: e.esplora[n.btc.network] ? "custom" : "mempool.space", ordMainnet: e.ordMainnet ? "custom" : "ordinals.com" },
        metadataSigning: !!e.serverSecret || e.devStore,
        walletSigning: !!e.siteUrl || !!e.vercelProductionHost || !e.production,
        cron: !!e.cronSecret,
        xProvider: e.xProvider || false,
      },
      networks: {
        pump: { network: n.pump.network, launches: n.pump.launchAllowed },
        bitcoin: { network: n.btc.network, inscriptions: n.btc.inscribeAllowed, mainnetReads: true },
      },
    });
  });
}
