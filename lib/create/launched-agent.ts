import "../server-only.js";
import { listAgents } from "../db.js";
import type { AgentRecord } from "../types.js";

/** The published agent that launched this mint through ContinuSI, if any. */
export async function launchedAgentByMint(mint: string): Promise<AgentRecord | null> {
  const rows = await listAgents({ q: mint, association: "launched", limit: 5 });
  return rows.find((a) => a.tokenMint === mint && a.association === "launched") ?? null;
}
