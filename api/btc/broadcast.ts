import { json, fail, limited, sameOrigin, readJson, run } from "../../lib/http.js";
import { envelopesFromTx, parseRawTx, verifyDnaBytes } from "../../lib/resurrect.js";
import { readableNetwork, esplora, Upstream, MAX_TX_HEX_CHARS } from "../../lib/btc/esplora.js";
import { assertBtcInscribe } from "../../lib/env.js";
import { getAgentByFingerprint } from "../../lib/db.js";

/**
 * POST /api/btc/broadcast { network, hex }
 * Forwards a signed reveal transaction to the network's Esplora. It is not a general relay: the body
 * must be a well-formed hex transaction, size-limited, whose inscriptions are all valid, canonical
 * ContinuSI DNA v2 (application/json, no credentials) of a published agent. Mainnet is gated by
 * IMMORTAL_BTC_NETWORK=mainnet AND BTC_MAINNET_ENABLED=true.
 */
export async function POST(req: Request): Promise<Response> {
  return run(async () => {
    if (!sameOrigin(req)) return fail("Cross-site request refused", 403);
    const rl = await limited(req, "btc-broadcast", 600, 12);
    if (rl) return rl;
    const raw = await readJson<{ network?: unknown; hex?: unknown } | null>(req, MAX_TX_HEX_CHARS + 1_000);
    if (!raw.ok) return raw.res;
    const body = raw.value && typeof raw.value === "object" ? raw.value : {};
    const net = readableNetwork(body.network);
    if (!net) return fail("Unsupported network", 400);
    assertBtcInscribe(net);
    const hex = typeof body.hex === "string" ? body.hex.trim().toLowerCase() : "";
    if (!hex || hex.length % 2 || !/^[0-9a-f]+$/.test(hex)) return fail("Transaction must be hex", 400);
    if (hex.length > MAX_TX_HEX_CHARS) return fail("Transaction is too large", 413);
    let envs: ReturnType<typeof envelopesFromTx>;
    try {
      envs = envelopesFromTx(parseRawTx(hex));
    } catch {
      return fail("Not a valid Bitcoin transaction", 400);
    }
    if (envs.length === 0) return fail("Only inscription reveal transactions can be broadcast here", 400);
    for (const env of envs) {
      if (!env.contentType || !/^application\/json\s*(;|$)/i.test(env.contentType) || env.contentEncoding)
        return fail("Only ContinuSI DNA inscriptions (application/json) can be broadcast here", 400);
      const v = await verifyDnaBytes(env.body);
      if (!v.ok) return fail("Only valid, canonical ContinuSI DNA (schemaVersion 2.0) can be broadcast here", 400);
      if (v.secrets.some((x) => x.severity === "block")) return fail("This DNA contains what looks like a credential, so it will not be broadcast", 400);
      if (!(await getAgentByFingerprint(v.fingerprint))) return fail("Publish this agent before inscribing it: its fingerprint is not in the registry", 400);
    }
    try {
      const r = await esplora(net, "/tx", { method: "POST", body: hex, headers: { "content-type": "text/plain" }, timeoutMs: 20_000 });
      const text = (await r.text()).trim();
      if (!r.ok) return fail(`The network rejected the transaction: ${text.slice(0, 300) || r.status}`, 422);
      if (!/^[0-9a-f]{64}$/.test(text)) return fail("Unexpected broadcast response", 502);
      return json({ txid: text });
    } catch (e) {
      return fail(e instanceof Upstream ? e.message : "Broadcast failed", 502);
    }
  });
}
