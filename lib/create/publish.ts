/**
 * Publish an agent (DNA v2). Pure orchestration with injected side effects so every rule is
 * testable: the server recomputes everything it can and trusts nothing the browser asserts.
 *
 * Token association (docs/ARCHITECTURE.md):
 *  - token.mint null (mode "new", mint not known yet): published unassociated; the creator later
 *    posts a wallet-signed association record (POST /api/agents/:slug/associate).
 *  - mode "new" with a mint and a launch signature: the launch is verified on chain → "launched".
 *    Without a launch signature the agent is published unassociated, as above.
 *  - mode "existing": on-chain creator check → "verified_creator", otherwise "community".
 * When the DNA names its mint, the publish message includes the token line, so the publish
 * signature is also the creator's association record.
 */
import { z } from "zod";
import { foundingByIdentity, foundingBySlug } from "../agents/founding.js";
import { sealDna, validateDna, scanSecrets, sha256Hex, DNA_SCHEMA_VERSION, type AgentDNA, type DnaIssue, type SecretFinding } from "../resurrect.js";
import type { AgentRecord, AssociationEvidence, AssociationRecord, SolNetwork, Association } from "../types.js";
import type { NewAgent } from "../db.js";
import type { TokenInfo } from "../token-info.js";
import type { CreatorCheck } from "./creator-check.js";
import type { LaunchProof } from "./launch-verify.js";

export const AVATAR_MAX_BYTES = 120_000;
export const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/;

/**
 * Slugs that can never belong to a published agent: route words, and slugs the inference log
 * uses for non-agent spend ("resurrect"), so nobody can claim pooled spend as their own. The
 * founding agents' names are reserved until their real records exist.
 */
export const RESERVED_HANDLES = new Set([
  "resurrect", "agents", "agent", "api", "create", "dev", "docs", "explore", "admin", "about", "new", "edit", "settings",
  "login", "logout", "auth", "meta", "avatar", "token", "tokens", "btc", "bitcoin", "verify", "preserve", "treasury",
  "immortal", "system", "root", "null", "undefined", "unknown", "help", "support", "status", "chat", "static", "public",
  "health", "cron", "associate", "genesis", "oracle", "atlas", "how",
]);
export const isReservedHandle = (h: string) => RESERVED_HANDLES.has(h.toLowerCase());

export function slugify(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 38)
    .replace(/-+$/g, "");
}

/** Default slug: the name plus the start of the identityId, so names cannot be squatted. */
export const defaultSlug = (dna: Pick<AgentDNA, "name" | "identityId">) => `${slugify(dna.name) || "agent"}-${dna.identityId.slice(0, 8)}`;

const B58 = /^[1-9A-HJ-NP-Za-km-z]+$/;
export const PublishBody = z
  .object({
    dna: z.record(z.string(), z.unknown()),
    slug: z.string().regex(SLUG_RE, "Slug must be 3–48 lowercase letters, numbers or hyphens").optional(),
    wallet: z.string().min(32).max(44).regex(B58, "Invalid wallet"),
    nonce: z.string().regex(/^[0-9a-f]{32}$/, "Invalid nonce"),
    signature: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{64,90}$/, "Invalid signature"),
    avatar: z
      .object({ b64: z.string().max(Math.ceil((AVATAR_MAX_BYTES * 4) / 3) + 4), mime: z.enum(["image/webp", "image/png", "image/jpeg"]) })
      .nullable()
      .optional(),
    launchSignature: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{64,90}$/).nullable().optional(),
    /** Optional public Solana address that funds the agent's operation. Not identity, so not in the DNA. */
    treasury: z.string().min(32).max(44).regex(B58).nullable().optional(),
  })
  .strict();
export type PublishInput = z.infer<typeof PublishBody>;

export interface PublishDeps {
  domain: string;
  origin: string;
  pumpNetwork: SolNetwork;
  pumpLaunchAllowed: boolean;
  isSolAddress(s: string): boolean;
  /** Verifies the publish signature (and consumes the nonce). Returns the exact signed message, or null. */
  verifySignature(p: { wallet: string; nonce: string; purpose: string; fingerprint: string; token: { mint: string; network: SolNetwork } | null; domain: string; signatureB58: string }): Promise<string | null>;
  tokenInfo(mint: string, network: SolNetwork): Promise<TokenInfo>;
  checkCreator(mint: string, wallet: string, network: SolNetwork): Promise<CreatorCheck>;
  verifyLaunch(signature: string, mint: string, wallet: string, network: SolNetwork): Promise<LaunchProof>;
  /** True when a launch's on-chain metadata URI is one this deployment issued for exactly this token. */
  isImmortalMetaUri?(uri: string, mint: string, name: string, symbol: string, network: SolNetwork): boolean;
  insert(a: NewAgent): Promise<AgentRecord>;
  /** Owner wallet allowed to publish the founding agents under their own names. Unset: nobody can. */
  founderWallet?: string | null;
}

export type PublishResult =
  | { ok: true; agent: AgentRecord & { dnaCanonical: string }; association: AssociationRecord | null }
  | { ok: false; status: number; error: string; issues?: DnaIssue[]; secrets?: SecretFinding[] };

const bad = (status: number, error: string, extra: Partial<Extract<PublishResult, { ok: false }>> = {}): PublishResult => ({ ok: false, status, error, ...extra });

export async function publishAgent(raw: unknown, deps: PublishDeps): Promise<PublishResult> {
  const parsed = PublishBody.safeParse(raw);
  if (!parsed.success) {
    const i = parsed.error.issues[0];
    return bad(422, `${i?.path.join(".") || "request"}: ${i?.message ?? "invalid"}`);
  }
  const body = parsed.data;
  if (!deps.isSolAddress(body.wallet)) return bad(422, "wallet: not a Solana address");
  if (body.treasury && !deps.isSolAddress(body.treasury)) return bad(422, "treasury: not a Solana address");

  // 1. The DNA itself: validate, scan, canonicalise, fingerprint. Never trust a client fingerprint.
  if (body.dna.schemaVersion !== DNA_SCHEMA_VERSION)
    return bad(422, body.dna.schemaVersion === "1.0" ? "Legacy 1.0 DNA cannot be published. Upgrade it to schemaVersion 2.0 first." : "Unsupported DNA version.");
  const issues = validateDna(body.dna);
  if (issues.length) return bad(422, "The DNA is not valid.", { issues });
  const dna = body.dna as unknown as AgentDNA;
  const secrets = scanSecrets(dna);
  const blocking = secrets.filter((s) => s.severity === "block");
  if (blocking.length) return bad(422, "The DNA contains what looks like a credential. Remove it before publishing.", { secrets: blocking });
  let sealed: Awaited<ReturnType<typeof sealDna>>;
  try {
    sealed = await sealDna(dna);
  } catch (e) {
    return bad(413, (e as Error).message);
  }
  if (dna.lineage.version !== 1 || dna.lineage.parent !== null) return bad(422, "New agents start at lineage version 1 with no parent.");
  const slug = body.slug ?? foundingByIdentity(dna.identityId)?.slug ?? defaultSlug(dna);
  if (!SLUG_RE.test(slug)) return bad(422, "Could not derive a valid slug from this name. Provide one.");
  // Founding agents (Genesis, Oracle, Atlas): only the owner's wallet may publish them, only under
  // their own names and only with their exact original DNA. Their identities can't be reused
  // elsewhere, because chat gives an agent with a founding identity that founder's data tools.
  const byIdentity = foundingByIdentity(dna.identityId);
  const bySlug = foundingBySlug(slug);
  if (byIdentity || bySlug) {
    const f = (byIdentity ?? bySlug)!;
    const exact = f.slug === slug && (await sealDna(f.dna)).fingerprint === sealed.fingerprint;
    if (!(deps.founderWallet && body.wallet === deps.founderWallet && exact))
      return bad(403, byIdentity ? "This identity belongs to a ContinuSI founding agent; only its owner can publish it." : `The slug "${slug}" is reserved. Choose another.`);
  } else if (isReservedHandle(slug)) return bad(422, `The slug "${slug}" is reserved. Choose another.`);

  // 2. The avatar must be exactly the image the DNA commits to.
  let avatarB64: string | null = null;
  let avatarMime: string | null = null;
  if (dna.image) {
    if (!body.avatar) return bad(422, "The DNA references an image, but no image was sent.");
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(body.avatar.b64) || body.avatar.b64.length % 4) return bad(422, "The image must be standard base64.");
    const bytes = Buffer.from(body.avatar.b64, "base64");
    if (!bytes.length || bytes.length > AVATAR_MAX_BYTES) return bad(413, "The image is too large.");
    if (body.avatar.mime !== dna.image.mime) return bad(422, "The image type does not match the DNA.");
    const sha = await sha256Hex(new Uint8Array(bytes));
    if (sha !== dna.image.sha256) return bad(422, "The image does not match the SHA-256 recorded in the DNA.");
    if (dna.image.data !== undefined && dna.image.data !== body.avatar.b64) return bad(422, "The image embedded in the DNA differs from the uploaded image.");
    avatarB64 = body.avatar.b64;
    avatarMime = body.avatar.mime;
  } else if (body.avatar) return bad(422, "An image was sent, but the DNA has no image.");

  // 3. The wallet signed this exact fingerprint (and token, when named) with a fresh nonce, on this domain.
  const { mint, network, mode } = dna.token;
  const signedToken = mint ? { mint, network } : null;
  const message = await deps.verifySignature({
    wallet: body.wallet, nonce: body.nonce, purpose: "publish", fingerprint: sealed.fingerprint, token: signedToken, domain: deps.domain, signatureB58: body.signature,
  });
  if (!message) return bad(401, "The wallet signature did not verify, or the nonce expired. Sign again.");

  // 4. Token association, re-checked on chain.
  let association: Association | null = null;
  let evidence: AssociationEvidence | null = null;
  let tokenName: string | null = null;
  let tokenSymbol: string | null = dna.token.symbol;
  let tokenImage: string | null = null;
  let launchSignature: string | null = null;
  try {
    if (mode === "new") {
      if (body.launchSignature && !mint) return bad(422, "A launch signature needs the DNA to name its mint.");
      if (mint && body.launchSignature) {
        if (network !== deps.pumpNetwork) return bad(422, `Launches on this deployment use Solana ${deps.pumpNetwork}.`);
        if (!deps.pumpLaunchAllowed) return bad(403, "Mainnet launches are disabled on this deployment.");
        const proof = await deps.verifyLaunch(body.launchSignature, mint, body.wallet, network);
        if (!proof.ok) return bad(422, proof.reason);
        if (deps.isImmortalMetaUri && !deps.isImmortalMetaUri(proof.uri, mint, proof.name, proof.symbol, network))
          return bad(422, "This token was not launched through ContinuSI: its metadata address was not issued here. Use an existing-token agent instead.");
        if (dna.token.symbol && proof.symbol !== dna.token.symbol) return bad(422, `The launched token's symbol is ${proof.symbol}, but the DNA says ${dna.token.symbol}.`);
        association = "launched";
        evidence = { type: "launch_tx", signature: body.launchSignature };
        tokenName = proof.name;
        tokenSymbol = proof.symbol;
        tokenImage = avatarB64 ? `${deps.origin}/api/meta/${mint}/image` : null;
        launchSignature = body.launchSignature;
      }
    } else {
      if (body.launchSignature) return bad(422, "Only launched agents carry a launch signature.");
      const c = await deps.checkCreator(mint!, body.wallet, network);
      association = c.association;
      evidence = c.association === "verified_creator" && c.evidence ? { type: c.evidence } : { type: "none" };
      const info = await deps.tokenInfo(mint!, network);
      tokenName = info.name;
      tokenSymbol = info.symbol;
      tokenImage = info.image;
    }
  } catch (e) {
    const m = (e as Error).message;
    if (/No Solana token mint/.test(m)) return bad(404, m);
    return bad(502, `Could not confirm the token on Solana right now. ${m}`);
  }

  const record: AssociationRecord | null =
    association && evidence && mint
      ? { agentSlug: slug, fingerprint: sealed.fingerprint, mint, network, kind: association, wallet: body.wallet, signature: body.signature, message, evidence }
      : null;

  // 5. Insert (agent and association in one registry call).
  try {
    const agent = await deps.insert({
      slug,
      identityId: dna.identityId,
      name: dna.name,
      summary: (dna.description || dna.purpose).slice(0, 280),
      dnaCanonical: sealed.canonical,
      fingerprint: sealed.fingerprint,
      dnaVersion: DNA_SCHEMA_VERSION,
      avatarB64,
      avatarMime,
      avatarSha256: dna.image?.sha256 ?? null,
      tokenMint: record ? mint : null,
      tokenNetwork: network,
      tokenName,
      tokenSymbol,
      tokenImage,
      association,
      creatorWallet: body.wallet,
      launchSignature,
      treasuryWallet: body.treasury ?? null,
      associationRecord: record,
    });
    return { ok: true, agent: { ...agent, dnaCanonical: sealed.canonical }, association: record };
  } catch (e) {
    if ((e as Error).message === "duplicate") return bad(409, "An agent with this slug, identity or exact DNA already exists.");
    throw e;
  }
}
