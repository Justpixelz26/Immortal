import { describe, it, expect, vi } from "vitest";
import { sealDna, sha256Hex, type AgentDNA } from "../../lib/resurrect.js";
import { publishAgent, defaultSlug, type PublishDeps } from "../../lib/create/publish.js";
import type { TokenInfo } from "../../lib/token-info.js";
import { key } from "./helpers.js";
import { readFileSync } from "node:fs";
import { FOUNDING_DNA } from "../../lib/agents/founding.js";

const MINT = key(1);
const WALLET = key(4);
const IMG = Buffer.from("RIFF0000WEBPVP8 fake-image-bytes");
const SIG = "5".repeat(88);
const isSolAddress = (s: string) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);

async function dna(over: (d: AgentDNA) => void = () => {}): Promise<AgentDNA> {
  const d: AgentDNA = {
    schemaVersion: "2.0",
    identityId: "0b8f5c3e-1d2a-4b6c-8e9f-a1b2c3d4e5f6",
    name: "Archivist",
    description: "Keeps the record.",
    purpose: "Knowledge archivist",
    personality: "Calm and exact.",
    instructions: "",
    knowledge: [],
    model: { preferred: "anthropic/claude-haiku-5.5", temperature: 0.6, maxOutputTokens: 700, minContextTokens: 8192 },
    image: { sha256: await sha256Hex(new Uint8Array(IMG)), mime: "image/webp" },
    createdAt: "2026-12-16T00:00:00.000Z",
    token: { chain: "solana", network: "mainnet", mode: "existing", mint: MINT, symbol: null },
    lineage: { version: 1, parent: null },
  };
  over(d);
  return d;
}
const newToken = (network: "devnet" | "mainnet" = "devnet", mint: string | null = MINT) => (x: AgentDNA) => {
  x.token = { chain: "solana", network, mode: "new", mint, symbol: "ARC" };
};

const info: TokenInfo = {
  mint: MINT, network: "mainnet", name: "Archive", symbol: "ARC", image: "https://i/a.png", decimals: 6, supply: "1", tokenProgram: "token-2022",
  priceUsd: 1, marketCapUsd: 1, liquidityUsd: 1, priceSol: null, marketCapSol: null, pump: null, dex: null, source: "dexscreener", sources: ["dexscreener"], fetchedAt: "",
};

function deps(over: Partial<PublishDeps> = {}): PublishDeps & { insert: ReturnType<typeof vi.fn>; verifySignature: ReturnType<typeof vi.fn> } {
  return {
    domain: "immortal.test", origin: "https://immortal.test", pumpNetwork: "devnet", pumpLaunchAllowed: true, isSolAddress,
    verifySignature: vi.fn(async () => "signed message"),
    tokenInfo: vi.fn(async () => info),
    checkCreator: vi.fn(async () => ({ association: "community" as const, reason: "Someone else made it.", evidence: null, onChainCreator: key(9) })),
    verifyLaunch: vi.fn(async () => ({ ok: true as const, name: "Archive", symbol: "ARC", uri: "u", blockTime: 1 })),
    insert: vi.fn(async (a) => ({ ...a, id: "1", createdAt: "" }) as never),
    ...over,
  } as PublishDeps & { insert: ReturnType<typeof vi.fn>; verifySignature: ReturnType<typeof vi.fn> };
}

const body = async (d?: AgentDNA, extra: Record<string, unknown> = {}) => ({
  dna: d ?? (await dna()), wallet: WALLET, nonce: "a".repeat(32), signature: SIG, avatar: { b64: IMG.toString("base64"), mime: "image/webp" }, ...extra,
});

describe("publishAgent (DNA v2)", () => {
  it("rejects a malformed request and unknown body fields", async () => {
    expect(await publishAgent({ dna: "nope" }, deps())).toMatchObject({ ok: false, status: 422 });
    expect(await publishAgent({ ...(await body()), fingerprint: "f".repeat(64) }, deps())).toMatchObject({ ok: false, status: 422 });
  });

  it("refuses legacy 1.0 DNA with a clear message", async () => {
    const r = await publishAgent(await body({ schemaVersion: "1.0", name: "x" } as unknown as AgentDNA), deps());
    expect(r).toMatchObject({ ok: false, status: 422, error: expect.stringMatching(/Legacy 1\.0/) });
  });

  it("rejects invalid DNA with precise issues", async () => {
    const d = await dna((x) => ((x.identityId = "nope"), (x.model.temperature = 3)));
    const r = await publishAgent(await body(d), deps());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issues?.map((i) => i.path)).toEqual(expect.arrayContaining(["identityId", "model.temperature"]));
  });

  it("blocks credentials found by scanSecrets", async () => {
    const d = await dna((x) => (x.knowledge = [{ title: "Setup", content: "key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123" }]));
    const r = await publishAgent(await body(d), deps());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.secrets?.[0]).toMatchObject({ path: "knowledge[0].content", kind: "Anthropic API key" });
  });

  it("rejects an image whose SHA-256 differs from the DNA, or that is not strict base64", async () => {
    const r = await publishAgent(await body(undefined, { avatar: { b64: Buffer.from("other").toString("base64"), mime: "image/webp" } }), deps());
    expect(r).toMatchObject({ ok: false, status: 422, error: expect.stringMatching(/SHA-256/) });
    const r2 = await publishAgent(await body(undefined, { avatar: { b64: "sk-ant-api03-abc", mime: "image/webp" } }), deps());
    expect(r2).toMatchObject({ ok: false, status: 422, error: expect.stringMatching(/base64/) });
  });

  it("signs over the server-computed fingerprint and the DNA's token", async () => {
    const d = await dna();
    const dep = deps();
    await publishAgent(await body(d), dep);
    const { fingerprint } = await sealDna(d);
    expect(dep.verifySignature).toHaveBeenCalledWith(expect.objectContaining({ fingerprint, purpose: "publish", domain: "immortal.test", token: { mint: MINT, network: "mainnet" } }));
  });

  it("rejects a bad wallet signature", async () => {
    const r = await publishAgent(await body(), deps({ verifySignature: async () => null }));
    expect(r).toMatchObject({ ok: false, status: 401 });
  });

  it("existing token: community unless the chain proves the creator; association record stored", async () => {
    const dep = deps();
    const r = await publishAgent(await body(), dep);
    expect(r.ok).toBe(true);
    const d = await dna();
    expect(dep.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        association: "community", tokenMint: MINT, tokenName: "Archive", tokenSymbol: "ARC", creatorWallet: WALLET, slug: defaultSlug(d), identityId: d.identityId,
        associationRecord: expect.objectContaining({ kind: "community", mint: MINT, wallet: WALLET, signature: SIG, message: "signed message", evidence: { type: "none" } }),
      }),
    );
    const creator = deps({ checkCreator: async () => ({ association: "verified_creator", reason: "", evidence: "pump_curve_creator", onChainCreator: WALLET }) });
    const r2 = await publishAgent(await body(), creator);
    expect(r2.ok && r2.association).toMatchObject({ kind: "verified_creator", evidence: { type: "pump_curve_creator" } });
  });

  it("new token without a mint publishes unassociated (association comes later)", async () => {
    const d = await dna(newToken("devnet", null));
    const dep = deps();
    const r = await publishAgent(await body(d), dep);
    expect(r.ok).toBe(true);
    expect(dep.verifySignature).toHaveBeenCalledWith(expect.objectContaining({ token: null }));
    expect(dep.insert).toHaveBeenCalledWith(expect.objectContaining({ tokenMint: null, association: null, associationRecord: null, tokenSymbol: "ARC" }));
    expect(dep.verifyLaunch).not.toHaveBeenCalled();
  });

  it("launched: the deployment's network, the mainnet gate, and an on-chain proof", async () => {
    const launched = await dna(newToken("devnet"));
    const mainnet = await dna(newToken("mainnet"));
    expect(await publishAgent(await body(mainnet, { launchSignature: SIG }), deps())).toMatchObject({ ok: false, error: expect.stringMatching(/use Solana devnet/) });
    expect(await publishAgent(await body(mainnet, { launchSignature: SIG }), deps({ pumpNetwork: "mainnet", pumpLaunchAllowed: false }))).toMatchObject({ ok: false, status: 403 });
    const failing = deps({ verifyLaunch: async () => ({ ok: false, reason: "The launch transaction failed on chain, so no token was created." }) });
    expect(await publishAgent(await body(launched, { launchSignature: SIG }), failing)).toMatchObject({ ok: false, error: expect.stringMatching(/failed on chain/) });
    const wrongSymbol = deps({ verifyLaunch: async () => ({ ok: true, name: "Other", symbol: "OTH", uri: "u", blockTime: 1 }) });
    expect(await publishAgent(await body(launched, { launchSignature: SIG }), wrongSymbol)).toMatchObject({ ok: false, error: expect.stringMatching(/symbol is OTH/) });
    const ok = deps();
    const r = await publishAgent(await body(launched, { launchSignature: SIG }), ok);
    expect(r.ok).toBe(true);
    expect(ok.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        association: "launched", launchSignature: SIG, tokenImage: `https://immortal.test/api/meta/${MINT}/image`,
        associationRecord: expect.objectContaining({ kind: "launched", evidence: { type: "launch_tx", signature: SIG } }),
      }),
    );
  });

  it("existing-token agents never carry a launch signature", async () => {
    expect(await publishAgent(await body(undefined, { launchSignature: SIG }), deps())).toMatchObject({ ok: false, error: expect.stringMatching(/Only launched/) });
  });

  it("refuses reserved slugs such as resurrect (H1)", async () => {
    const r = await publishAgent(await body(undefined, { slug: "resurrect" }), deps());
    expect(r).toMatchObject({ ok: false, status: 422, error: expect.stringMatching(/reserved/) });
  });

  it("launched: the token's metadata URI must have been issued here (L7)", async () => {
    const launched = await dna(newToken("devnet"));
    const r = await publishAgent(await body(launched, { launchSignature: SIG }), deps({ isImmortalMetaUri: () => false }));
    expect(r).toMatchObject({ ok: false, status: 422, error: expect.stringMatching(/not launched through ContinuSI/) });
  });

  it("maps duplicates to 409", async () => {
    const r = await publishAgent(await body(), deps({ insert: async () => { throw new Error("duplicate"); } }));
    expect(r).toMatchObject({ ok: false, status: 409 });
  });
});

describe("publishAgent: founding agents", () => {
  const OWNER = key(7);
  const emblem = (slug: string) => readFileSync(new URL(`../../dist/assets/${slug}.webp`, import.meta.url));
  const founderBody = (slug: "genesis" | "oracle" | "atlas", wallet = OWNER, d: AgentDNA = structuredClone(FOUNDING_DNA[slug])) => ({
    dna: d, wallet, nonce: "a".repeat(32), signature: SIG, avatar: { b64: emblem(slug).toString("base64"), mime: "image/webp" },
  });
  const mainnet = (over: Partial<PublishDeps> = {}) => deps({ pumpNetwork: "mainnet", pumpLaunchAllowed: true, founderWallet: OWNER, ...over });

  it("lets the owner's wallet publish Genesis under its own name with its exact DNA", async () => {
    const r = await publishAgent(founderBody("genesis"), mainnet());
    expect(r).toMatchObject({ ok: true });
    expect((r as { agent: { slug: string } }).agent.slug).toBe("genesis");
  });

  it("refuses any other wallet, and refuses everyone when no owner is configured", async () => {
    expect(await publishAgent(founderBody("oracle", WALLET), mainnet())).toMatchObject({ ok: false, status: 403 });
    expect(await publishAgent(founderBody("oracle"), mainnet({ founderWallet: null }))).toMatchObject({ ok: false, status: 403 });
  });

  it("refuses a changed founding DNA, and a founding identity under another name", async () => {
    const changed = structuredClone(FOUNDING_DNA.atlas);
    changed.instructions += " Also trade for me.";
    expect(await publishAgent(founderBody("atlas", OWNER, changed), mainnet())).toMatchObject({ ok: false, status: 403 });
    const copy = structuredClone(FOUNDING_DNA.genesis);
    copy.name = "Genesis Copy";
    expect(await publishAgent({ ...founderBody("genesis", WALLET, copy) }, mainnet())).toMatchObject({ ok: false, status: 403, error: expect.stringMatching(/founding agent/) });
  });
});
