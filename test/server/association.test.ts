import { describe, it, expect, vi } from "vitest";
import { associateToken, type AssociateDeps } from "../../lib/association.js";
import { reverifyPending, cronAuthorized } from "../../lib/cron.js";
import { sealDna, type AgentDNA } from "../../lib/resurrect.js";
import type { AgentRecord } from "../../lib/types.js";
import { key } from "../create/helpers.js";

const WALLET = key(4);
const MINT = key(5);
const SIG = "4".repeat(88);
const isSolAddress = (s: string) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);

async function agent(token: Partial<AgentDNA["token"]> = {}, over: Partial<AgentRecord> = {}): Promise<AgentRecord> {
  const dna: AgentDNA = {
    schemaVersion: "2.0", identityId: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d", name: "Genesis", description: "", purpose: "Launch research", personality: "", instructions: "",
    knowledge: [], model: { preferred: "anthropic/claude-haiku-5.5", temperature: 0.5, maxOutputTokens: 700, minContextTokens: 8192 }, createdAt: "2026-12-16T00:00:00Z",
    token: { chain: "solana", network: "devnet", mode: "new", mint: null, symbol: "GEN", ...token }, lineage: { version: 1, parent: null },
  };
  const s = await sealDna(dna);
  return {
    id: "1", slug: "genesis-1a2b3c4d", identityId: dna.identityId, name: "Genesis", summary: "", fingerprint: s.fingerprint, dnaVersion: "2.0", hasAvatar: true, avatarSha256: null,
    tokenMint: null, tokenNetwork: "devnet", tokenName: null, tokenSymbol: "GEN", tokenImage: null, association: null, creatorWallet: WALLET, launchSignature: null,
    btcNetwork: null, inscriptionId: null, revealTxid: null, commitTxid: null, preservation: "none", blockHeight: null, inscribedAt: null, verifiedAt: null,
    treasuryWallet: null, chatEnabled: true, createdAt: "", dnaCanonical: s.canonical, ...over,
  };
}

function deps(a: AgentRecord, over: Partial<AssociateDeps> = {}) {
  return {
    domain: "immortal.test", origin: "https://immortal.test", pumpNetwork: "devnet", pumpLaunchAllowed: true, isSolAddress,
    getAgent: async () => a,
    verifySignature: vi.fn(async () => ({ ok: true, message: "signed association" })),
    verifyLaunch: vi.fn(async () => ({ ok: true as const, name: "Genesis", symbol: "GEN", uri: "u", blockTime: 1 })),
    isImmortalMetaUri: () => true,
    checkCreator: vi.fn(async () => ({ association: "verified_creator" as const, reason: "", evidence: "mint_deployer" as const, onChainCreator: WALLET })),
    tokenInfo: vi.fn(async () => ({ name: "Genesis", symbol: "GEN", image: null }) as never),
    insert: vi.fn(async (rec, token) => ({ association: rec, agent: { ...a, tokenMint: rec.mint, association: rec.kind, ...token } })),
    ...over,
  } as AssociateDeps & { verifySignature: ReturnType<typeof vi.fn>; insert: ReturnType<typeof vi.fn>; verifyLaunch: ReturnType<typeof vi.fn> };
}
const launched = { wallet: WALLET, mint: MINT, network: "devnet", kind: "launched", evidence: { type: "launch_tx", signature: SIG }, nonce: "b".repeat(32), signature: SIG };

describe("associateToken", () => {
  it("launched: verifies the launch on chain, then the signature, then stores the record", async () => {
    const a = await agent();
    const d = deps(a);
    const r = await associateToken(a.slug, launched, d);
    expect(r.ok).toBe(true);
    expect(d.verifyLaunch).toHaveBeenCalledWith(SIG, MINT, WALLET, "devnet");
    expect(d.verifySignature).toHaveBeenCalledWith(expect.objectContaining({ fingerprint: a.fingerprint, mint: MINT, kind: "launched", evidence: launched.evidence }));
    expect(d.insert).toHaveBeenCalledWith(
      expect.objectContaining({ agentSlug: a.slug, fingerprint: a.fingerprint, kind: "launched", message: "signed association" }),
      expect.objectContaining({ launchSignature: SIG, image: `https://immortal.test/api/meta/${MINT}/image` }),
    );
  });

  it("refuses: other wallet, already associated, mint differing from the DNA, wrong network, gate closed", async () => {
    const a = await agent();
    expect(await associateToken(a.slug, { ...launched, wallet: key(9) }, deps(a))).toMatchObject({ ok: false, status: 403 });
    expect(await associateToken(a.slug, launched, deps({ ...a, tokenMint: MINT }))).toMatchObject({ ok: false, status: 409 });
    const named = await agent({ mint: key(7) });
    expect(await associateToken(named.slug, launched, deps(named))).toMatchObject({ ok: false, error: expect.stringMatching(/not the one named/) });
    expect(await associateToken(a.slug, { ...launched, network: "mainnet" }, deps(a))).toMatchObject({ ok: false, status: 422 });
    const main = await agent({ network: "mainnet" });
    expect(await associateToken(main.slug, { ...launched, network: "mainnet" }, deps(main, { pumpNetwork: "mainnet", pumpLaunchAllowed: false }))).toMatchObject({ ok: false, status: 403 });
  });

  it("a bad signature stores nothing", async () => {
    const a = await agent();
    const d = deps(a, { verifySignature: vi.fn(async () => ({ ok: false, message: "" })) });
    expect(await associateToken(a.slug, launched, d)).toMatchObject({ ok: false, status: 401 });
    expect(d.insert).not.toHaveBeenCalled();
  });

  it("verified_creator: the claimed evidence must be what the chain proves", async () => {
    const a = await agent();
    const body = { ...launched, kind: "verified_creator", evidence: { type: "pump_curve_creator" } };
    expect(await associateToken(a.slug, body, deps(a))).toMatchObject({ ok: false, error: expect.stringMatching(/mint_deployer/) });
    expect(await associateToken(a.slug, { ...body, evidence: { type: "mint_deployer" } }, deps(a))).toMatchObject({ ok: true });
    const notCreator = deps(a, { checkCreator: vi.fn(async () => ({ association: "community" as const, reason: "No.", evidence: null, onChainCreator: key(8) })) });
    expect(await associateToken(a.slug, { ...body, evidence: { type: "mint_deployer" } }, notCreator)).toMatchObject({ ok: false, status: 403 });
  });

  it("existing-token agents are associated at publish, not here", async () => {
    const a = await agent({ mode: "existing", mint: MINT, symbol: null });
    expect(await associateToken(a.slug, launched, deps(a))).toMatchObject({ ok: false, error: expect.stringMatching(/when they are published/) });
  });
});

describe("cron helpers", () => {
  it("bearer check is exact and off without a secret", () => {
    const r = (h?: string) => new Request("https://x.test/api/cron/x", { headers: h ? { authorization: h } : {} });
    expect(cronAuthorized(r("Bearer s3cr3t-s3cr3t-s3cr3t-s3cr3t"), "s3cr3t-s3cr3t-s3cr3t-s3cr3t")).toBe(true);
    expect(cronAuthorized(r("Bearer s3cr3t"), "s3cr3t-s3cr3t-s3cr3t-s3cr3t")).toBe(false);
    expect(cronAuthorized(r(), "x")).toBe(false);
    expect(cronAuthorized(r("Bearer "), "")).toBe(false);
  });

  it("reverify-pending re-runs verification for each pending agent and reports outcomes", async () => {
    const a = await agent({}, { preservation: "pending", inscriptionId: `${"ab".repeat(32)}i0`, btcNetwork: "signet" });
    const bytes = new TextEncoder().encode(a.dnaCanonical!);
    const { verifyDnaBytes } = await import("../../lib/resurrect.js");
    const writes: unknown[] = [];
    const report = await reverifyPending({
      listPending: async () => [a],
      getAgent: async () => a,
      setPreservation: async (_s, p) => (writes.push(p), { ...a, ...p } as AgentRecord),
      retrieve: async (id) => ({
        retrieved: { inscriptionId: id, network: "signet", txid: "ab".repeat(32), contentType: "application/json", bytes, confirmed: true, blockHeight: 10, blockTime: "2026-12-16T00:00:00.000Z", sources: [], contentCommitted: true, warnings: [] },
        commitTxid: "cd".repeat(32),
      }),
      verifyBytes: (b, fp) => verifyDnaBytes(b, fp),
      tipHeight: async () => 12,
      deploymentNetwork: "signet",
    });
    expect(report).toMatchObject({ checked: 1, outcomes: [{ slug: a.slug, status: 200, outcome: "preserved" }] });
    expect(writes[0]).toMatchObject({ preservation: "preserved", blockHeight: 10 });
  });
});
