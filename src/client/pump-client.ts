/**
 * Browser side of a Pump.fun launch (create_v2, Token-2022 mint, @pump-fun/pump-sdk 4.3.1).
 * The instructions are built by /api/token/launch-tx (keeps Anchor out of the browser),
 * checked here before signing, co-signed by a throwaway mint keypair generated in this
 * browser, then signed and paid by the user's wallet. Nothing custodial.
 */
import { Keypair, PublicKey, Transaction, type Connection } from "@solana/web3.js";
import { decodeCreateV2Args } from "../../lib/create/launch-verify.js";
import bs58 from "bs58";
import type { SolNetwork } from "../../lib/types.js";

const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";

/**
 * The deployment's launch gate, as reported by GET /api/health (networks.pump). The server
 * enforces the same gate on every launch endpoint; this is only an early, friendly refusal.
 */
let launchGate: { network: SolNetwork; launches: boolean } = { network: "devnet", launches: true };
export const setLaunchGate = (g: { network: SolNetwork; launches: boolean }) => {
  launchGate = g;
};

export const PUMP_NAME_MAX = 32;
export const PUMP_SYMBOL_MAX = 10;
/** Rent for the mint, bonding curve and token accounts plus fees, rounded up. */
export const LAUNCH_RENT_ESTIMATE_SOL = 0.03;

export const newMintKeypair = () => {
  const kp = Keypair.generate();
  return { mint: kp.publicKey.toBase58(), secret: bs58.encode(kp.secretKey) };
};
export const mintFromSecret = (secret: string) => Keypair.fromSecretKey(bs58.decode(secret));

export function explorerTx(sig: string, network: SolNetwork) {
  return `https://solscan.io/tx/${sig}${network === "devnet" ? "?cluster=devnet" : ""}`;
}
export function explorerToken(mint: string, network: SolNetwork) {
  return `https://solscan.io/token/${mint}${network === "devnet" ? "?cluster=devnet" : ""}`;
}

export function assertLaunchNetwork(network: SolNetwork) {
  if (network !== launchGate.network) throw new Error(`Launches on this deployment use ${launchGate.network}.`);
  if (!launchGate.launches) throw new Error("Mainnet launches are disabled.");
}

export interface LaunchParams {
  connection: Connection;
  network: SolNetwork;
  user: PublicKey;
  mintSecret: string;
  name: string;
  symbol: string;
  uri: string;
  initialBuySol: number;
}

const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const SYSTEM = "11111111111111111111111111111111";
/** Anchor discriminator of Pump's `buy` (amount u64, max_sol_cost u64, track_volume Option<bool>). */
export const BUY_DISC = [102, 6, 61, 18, 1, 218, 235, 234];
/** The SDK pads the first buy by 1% (slippage 1 → +10/1000). Anything above this is refused. */
export const MAX_BUY_SLIPPAGE_BPS = 100;
const MAX_COMPUTE_UNITS = 1_400_000;

const disc = (data: Uint8Array, d: number[]) => data.length >= 8 && d.every((b, i) => data[i] === b);

/** Largest max_sol_cost (lamports) the wallet may approve for a first buy of `initialBuySol`. */
export function maxBuyLamports(initialBuySol: number): bigint {
  const lamports = BigInt(Math.round(Math.max(0, initialBuySol) * 1e9));
  return lamports + (lamports * BigInt(MAX_BUY_SLIPPAGE_BPS)) / BigInt(10_000) + BigInt(1);
}

/**
 * Checks a server-built launch transaction before anything signs it. Exact shape only:
 *  1. one ComputeBudget setComputeUnitLimit,
 *  2. Pump create_v2 for this mint, name, ticker, uri, with this wallet as creator,
 *  3. and, only when a first buy was asked for: the idempotent Token-2022 associated account for
 *     this wallet and mint, then one Pump `buy` for this mint by this wallet whose max_sol_cost is at
 *     most the requested amount plus 1%.
 * The wallet pays. Any other instruction, program, discriminator or amount is refused.
 */
export function checkLaunchTransaction(
  tx: Transaction,
  p: { user: PublicKey; mint: PublicKey; name: string; symbol: string; uri: string; initialBuySol?: number },
): string | null {
  if (!tx.feePayer?.equals(p.user)) return "The transaction is not paid by your wallet.";
  const wantBuy = (p.initialBuySol ?? 0) > 0;
  const ixs = tx.instructions;
  for (const ix of ixs) {
    const program = ix.programId.toBase58();
    if (program !== COMPUTE_BUDGET && program !== PUMP_PROGRAM && program !== ATA_PROGRAM) return `The transaction calls an unexpected program (${program}).`;
  }
  if (ixs.length !== (wantBuy ? 4 : 2)) return wantBuy ? "The transaction does not have the expected create and buy steps." : "The transaction does not contain exactly one token creation.";

  // 1. compute budget: setComputeUnitLimit (tag 2, u32) only.
  const cb = ixs[0];
  if (cb.programId.toBase58() !== COMPUTE_BUDGET || cb.data.length !== 5 || cb.data[0] !== 2) return "The transaction's first step is not a compute limit.";
  if (new DataView(cb.data.buffer, cb.data.byteOffset, 5).getUint32(1, true) > MAX_COMPUTE_UNITS) return "The compute limit is out of range.";

  // 2. create_v2.
  const create = ixs[1];
  const args = create.programId.toBase58() === PUMP_PROGRAM ? decodeCreateV2Args(create.data) : null;
  if (!args) return "The transaction does not contain exactly one token creation.";
  if (!create.keys[0]?.pubkey.equals(p.mint) || !create.keys[0].isSigner) return "The create instruction is for a different mint.";
  if (args.name !== p.name || args.symbol !== p.symbol || args.uri !== p.uri) return "The create instruction's name, ticker or metadata differ from yours.";
  const creatorAt = 8 + [args.name, args.symbol, args.uri].reduce((n, s) => n + 4 + new TextEncoder().encode(s).length, 0);
  const creator = create.data.subarray(creatorAt, creatorAt + 32);
  if (creator.length !== 32 || !new PublicKey(creator).equals(p.user)) return "The create instruction names someone else as creator.";

  if (!wantBuy) return null;

  // 3a. idempotent ATA (data [1]) for this wallet and mint under Token-2022.
  const ata = ixs[2];
  const k = ata.keys;
  if (
    ata.programId.toBase58() !== ATA_PROGRAM || ata.data.length !== 1 || ata.data[0] !== 1 || k.length !== 6 ||
    !k[0].pubkey.equals(p.user) || !k[2].pubkey.equals(p.user) || !k[3].pubkey.equals(p.mint) ||
    k[4].pubkey.toBase58() !== SYSTEM || k[5].pubkey.toBase58() !== TOKEN_2022
  )
    return "The token account step is not for your wallet and this token.";

  // 3b. buy for this mint by this wallet, capped.
  const buy = ixs[3];
  if (buy.programId.toBase58() !== PUMP_PROGRAM || !disc(buy.data, BUY_DISC) || buy.data.length < 24 || buy.data.length > 26) return "The transaction contains an unexpected Pump.fun instruction.";
  if (!buy.keys[2]?.pubkey.equals(p.mint) || !buy.keys[6]?.pubkey.equals(p.user) || !buy.keys[6].isSigner) return "The buy instruction is not for this token and your wallet.";
  if (!buy.keys[5]?.pubkey.equals(k[1].pubkey)) return "The buy would deliver tokens to another account.";
  const maxSol = new DataView(buy.data.buffer, buy.data.byteOffset, buy.data.byteLength).getBigUint64(16, true);
  if (maxSol > maxBuyLamports(p.initialBuySol ?? 0)) return "The buy could spend more SOL than you chose.";
  return null;
}

/** Fetches the unsigned transaction built by ContinuSI's server, checks it, and adds the mint's signature. */
export async function buildLaunchTransaction(p: LaunchParams): Promise<{ tx: Transaction; blockhash: string; lastValidBlockHeight: number }> {
  assertLaunchNetwork(p.network);
  if (!p.name || p.name.length > PUMP_NAME_MAX) throw new Error(`Token name must be 1–${PUMP_NAME_MAX} characters.`);
  if (!p.symbol || p.symbol.length > PUMP_SYMBOL_MAX) throw new Error(`Ticker must be 1–${PUMP_SYMBOL_MAX} characters.`);
  if (p.uri.length > 200) throw new Error("Metadata address is longer than Pump.fun allows.");
  const mintKp = mintFromSecret(p.mintSecret);
  const r = await fetch("/api/token/launch-tx", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mint: mintKp.publicKey.toBase58(), user: p.user.toBase58(), network: p.network, name: p.name, symbol: p.symbol, uri: p.uri, initialBuySol: p.initialBuySol }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? "Could not prepare the launch transaction.");
  const tx = Transaction.from(Uint8Array.from(atob(j.txBase64), (c) => c.charCodeAt(0)));
  const problem = checkLaunchTransaction(tx, { user: p.user, mint: mintKp.publicKey, name: p.name, symbol: p.symbol, uri: p.uri, initialBuySol: p.initialBuySol });
  if (problem) throw new Error(`Refused to sign: ${problem}`);
  // Fresh blockhash from the wallet's own network connection, then the mint co-signs.
  const { blockhash, lastValidBlockHeight } = await p.connection.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.signatures = [];
  tx.feePayer = p.user;
  tx.partialSign(mintKp);
  return { tx, blockhash, lastValidBlockHeight };
}

export interface WalletSigner {
  publicKey: PublicKey;
  signTransaction?: (tx: Transaction) => Promise<Transaction>;
  sendTransaction: (tx: Transaction, c: Connection, o?: { signers?: Keypair[]; skipPreflight?: boolean }) => Promise<string>;
}

/** Wallet signs and the transaction is broadcast. Returns the signature (not yet confirmed). */
export async function signAndSend(p: LaunchParams, wallet: WalletSigner): Promise<{ signature: string; blockhash: string; lastValidBlockHeight: number }> {
  const { tx, blockhash, lastValidBlockHeight } = await buildLaunchTransaction(p);
  let signature: string;
  if (wallet.signTransaction) {
    const signed = await wallet.signTransaction(tx);
    signature = await p.connection.sendRawTransaction(signed.serialize(), { preflightCommitment: "confirmed", maxRetries: 3 });
  } else {
    signature = await wallet.sendTransaction(tx, p.connection, { signers: [mintFromSecret(p.mintSecret)] });
  }
  return { signature, blockhash, lastValidBlockHeight };
}

export type Confirmation = { state: "confirmed" } | { state: "failed"; reason: string } | { state: "unknown"; reason: string };

/** Waits for confirmation. Never reports success unless the cluster says the transaction landed without error. */
export async function confirmLaunch(connection: Connection, signature: string, bh?: { blockhash: string; lastValidBlockHeight: number }): Promise<Confirmation> {
  try {
    if (bh) {
      const r = await connection.confirmTransaction({ signature, ...bh }, "confirmed");
      if (r.value.err) return { state: "failed", reason: `The transaction failed on chain: ${JSON.stringify(r.value.err)}` };
      return { state: "confirmed" };
    }
  } catch {
    // fall through to a status lookup (e.g. blockhash expired while the wallet was open)
  }
  for (let i = 0; i < 20; i++) {
    const s = await connection.getSignatureStatus(signature, { searchTransactionHistory: true });
    const v = s.value;
    if (v?.err) return { state: "failed", reason: `The transaction failed on chain: ${JSON.stringify(v.err)}` };
    if (v && (v.confirmationStatus === "confirmed" || v.confirmationStatus === "finalized")) return { state: "confirmed" };
    await new Promise((r) => setTimeout(r, 1500));
  }
  return { state: "unknown", reason: "The network has not confirmed this transaction yet. It may still land, or it may have expired." };
}

/** Readable text for wallet and RPC errors. */
export function launchErrorText(e: unknown): string {
  const m = (e as { message?: string })?.message ?? String(e);
  if (/User rejected|rejected the request|declined/i.test(m)) return "You declined the transaction in your wallet. Nothing was sent.";
  if (/insufficient|0x1\b|Attempt to debit an account but found no record/i.test(m)) return "Your wallet does not have enough SOL on this network to pay for the launch.";
  if (/blockhash not found|block height exceeded/i.test(m)) return "The transaction expired before it was sent. Try again.";
  if (/Failed to fetch|NetworkError|fetch failed/i.test(m)) return "Could not reach the Solana network. Check your connection and try again.";
  return m.length > 240 ? `${m.slice(0, 240)}…` : m;
}

/* ------------------------------------------------------------------ first buy after launch */

export interface BuyParams {
  connection: Connection;
  network: "mainnet" | "devnet";
  user: PublicKey;
  mint: PublicKey;
  sol: number;
  slippagePct: number;
}

/** Largest max_sol_cost (lamports) the wallet may approve for a buy of `sol` at `slippagePct`. */
export function maxBuyLamportsAt(sol: number, slippagePct: number): bigint {
  const lamports = BigInt(Math.round(Math.max(0, sol) * 1e9));
  const bps = BigInt(Math.round(Math.min(Math.max(slippagePct, 0), 5) * 100));
  return lamports + (lamports * bps) / BigInt(10_000) + BigInt(1);
}

/**
 * Checks a server-built buy before the wallet signs it. Exact shape only:
 *  1. one ComputeBudget setComputeUnitLimit,
 *  2. optionally the idempotent Token-2022 associated account for this wallet and mint,
 *  3. one Pump `buy` for this mint by this wallet, delivering to this wallet's account, whose
 *     max_sol_cost is at most the amount chosen plus the chosen slippage.
 */
export function checkBuyTransaction(tx: Transaction, p: { user: PublicKey; mint: PublicKey; sol: number; slippagePct: number }): string | null {
  const ixs = tx.instructions;
  if (ixs.length !== 2 && ixs.length !== 3) return "The transaction does not have the expected steps.";
  const cb = ixs[0];
  if (cb.programId.toBase58() !== COMPUTE_BUDGET || cb.data.length !== 5 || cb.data[0] !== 2) return "The first step is not a compute limit.";
  if (new DataView(cb.data.buffer, cb.data.byteOffset, 5).getUint32(1, true) > MAX_COMPUTE_UNITS) return "The compute limit is out of range.";
  const [ownAta] = PublicKey.findProgramAddressSync([p.user.toBuffer(), new PublicKey(TOKEN_2022).toBuffer(), p.mint.toBuffer()], new PublicKey(ATA_PROGRAM));
  if (ixs.length === 3) {
    const k = ixs[1].keys;
    if (
      ixs[1].programId.toBase58() !== ATA_PROGRAM || ixs[1].data.length !== 1 || ixs[1].data[0] !== 1 || k.length !== 6 ||
      !k[0].pubkey.equals(p.user) || !k[1].pubkey.equals(ownAta) || !k[2].pubkey.equals(p.user) || !k[3].pubkey.equals(p.mint) ||
      k[4].pubkey.toBase58() !== SYSTEM || k[5].pubkey.toBase58() !== TOKEN_2022
    )
      return "The token account step is not for your wallet and this token.";
  }
  const buy = ixs[ixs.length - 1];
  if (buy.programId.toBase58() !== PUMP_PROGRAM || !disc(buy.data, BUY_DISC) || buy.data.length < 24 || buy.data.length > 26) return "The transaction contains an unexpected Pump.fun instruction.";
  if (!buy.keys[2]?.pubkey.equals(p.mint) || !buy.keys[6]?.pubkey.equals(p.user) || !buy.keys[6].isSigner) return "The buy is not for this token and your wallet.";
  if (!buy.keys[5]?.pubkey.equals(ownAta)) return "The buy would deliver tokens to another account.";
  const maxSol = new DataView(buy.data.buffer, buy.data.byteOffset, buy.data.byteLength).getBigUint64(16, true);
  if (maxSol > maxBuyLamportsAt(p.sol, p.slippagePct)) return "The buy could spend more SOL than you chose.";
  const signers = tx.instructions.flatMap((ix) => ix.keys.filter((k) => k.isSigner).map((k) => k.pubkey.toBase58()));
  if (signers.some((s) => s !== p.user.toBase58())) return "The transaction asks for a signature other than yours.";
  return null;
}

/** Fetches the server-built buy, checks it, and has the wallet sign; ContinuSI sends it. */
export async function buyWithWallet(p: BuyParams, wallet: WalletSigner): Promise<{ signature: string; blockhash: string; lastValidBlockHeight: number }> {
  assertLaunchNetwork(p.network);
  if (!(p.sol > 0) || p.sol > 10) throw new Error("Choose an amount above 0 and up to 10 SOL.");
  const r = await fetch("/api/token/buy-tx", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mint: p.mint.toBase58(), user: p.user.toBase58(), network: p.network, sol: p.sol, slippagePct: p.slippagePct }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? "Could not prepare the buy.");
  const tx = Transaction.from(Uint8Array.from(atob(j.txBase64), (c) => c.charCodeAt(0)));
  const problem = checkBuyTransaction(tx, p);
  if (problem) throw new Error(`Refused to sign: ${problem}`);
  const { blockhash, lastValidBlockHeight } = await p.connection.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.signatures = [];
  tx.feePayer = p.user;
  if (!wallet.signTransaction) throw new Error("This wallet cannot sign transactions for review.");
  const signed = await wallet.signTransaction(tx);
  const signature = await p.connection.sendRawTransaction(signed.serialize(), { preflightCommitment: "confirmed", maxRetries: 3 });
  return { signature, blockhash, lastValidBlockHeight };
}
