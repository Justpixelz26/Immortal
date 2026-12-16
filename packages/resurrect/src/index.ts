export * from "./dna.js";
export * from "./bitcoin.js";
export * from "./agent.js";
export { isSolanaKeypairBase58, isSolanaKeypairBytes, isBip39Mnemonic, findBip39Mnemonic, ed25519PublicKey, sha256Sync, base58Decode } from "./keys.js";

import { verifyDnaBytes, type Verification } from "./dna.js";
import { retrieveInscription, type BtcNetwork, type Endpoints, type Retrieved } from "./bitcoin.js";

export interface Resurrection {
  source: { kind: "inscription"; retrieved: Retrieved } | { kind: "file"; name?: string };
  verification: Verification;
}

/**
 * Retrieve DNA from a Bitcoin inscription and verify it.
 * `ok` is false unless the inscription script was proven (BIP 341) to be committed to by the
 * output it spends: the txid does not cover witness data, so without that proof a hostile data
 * source could serve forged bytes. Pass `allowUnproven: true` to accept unproven bytes explicitly.
 */
export async function resurrectFromInscription(
  inscriptionId: string,
  network: BtcNetwork,
  opts: { expectedFingerprint?: string; endpoints?: Partial<Endpoints>; fetch?: typeof fetch; allowUnproven?: boolean } = {},
): Promise<Resurrection> {
  const retrieved = await retrieveInscription(inscriptionId, network, opts);
  const verification = await verifyDnaBytes(retrieved.bytes, opts.expectedFingerprint, { allowLegacy: true });
  if (!retrieved.contentType) verification.issues.push({ path: "", message: "Inscription has no content type; expected application/json" });
  else if (!/^application\/json\s*(;|$)/i.test(retrieved.contentType))
    verification.issues.push({ path: "", message: `Inscription content type is "${retrieved.contentType}", expected application/json` });
  if (!retrieved.contentCommitted && !opts.allowUnproven)
    verification.issues.push({ path: "", message: "The inscription could not be proven against the output it spends, so the bytes cannot be trusted. Retry, use another data source, or pass allowUnproven to accept them anyway." });
  verification.ok = verification.ok && verification.issues.length === 0;
  if (!verification.ok) {
    verification.dna = null;
    verification.legacyDna = null;
  }
  return { source: { kind: "inscription", retrieved }, verification };
}

/**
 * Verify DNA from a downloaded file. This is a local fingerprint, not provenance. Legacy 1.0 files
 * are accepted and flagged (`verification.legacy`); only v2 files appear in `verification.dna`.
 */
export async function resurrectFromBytes(bytes: Uint8Array, opts: { expectedFingerprint?: string; name?: string } = {}): Promise<Resurrection> {
  return { source: { kind: "file", name: opts.name }, verification: await verifyDnaBytes(bytes, opts.expectedFingerprint, { allowLegacy: true }) };
}
