import "../server-only.js";
import { DEFAULT_ENDPOINTS, retrieveInscription } from "../resurrect.js";
import { serverEnv } from "../env.js";
import type { BtcNet } from "../types.js";

/** Upper bound for a standard transaction is 400k weight units; DNA is capped far below this. */
export const MAX_TX_HEX_CHARS = 800_000;

/** Networks this deployment may read (all of them: reading is never gated). */
export function readableNetwork(v: unknown): BtcNet | null {
  return v === "mainnet" || v === "signet" || v === "testnet4" ? v : null;
}

/** mempool.space-compatible Esplora base for a network (optionally overridden by BTC_ESPLORA_<NET>). */
export const esploraBase = (net: BtcNet) => (serverEnv().esplora[net] || DEFAULT_ENDPOINTS[net].esplora).replace(/\/+$/, "");

export class Upstream extends Error {}

export async function esplora(net: BtcNet, path: string, init?: RequestInit & { timeoutMs?: number }): Promise<Response> {
  const base = esploraBase(net);
  try {
    return await fetch(`${base}${path}`, { ...init, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(init?.timeoutMs ?? 12_000) });
  } catch {
    throw new Upstream(`Could not reach ${new URL(base).host}. Try again in a moment.`);
  }
}

/** Retrieves an inscription with the deployment's endpoints; the commit txid is the outpoint spent by the envelope's own input. */
export async function retrieveFromChain(id: string, net: BtcNet) {
  const timed: typeof fetch = (input, init) => fetch(input, { ...init, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15_000) });
  const ord = net === "mainnet" ? serverEnv().ordMainnet || undefined : undefined;
  const retrieved = await retrieveInscription(id, net, { endpoints: { esplora: esploraBase(net), ...(ord ? { ord } : {}) }, fetch: timed });
  return { retrieved, commitTxid: retrieved.commitTxid ?? null };
}

export async function tipHeight(net: BtcNet): Promise<number | null> {
  const r = await esplora(net, "/blocks/tip/height", { timeoutMs: 8_000 });
  if (!r.ok) return null;
  const n = Number((await r.text()).trim());
  return Number.isFinite(n) ? n : null;
}
