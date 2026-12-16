import { json, fail, limited, param, run } from "../../../lib/http.js";
import { readableNetwork, esplora, Upstream } from "../../../lib/btc/esplora.js";

/** GET /api/btc/tx/:txid?network= — whether a transaction is known to the network, and its confirmation. */
export async function GET(req: Request): Promise<Response> {
  return run(async () => {
    const txid = param(req, "/api/btc/tx/:txid", "txid") ?? "";
    const net = readableNetwork(new URL(req.url).searchParams.get("network"));
    if (!net) return fail("Unsupported network", 400);
    if (!/^[0-9a-f]{64}$/.test(txid)) return fail("Invalid transaction ID", 400);
    const rl = await limited(req, "btc-tx", 60, 60);
    if (rl) return rl;
    try {
      const r = await esplora(net, `/tx/${txid}/status`);
      if (r.status === 404 || r.status === 400) return json({ found: false, confirmed: false, blockHeight: null, blockTime: null });
      if (!r.ok) return fail(`Transaction lookup failed (${r.status})`, 502);
      const s = (await r.json()) as { confirmed?: boolean; block_height?: number; block_time?: number };
      return json({ found: true, confirmed: !!s.confirmed, blockHeight: s.block_height ?? null, blockTime: s.block_time ?? null });
    } catch (e) {
      return fail(e instanceof Upstream ? e.message : "Transaction lookup failed", 502);
    }
  });
}
