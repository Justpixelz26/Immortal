import { json, fail, limited, param, run } from "../../../lib/http.js";
import { readableNetwork, esplora, Upstream } from "../../../lib/btc/esplora.js";

/** GET /api/btc/utxo/:address?network= — unspent outputs, used to find the commit funding output. */
export async function GET(req: Request): Promise<Response> {
  return run(async () => {
    const address = param(req, "/api/btc/utxo/:address", "address") ?? "";
    const net = readableNetwork(new URL(req.url).searchParams.get("network"));
    if (!net) return fail("Unsupported network", 400);
    if (!/^(bc1|tb1)[02-9ac-hj-np-z]{8,87}$/.test(address)) return fail("Invalid address", 400);
    if ((net === "mainnet") !== address.startsWith("bc1")) return fail("Address is for another network", 400);
    const rl = await limited(req, "btc-utxo", 60, 60);
    if (rl) return rl;
    try {
      const r = await esplora(net, `/address/${address}/utxo`);
      if (!r.ok) return fail(`Address lookup failed (${r.status})`, 502);
      const list = (await r.json()) as { txid: string; vout: number; value: number; status?: { confirmed?: boolean } }[];
      return json((Array.isArray(list) ? list : []).slice(0, 50).map((u) => ({ txid: u.txid, vout: u.vout, value: u.value, status: { confirmed: !!u.status?.confirmed } })));
    } catch (e) {
      return fail(e instanceof Upstream ? e.message : "Address lookup failed", 502);
    }
  });
}
