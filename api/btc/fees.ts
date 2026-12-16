import { json, fail, limited, run } from "../../lib/http.js";
import { readableNetwork, esplora, Upstream } from "../../lib/btc/esplora.js";

/** GET /api/btc/fees?network= — recommended fee rates (sat/vB) from the network's Esplora. */
export async function GET(req: Request): Promise<Response> {
  return run(async () => {
    const net = readableNetwork(new URL(req.url).searchParams.get("network"));
    if (!net) return fail("Unsupported network", 400);
    const rl = await limited(req, "btc-fees", 60, 30);
    if (rl) return rl;
    try {
      const r = await esplora(net, "/v1/fees/recommended");
      if (!r.ok) return fail(`Fee estimate unavailable (${r.status})`, 502);
      const d = (await r.json()) as Record<string, unknown>;
      const n = (k: string) => (typeof d[k] === "number" && Number.isFinite(d[k]) ? (d[k] as number) : null);
      const out = { fastestFee: n("fastestFee"), halfHourFee: n("halfHourFee"), hourFee: n("hourFee"), economyFee: n("economyFee"), minimumFee: n("minimumFee") };
      if (out.halfHourFee === null) return fail("Fee estimate unavailable", 502);
      return json(out);
    } catch (e) {
      return fail(e instanceof Upstream ? e.message : "Fee estimate unavailable", 502);
    }
  });
}
