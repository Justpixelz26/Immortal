export type Association = "launched" | "verified_creator" | "community";
export type Preservation = "none" | "pending" | "preserved" | "mismatch";
export type SolNetwork = "mainnet" | "devnet";
export type BtcNet = "mainnet" | "signet" | "testnet4";

export interface AgentRecord {
  id: string;
  slug: string;
  identityId: string | null;
  name: string;
  summary: string;
  fingerprint: string;
  dnaVersion: string;
  hasAvatar: boolean;
  avatarSha256: string | null;
  /** Null until a token is associated (a "new" token whose mint was not known at publish time). */
  tokenMint: string | null;
  tokenNetwork: SolNetwork;
  tokenName: string | null;
  tokenSymbol: string | null;
  tokenImage: string | null;
  /** Null until a token is associated. */
  association: Association | null;
  creatorWallet: string;
  launchSignature: string | null;
  btcNetwork: BtcNet | null;
  inscriptionId: string | null;
  revealTxid: string | null;
  commitTxid: string | null;
  preservation: Preservation;
  blockHeight: number | null;
  inscribedAt: string | null;
  verifiedAt: string | null;
  treasuryWallet: string | null;
  chatEnabled: boolean;
  createdAt: string;
  dnaCanonical?: string;
}

export interface SpendSummary {
  messages: number;
  costUsd: number;
  last30dUsd: number;
  since: string | null;
}

/** Wallet-signed link between a DNA fingerprint and a Solana mint (ARCHITECTURE.md). */
export type AssociationKind = Association;
export type AssociationEvidence =
  | { type: "launch_tx"; signature: string }
  | { type: "pump_curve_creator" | "pump_fee_sharing_admin" | "mint_deployer" }
  | { type: "none" };

export interface AssociationRecord {
  id?: string;
  agentSlug: string;
  fingerprint: string;
  mint: string;
  network: SolNetwork;
  kind: AssociationKind;
  wallet: string;
  /** base58 ed25519 signature over `message`. */
  signature: string;
  /** The exact text the wallet signed. Anyone can re-verify signature against wallet. */
  message: string;
  evidence: AssociationEvidence;
  verifiedAt?: string;
  createdAt?: string;
}
