import "../server-only.js";
import { researchStore, type ResearchStore } from "./store.js";
import { FOUNDING_SLUGS, isFoundingSlug } from "./config.js";

export const KINDS: Record<string, string[]> = {
  genesis: ["genesis.launch", "genesis.update", "genesis.check"],
  oracle: ["oracle.snapshot", "oracle.narrative"],
  atlas: ["atlas.report"],
};

const DESCRIPTION: Record<string, string> = {
  genesis: "Pump.fun launches (mainnet, sampled under a credit budget) that reached at least 10 transactions and a $3,000 market cap, with on-chain research of each: bonding curve, activity, holder concentration.",
  oracle: "Market snapshots from GeckoTerminal and DexScreener (and X posts when configured) and narratives derived from them, with evidence.",
  atlas: "Wallet investigations from the Helius Wallet API. Transfer links are not proof of common ownership.",
};

/** Public read of recent research items. Validates the agent, kind and limit. */
export async function listResearch(
  agent: string,
  kind: string | null,
  limitRaw: string | null,
  store: ResearchStore = researchStore,
): Promise<{ ok: true; body: unknown } | { ok: false; status: number; error: string }> {
  if (!isFoundingSlug(agent)) return { ok: false, status: 404, error: `Unknown agent. Agents: ${FOUNDING_SLUGS.join(", ")}.` };
  if (kind && !KINDS[agent].includes(kind)) return { ok: false, status: 400, error: `Unknown kind. Kinds for ${agent}: ${KINDS[agent].join(", ")}.` };
  const n = limitRaw === null || limitRaw === "" ? 25 : Number(limitRaw);
  if (!Number.isInteger(n) || n < 1 || n > 100) return { ok: false, status: 400, error: "limit must be an integer from 1 to 100." };
  // Genesis's default feed is qualifying launches only (genesis.update); raw launches and failed checks stay available by kind.
  const items = await store.list(agent, n, kind || (agent === "genesis" ? "genesis.update" : null));
  return {
    ok: true,
    body: {
      agent,
      description: DESCRIPTION[agent],
      kind: kind || null,
      count: items.length,
      items: items.map((i) => ({ id: i.id, kind: i.kind, subject: i.subject, source: i.source, observedAt: i.observedAt, payload: i.payload })),
      note: "Each item is an observation from the named source at observedAt. Data is not financial advice.",
    },
  };
}
