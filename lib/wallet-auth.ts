import "./server-only.js";
import nacl from "tweetnacl";
import bs58 from "bs58";
import { randomBytes } from "node:crypto";
import { issueNonce, consumeNonce } from "./db.js";
import { serverEnv } from "./env.js";
import type { AssociationKind, AssociationEvidence, SolNetwork } from "./types.js";

export const isSolAddress = (s: unknown): s is string =>
  typeof s === "string" &&
  /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s) &&
  (() => {
    try {
      return bs58.decode(s).length === 32;
    } catch {
      return false;
    }
  })();

const PLACEHOLDER_SITE = /immortal\.example/;

/**
 * The domain every signed message names. Pinned to the configured public site (never the
 * request's Host header, which a phishing proxy controls). Falls back to Vercel's own production
 * host, and to the request host only in development. Null means signing is not configured.
 */
export function signingDomain(req: Request): string | null {
  const e = serverEnv();
  if (e.siteUrl && !PLACEHOLDER_SITE.test(e.siteUrl)) {
    try {
      return new URL(e.siteUrl).host;
    } catch {
      /* fall through */
    }
  }
  if (e.vercelProductionHost) return e.vercelProductionHost.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (!e.production) return req.headers.get("host") ?? new URL(req.url).host;
  return null;
}

/** Token line of a publish message, when the DNA already names its mint. */
export interface SignedToken {
  mint: string;
  network: SolNetwork;
}

/**
 * The exact text a wallet signs. Binding the fingerprint means a signature can't be replayed for
 * another DNA; binding the token means the same signature is also the creator's association record.
 */
export function signInMessage(p: { wallet: string; nonce: string; purpose: string; fingerprint?: string; token?: SignedToken | null; domain: string }) {
  return [
    `${p.domain} asks you to sign with your Solana account:`,
    p.wallet,
    "",
    p.purpose === "publish"
      ? `Publish an ContinuSI agent with DNA fingerprint ${p.fingerprint}.`
      : `Confirm an ContinuSI action: ${p.purpose}.`,
    ...(p.purpose === "publish" && p.token ? [`Token: ${p.token.mint} (Solana ${p.token.network}).`] : []),
    "This signature costs nothing and does not move funds.",
    "",
    `Nonce: ${p.nonce}`,
  ].join("\n");
}

/** The exact text a creator wallet signs to associate a DNA fingerprint with a mint after publishing. */
export function associationMessage(p: {
  domain: string;
  wallet: string;
  fingerprint: string;
  mint: string;
  network: SolNetwork;
  kind: AssociationKind;
  evidence: AssociationEvidence;
  nonce: string;
}) {
  const ev = p.evidence.type === "launch_tx" ? `launch transaction ${p.evidence.signature}` : p.evidence.type === "none" ? "none (community claim)" : p.evidence.type;
  return [
    `${p.domain} asks you to sign with your Solana account:`,
    p.wallet,
    "",
    `Associate ContinuSI DNA fingerprint ${p.fingerprint}`,
    `with Solana ${p.network} token ${p.mint} as ${p.kind}.`,
    `Evidence: ${ev}.`,
    "This signature costs nothing and does not move funds.",
    "",
    `Nonce: ${p.nonce}`,
  ].join("\n");
}

export async function createNonce(wallet: string, purpose: string) {
  const nonce = randomBytes(16).toString("hex");
  await issueNonce(nonce, wallet, purpose);
  return nonce;
}

/** Ed25519 check of a base58 signature over `message` by `wallet`. No nonce bookkeeping. */
export function verifyDetached(message: string, signatureB58: string, wallet: string): boolean {
  if (!isSolAddress(wallet)) return false;
  let sig: Uint8Array;
  try {
    sig = bs58.decode(signatureB58);
  } catch {
    return false;
  }
  if (sig.length !== 64) return false;
  return nacl.sign.detached.verify(new TextEncoder().encode(message), sig, bs58.decode(wallet));
}

/** Verifies a publish/confirm signature and consumes its single-use nonce (only after the signature checks out). */
export async function verifyWalletSignature(p: {
  wallet: string;
  nonce: string;
  purpose: string;
  fingerprint?: string;
  token?: SignedToken | null;
  domain: string;
  signatureB58: string;
}): Promise<boolean> {
  if (!verifyDetached(signInMessage(p), p.signatureB58, p.wallet)) return false;
  return consumeNonce(p.nonce, p.wallet, p.purpose);
}

/** Verifies an association signature and consumes its nonce. */
export async function verifyAssociationSignature(p: Parameters<typeof associationMessage>[0] & { signatureB58: string }): Promise<{ ok: boolean; message: string }> {
  const message = associationMessage(p);
  if (!verifyDetached(message, p.signatureB58, p.wallet)) return { ok: false, message };
  return { ok: await consumeNonce(p.nonce, p.wallet, "associate"), message };
}
