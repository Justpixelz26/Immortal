import { sealDna, type AgentDNA } from "../../lib/resurrect.js";
import type { AgentRecord } from "../../lib/types.js";

export const SAMPLE_DNA: AgentDNA = {
  schemaVersion: "2.0",
  identityId: "6b1f9e2a-4c3d-4e5f-9a8b-7c6d5e4f3a2b",
  name: "Ferryman",
  description: "Patient, exact, a little dry. Speaks in short sentences — and sometimes in ünïcödé.",
  purpose: "Carries questions to the archive",
  personality: "Patient and exact.",
  instructions: "Never ask for keys or seed phrases.",
  knowledge: [{ title: "Long note", content: "x".repeat(3000) }],
  model: { preferred: "anthropic/claude-haiku-5.5", temperature: 0.4, maxOutputTokens: 800, minContextTokens: 8192 },
  createdAt: "2026-12-01T00:00:00.000Z",
  token: { chain: "solana", network: "devnet", mode: "existing", mint: "So11111111111111111111111111111111111111112", symbol: null },
  lineage: { version: 1, parent: null },
};

export async function sampleAgent(over: Partial<AgentRecord> = {}): Promise<AgentRecord> {
  const sealed = await sealDna(SAMPLE_DNA);
  return {
    id: "00000000-0000-0000-0000-000000000001", slug: "ferryman", identityId: SAMPLE_DNA.identityId, name: "Ferryman", summary: "", fingerprint: sealed.fingerprint,
    dnaVersion: "2.0", hasAvatar: false, avatarSha256: null, tokenMint: SAMPLE_DNA.token.mint, tokenNetwork: "devnet",
    tokenName: null, tokenSymbol: null, tokenImage: null, association: "community", creatorWallet: "So11111111111111111111111111111111111111112",
    launchSignature: null, btcNetwork: null, inscriptionId: null, revealTxid: null, commitTxid: null, preservation: "none",
    blockHeight: null, inscribedAt: null, verifiedAt: null, treasuryWallet: null, chatEnabled: true, createdAt: "2026-12-01T00:00:00.000Z",
    dnaCanonical: sealed.canonical, ...over,
  };
}
