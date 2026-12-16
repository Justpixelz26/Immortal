/**
 * Builds an Agent DNA v2 object from the approved create form. The result still has to pass
 * validateDna and be sealed (canonical bytes + fingerprint) before anything is published.
 */
import type { AgentDNA } from "../../packages/resurrect/src/dna.js";

export interface DraftForm {
  name: string;
  purpose: string;
  description?: string;
  personality?: string;
  instructions?: string;
  knowledge?: string;
  model?: string;
  mode: "new" | "existing";
  mint?: string | null;
  symbol?: string | null;
  network: "mainnet" | "devnet";
}

const uuid = () =>
  typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID()
    : "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) => (Number(c) ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (Number(c) / 4)))).toString(16));

export function buildDraftDna(f: DraftForm, opts: { identityId?: string; createdAt?: string } = {}): AgentDNA {
  const t = (s?: string | null) => (s ?? "").trim();
  const knowledge = t(f.knowledge) ? [{ title: "Public knowledge", content: t(f.knowledge) }] : [];
  return {
    schemaVersion: "2.0",
    identityId: opts.identityId ?? uuid(),
    name: t(f.name),
    description: t(f.description),
    purpose: t(f.purpose),
    personality: t(f.personality),
    instructions: t(f.instructions),
    knowledge,
    model: { preferred: t(f.model) || "Compatible language model", temperature: 0.6, maxOutputTokens: 700, minContextTokens: 8192 },
    createdAt: opts.createdAt ?? new Date().toISOString(),
    token: {
      chain: "solana",
      network: f.network,
      mode: f.mode,
      mint: f.mode === "existing" ? t(f.mint) || null : null,
      symbol: f.mode === "new" ? t(f.symbol) || null : null,
    },
    lineage: { version: 1, parent: null },
  };
}

/** A fixed example identity, used only for the clearly labeled "Try with example DNA" demonstration. */
export const EXAMPLE_DNA_V2: AgentDNA = {
  schemaVersion: "2.0",
  identityId: "6f1c2a4e-3b7d-4c9a-8e21-5d0b7a9c3f10",
  name: "Genesis",
  description: "An example research identity for demonstrating the Agent DNA lifecycle.",
  purpose: "Research agent",
  personality: "Curious, precise, and transparent about uncertainty.",
  instructions: "Explain research findings clearly. Flag unverified claims and ask for context when necessary.",
  knowledge: [],
  model: { preferred: "Compatible language model", temperature: 0.6, maxOutputTokens: 700, minContextTokens: 8192 },
  createdAt: "2026-12-16T00:00:00.000Z",
  token: { chain: "solana", network: "devnet", mode: "new", mint: null, symbol: "GENESIS" },
  lineage: { version: 1, parent: null },
};
