import "../server-only.js";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { serverEnv } from "../env.js";
import type { SolNetwork } from "../types.js";

/**
 * Token metadata URIs for Pump.fun launches. The on-chain `uri` must exist before the launch
 * transaction, but the agent is only published after the launch confirms. So the URI carries the
 * token's name/symbol in its query, sealed with a server HMAC: only ContinuSI can mint a valid one,
 * and once the agent is published the route serves the published record instead.
 */

export const META_URI_MAX = 200; // Pump.fun create_v2 limit

function key(): Buffer | null {
  const e = serverEnv();
  if (e.serverSecret) return createHash("sha256").update(`immortal-meta:${e.serverSecret}`).digest();
  if (e.devStore) return createHash("sha256").update("immortal-meta:dev-only").digest();
  return null;
}

export const metaSigningAvailable = () => key() !== null;

const payload = (mint: string, net: SolNetwork, name: string, symbol: string, slug?: string | null) =>
  `${mint}\n${net}\n${name}\n${symbol}` + (slug ? `\n${slug}` : "");

function mac(p: string): string | null {
  const k = key();
  return k ? createHmac("sha256", k).update(p).digest("base64url").slice(0, 22) : null;
}

/** `slug` (optional) names the published agent the coin is launched for, so the metadata can show its picture from the start. */
export function signedMetaUri(origin: string, mint: string, net: SolNetwork, name: string, symbol: string, slug?: string | null): string | null {
  const k = mac(payload(mint, net, name, symbol, slug));
  if (!k) return null;
  const q = new URLSearchParams({ n: name, s: symbol, net: net === "mainnet" ? "m" : "d", ...(slug ? { a: slug } : {}), k });
  return `${origin}/api/meta/${mint}?${q.toString()}`;
}

export function verifyMetaQuery(mint: string, q: URLSearchParams): { name: string; symbol: string; network: SolNetwork; slug: string | null } | null {
  const name = q.get("n") ?? "";
  const symbol = q.get("s") ?? "";
  const network: SolNetwork = q.get("net") === "m" ? "mainnet" : "devnet";
  const slug = q.get("a") || null;
  const given = q.get("k") ?? "";
  const want = mac(payload(mint, network, name, symbol, slug));
  if (!want || given.length !== want.length) return null;
  return timingSafeEqual(Buffer.from(given), Buffer.from(want)) ? { name, symbol, network, slug } : null;
}

/** Public origin for permanent URIs: the configured site URL, or the request origin in development. */
export function publicOrigin(req: Request): string {
  const site = serverEnv().siteUrl;
  if (site && !/localhost|127\.0\.0\.1|immortal\.example/.test(site)) return site.replace(/\/$/, "");
  return new URL(req.url).origin;
}
