import { DEFAULT_ENDPOINTS, type BtcNetwork } from "../../lib/resurrect.js";
import { fail, limited, run } from "../../lib/http.js";
import { serverEnv } from "../../lib/env.js";

/**
 * GET /api/resurrect/fetch?network=signet&source=esplora&path=/tx/<txid>/hex (reading every network is allowed)
 *
 * A thin relay for browsers whose direct requests to public Bitcoin APIs are blocked (CORS,
 * extensions, networks). It forwards only three read-only paths to the configured hosts and
 * returns the upstream bytes untouched. The browser still parses and hashes everything itself:
 * the transaction must hash to the requested txid and the inscription script must be committed
 * to by the output it spends, so this relay cannot alter what is recovered without detection.
 */

const NETWORKS: BtcNetwork[] = ["mainnet", "signet", "testnet4"];
const MAX_BYTES = 2_000_000;

const PATHS: Record<"esplora" | "ord", RegExp> = {
  esplora: /^\/tx\/[0-9a-f]{64}\/(?:hex|raw|status)$/,
  ord: /^\/content\/[0-9a-f]{64}i\d{1,6}$/,
};

function upstreamBase(network: BtcNetwork, source: "esplora" | "ord"): string | null {
  const e = serverEnv();
  if (source === "ord") return network === "mainnet" ? (e.ordMainnet || DEFAULT_ENDPOINTS.mainnet.ord || null) : null;
  const base = e.esplora[network] || DEFAULT_ENDPOINTS[network].esplora;
  return /^https:\/\//.test(base) ? base.replace(/\/+$/, "") : null;
}

export async function GET(req: Request): Promise<Response> {
  return run(() => relay(req));
}

async function relay(req: Request): Promise<Response> {
  const q = new URL(req.url).searchParams;
  const network = q.get("network") as BtcNetwork;
  const source = q.get("source") === "ord" ? "ord" : q.get("source") === "esplora" ? "esplora" : null;
  const path = q.get("path") ?? "";
  if (!NETWORKS.includes(network)) return fail("Unsupported network.", 400);
  if (!source) return fail("Unsupported source.", 400);
  if (!PATHS[source].test(path)) return fail("This relay only forwards raw transactions, transaction status and inscription content.", 400);
  if ([...q.keys()].some((k) => !["network", "source", "path"].includes(k))) return fail("Unexpected parameters.", 400);

  const base = upstreamBase(network, source);
  if (!base) return fail(`No ${source === "ord" ? "ord server" : "Esplora API"} is configured for ${network}.`, 400);

  const rl = await limited(req, "resurrect-fetch", 60, 60);
  if (rl) return rl;

  const host = new URL(base).host;
  let upstream: Response;
  try {
    upstream = await fetch(`${base}${path}`, {
      headers: { accept: "*/*", "user-agent": "immortal-resurrect-relay" },
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(12_000),
    });
  } catch {
    return fail(`The relay could not reach ${host}.`, 502, { upstream: host });
  }

  const headers = new Headers({
    "content-type": source === "esplora" && !path.endsWith("/raw") ? "text/plain; charset=utf-8" : "application/octet-stream",
    "cache-control": upstream.ok && /\/(hex|raw)$/.test(path) ? "public, max-age=3600" : "no-store",
    "x-immortal-upstream": host,
    "x-content-type-options": "nosniff",
    "content-disposition": "attachment",
  });
  if (path.startsWith("/content/")) {
    const ct = upstream.headers.get("content-type");
    if (ct && ct.length < 120) headers.set("x-immortal-content-type", ct);
  }

  if (!upstream.ok) {
    return new Response(`${host} answered ${upstream.status}`, { status: upstream.status === 404 ? 404 : 502, headers });
  }

  // Read with a hard size cap.
  const reader = upstream.body?.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_BYTES) {
        await reader.cancel();
        return fail("Upstream response is larger than the relay allows.", 502, { upstream: host });
      }
      chunks.push(value);
    }
  }
  const body = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    body.set(c, o);
    o += c.length;
  }
  return new Response(body, { status: 200, headers });
}
