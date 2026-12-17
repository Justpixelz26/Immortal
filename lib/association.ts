/**
 * Association records: a creator-wallet-signed link between a DNA fingerprint and a Solana mint,
 * for agents whose mint was not known when they were published (docs/ARCHITECTURE.md).
 * {fingerprint, mint, network, kind, wallet, signature, evidence} + the exact signed message.
 * Pure orchestration with injected side effects; every claim is re-checked on chain.
 */
import { z } from "zod";
import { validateDna, type AgentDNA } from "./resurrect.js";
import type { AgentRecord, AssociationEvidence, AssociationRecord, SolNetwork } from "./types.js";
import type { CreatorCheck } from "./create/creator-check.js";
import type { LaunchProof } from "./create/launch-verify.js";
import type { TokenInfo } from "./token-info.js";

const B58 = /^[1-9A-HJ-NP-Za-km-z]+$/;
const SIG = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;

export const EvidenceSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("launch_tx"), signature: z.string().regex(SIG) }).strict(),
  z.object({ type: z.enum(["pump_curve_creator", "pump_fee_sharing_admin", "mint_deployer"]) }).strict(),
]);

export const AssociateBody = z
  .object({
    wallet: z.string().min(32).max(44).regex(B58),
    mint: z.string().min(32).max(44).regex(B58),
    network: z.enum(["mainnet", "devnet"]),
    kind: z.enum(["launched", "verified_creator"]),
    evidence: EvidenceSchema,
    nonce: z.string().regex(/^[0-9a-f]{32}$/),
    signature: z.string().regex(SIG),
  })
  .strict();

export interface AssociateDeps {
  domain: string;
  origin: string;
  pumpNetwork: SolNetwork;
  pumpLaunchAllowed: boolean;
  isSolAddress(s: string): boolean;
  getAgent(slug: string): Promise<AgentRecord | null>;
  verifySignature(p: {
    domain: string; wallet: string; fingerprint: string; mint: string; network: SolNetwork; kind: AssociationRecord["kind"]; evidence: AssociationEvidence; nonce: string; signatureB58: string;
  }): Promise<{ ok: boolean; message: string }>;
  verifyLaunch(signature: string, mint: string, wallet: string, network: SolNetwork): Promise<LaunchProof>;
  isImmortalMetaUri?(uri: string, mint: string, name: string, symbol: string, network: SolNetwork): boolean;
  checkCreator(mint: string, wallet: string, network: SolNetwork): Promise<CreatorCheck>;
  tokenInfo(mint: string, network: SolNetwork): Promise<TokenInfo>;
  insert(a: AssociationRecord, token: { name: string | null; symbol: string | null; image: string | null; launchSignature: string | null }): Promise<{ association: AssociationRecord; agent: AgentRecord }>;
}

export type AssociateResult = { ok: true; association: AssociationRecord; agent: AgentRecord } | { ok: false; status: number; error: string };
const no = (status: number, error: string): AssociateResult => ({ ok: false, status, error });

export async function associateToken(slug: string, raw: unknown, d: AssociateDeps): Promise<AssociateResult> {
  const p = AssociateBody.safeParse(raw);
  if (!p.success) {
    const i = p.error.issues[0];
    return no(422, `${i?.path.join(".") || "request"}: ${i?.message ?? "invalid"}`);
  }
  const b = p.data;
  if (!d.isSolAddress(b.wallet) || !d.isSolAddress(b.mint)) return no(422, "Invalid Solana address.");
  const agent = await d.getAgent(slug);
  if (!agent?.dnaCanonical) return no(404, "Agent not found.");
  if (agent.tokenMint) return no(409, `This agent is already associated with ${agent.tokenMint}.`);
  if (agent.creatorWallet !== b.wallet) return no(403, "Only the wallet that published this agent can associate its token.");
  let dna: AgentDNA;
  try {
    dna = JSON.parse(agent.dnaCanonical) as AgentDNA;
  } catch {
    return no(500, "Stored DNA is unreadable.");
  }
  if (validateDna(dna).length) return no(500, "Stored DNA is not valid v2 DNA.");
  if (dna.token.mode !== "new") return no(422, "Existing-token agents are associated when they are published.");
  if (dna.token.network !== b.network) return no(422, `This agent's DNA names Solana ${dna.token.network}.`);
  if (dna.token.mint && dna.token.mint !== b.mint) return no(422, "This mint is not the one named in the agent's DNA.");

  // On-chain evidence first (cheap to fail), then the signature (which consumes the nonce).
  let token: { name: string | null; symbol: string | null; image: string | null; launchSignature: string | null };
  try {
    if (b.kind === "launched") {
      if (b.evidence.type !== "launch_tx") return no(422, "A launched association needs the launch transaction as evidence.");
      if (b.network !== d.pumpNetwork) return no(422, `Launches on this deployment use Solana ${d.pumpNetwork}.`);
      if (!d.pumpLaunchAllowed) return no(403, "Mainnet launches are disabled on this deployment.");
      const proof = await d.verifyLaunch(b.evidence.signature, b.mint, b.wallet, b.network);
      if (!proof.ok) return no(422, proof.reason);
      if (d.isImmortalMetaUri && !d.isImmortalMetaUri(proof.uri, b.mint, proof.name, proof.symbol, b.network))
        return no(422, "This token was not launched through ContinuSI. Use verified_creator instead.");
      if (dna.token.symbol && proof.symbol !== dna.token.symbol) return no(422, `The launched token's symbol is ${proof.symbol}, but the DNA says ${dna.token.symbol}.`);
      token = { name: proof.name, symbol: proof.symbol, image: agent.hasAvatar ? `${d.origin}/api/meta/${b.mint}/image` : null, launchSignature: b.evidence.signature };
    } else {
      if (b.evidence.type === "launch_tx") return no(422, "Creator evidence must be an on-chain creator check.");
      const c = await d.checkCreator(b.mint, b.wallet, b.network);
      if (c.association !== "verified_creator") return no(403, `Your wallet could not be verified as this token's creator. ${c.reason}`);
      if (c.evidence !== b.evidence.type) return no(422, `The chain proves creator status by ${c.evidence}, not ${b.evidence.type}. Sign again.`);
      const info = await d.tokenInfo(b.mint, b.network);
      if (dna.token.symbol && info.symbol && info.symbol !== dna.token.symbol) return no(422, `This token's symbol is ${info.symbol}, but the DNA says ${dna.token.symbol}.`);
      token = { name: info.name, symbol: info.symbol, image: info.image, launchSignature: null };
    }
  } catch (e) {
    const m = (e as Error).message;
    if (/No Solana token mint/.test(m)) return no(404, m);
    return no(502, `Could not confirm the token on Solana right now. ${m}`);
  }

  const sig = await d.verifySignature({
    domain: d.domain, wallet: b.wallet, fingerprint: agent.fingerprint, mint: b.mint, network: b.network, kind: b.kind, evidence: b.evidence, nonce: b.nonce, signatureB58: b.signature,
  });
  if (!sig.ok) return no(401, "The wallet signature did not verify, or the nonce expired. Sign again.");

  const record: AssociationRecord = {
    agentSlug: agent.slug, fingerprint: agent.fingerprint, mint: b.mint, network: b.network, kind: b.kind, wallet: b.wallet, signature: b.signature, message: sig.message, evidence: b.evidence,
  };
  try {
    const out = await d.insert(record, token);
    return { ok: true, ...out };
  } catch (e) {
    if ((e as Error).message === "duplicate") return no(409, "This association already exists.");
    throw e;
  }
}
