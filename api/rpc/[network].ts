import { json, fail, limited, sameOrigin, readJson, param, run } from "../../lib/http.js";
import { serverEnv, networks } from "../../lib/env.js";

/**
 * POST /api/rpc/:network — server-side Solana JSON-RPC proxy for the browser, so the Helius key
 * never leaves the server. Single requests only (no batches), an allowlist of the methods the
 * client needs, capped request and response sizes, and rate limits per client.
 * Sending or simulating transactions is allowed only on the deployment's launch network.
 */

export const READ_METHODS = new Set(["getLatestBlockhash", "getAccountInfo", "getBalance", "getSignatureStatuses", "getTokenAccountsByOwner"]);
export const SEND_METHODS = new Set(["sendTransaction", "simulateTransaction"]);
const MAX_REQUEST_BYTES = 8_192;
const MAX_RESPONSE_BYTES = 1_000_000;
/** A legacy/v0 transaction is at most 1232 bytes: 1644 base64 characters, ~1700 base58. */
const MAX_TX_CHARS = 1_800;
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export async function POST(req: Request): Promise<Response> {
  return run(async () => {
    if (!sameOrigin(req)) return fail("Cross-site request refused.", 403);
    const network = param(req, "/api/rpc/:network", "network");
    if (network !== "mainnet" && network !== "devnet") return fail("Network must be mainnet or devnet.", 404);

    const raw = await readJson<unknown>(req, MAX_REQUEST_BYTES);
    if (!raw.ok) return raw.res;
    const body = raw.value as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown } | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) return rpcError(null, -32600, "Batch requests are not supported.");
    const id = typeof body.id === "string" || typeof body.id === "number" ? body.id : null;
    const method = typeof body.method === "string" ? body.method : "";
    const params = body.params === undefined ? [] : body.params;
    if (!Array.isArray(params) || params.length > 3) return rpcError(id, -32602, "Invalid params.");
    if (!READ_METHODS.has(method) && !SEND_METHODS.has(method)) return rpcError(id, -32601, `Method ${method || "(none)"} is not available through this proxy.`);

    if (SEND_METHODS.has(method)) {
      const n = networks().pump;
      if (network !== n.network || !n.launchAllowed) return rpcError(id, -32601, `Transactions can only be sent on Solana ${n.network} from this deployment.`);
      if (typeof params[0] !== "string" || params[0].length > MAX_TX_CHARS) return rpcError(id, -32602, "Transaction is missing or too large.");
      const rl = await limited(req, `rpc-send-${network}`, 600, 30);
      if (rl) return rl;
    } else {
      if (method === "getSignatureStatuses" && (!Array.isArray(params[0]) || params[0].length > 16)) return rpcError(id, -32602, "Up to 16 signatures per request.");
      if ((method === "getAccountInfo" || method === "getBalance" || method === "getTokenAccountsByOwner") && (typeof params[0] !== "string" || !B58.test(params[0])))
        return rpcError(id, -32602, "Invalid address.");
      const rl = await limited(req, `rpc-read-${network}`, 60, 120);
      if (rl) return rl;
    }

    const url = serverEnv().rpc[network];
    let upstream: Response;
    try {
      upstream = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: AbortSignal.timeout(15_000),
        redirect: "error",
      });
    } catch {
      return rpcError(id, -32000, `The Solana ${network} RPC did not answer.`, 502);
    }
    const text = await readCapped(upstream);
    if (text === null) return rpcError(id, -32000, "The RPC response was larger than this proxy allows.", 502);
    if (!upstream.ok && !text.trim().startsWith("{")) return rpcError(id, -32000, `The Solana ${network} RPC answered ${upstream.status}.`, 502);
    // Never echo upstream headers (they could carry provider details); body only.
    return new Response(text, { status: upstream.ok ? 200 : 502, headers: { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
  });
}

const rpcError = (id: string | number | null, code: number, message: string, status = 200) => json({ jsonrpc: "2.0", id, error: { code, message } }, status);

async function readCapped(r: Response): Promise<string | null> {
  const reader = r.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    buf.set(c, o);
    o += c.byteLength;
  }
  return new TextDecoder().decode(buf);
}
