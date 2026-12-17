/**
 * Solana wallets through the Wallet Standard (Phantom, Solflare, Backpack and any other wallet that
 * registers itself). Implements the small app side of the protocol directly, so no adapter
 * framework is bundled: listen for `wallet-standard:register-wallet`, announce
 * `wallet-standard:app-ready`. Only three things are ever asked of a wallet: connect, sign a
 * message (publish / associate), and sign a transaction the user reviews in the wallet.
 */
import { Connection, PublicKey, Transaction } from "@solana/web3.js";
import bs58 from "bs58";
import type { SolNetwork } from "../../lib/types.js";

interface StdAccount {
  address: string;
  publicKey: Uint8Array;
  chains: readonly string[];
  features: readonly string[];
}
interface StdWallet {
  name: string;
  icon: string;
  chains: readonly string[];
  accounts: readonly StdAccount[];
  features: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
}

const registered = new Set<StdWallet>();
const listeners = new Set<() => void>();
let started = false;

function register(...wallets: StdWallet[]) {
  for (const w of wallets) registered.add(w);
  listeners.forEach((l) => l());
  return () => {
    for (const w of wallets) registered.delete(w);
    listeners.forEach((l) => l());
  };
}

/** Starts listening for wallets (idempotent). */
export function startWalletDiscovery(): void {
  if (started || typeof window === "undefined") return;
  started = true;
  const api = { register };
  window.addEventListener("wallet-standard:register-wallet", (e: Event) => {
    const cb = (e as CustomEvent).detail;
    if (typeof cb === "function") cb(api);
  });
  try {
    window.dispatchEvent(Object.assign(new Event("wallet-standard:app-ready"), { detail: api }));
  } catch {
    /* ignore */
  }
}

export const onWalletsChanged = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

const isSolanaWallet = (w: StdWallet) =>
  w.chains.some((c) => c.startsWith("solana:")) && !!w.features["standard:connect"] && (!!w.features["solana:signTransaction"] || !!w.features["solana:signAndSendTransaction"]);

export interface WalletChoice {
  name: string;
  icon: string;
}

/** Solana wallets installed in this browser. */
export function listSolanaWallets(): WalletChoice[] {
  startWalletDiscovery();
  return [...registered].filter(isSolanaWallet).map((w) => ({ name: w.name, icon: w.icon }));
}

export const SOLANA_WALLET_INSTALL = [
  { name: "Phantom", href: "https://phantom.com/download" },
  { name: "Solflare", href: "https://solflare.com/download" },
  { name: "Backpack", href: "https://backpack.app/download" },
];

let current: { wallet: StdWallet; account: StdAccount } | null = null;

export interface SolConnected {
  name: string;
  address: string;
}

const chainOf = (n: SolNetwork) => (n === "mainnet" ? "solana:mainnet" : "solana:devnet");

export async function connectSolana(name: string): Promise<SolConnected> {
  startWalletDiscovery();
  const wallet = [...registered].find((w) => w.name === name && isSolanaWallet(w));
  if (!wallet) throw new Error(`${name} is not available in this browser.`);
  try {
    const out = await wallet.features["standard:connect"].connect();
    const accounts: readonly StdAccount[] = out?.accounts ?? wallet.accounts;
    const account = accounts.find((a) => a.chains?.some((c) => c.startsWith("solana:")) ?? true) ?? accounts[0];
    if (!account) throw new Error(`${name} did not share an account.`);
    current = { wallet, account };
    return { name: wallet.name, address: account.address };
  } catch (e) {
    throw friendly(e, name);
  }
}

export async function disconnectSolana(): Promise<void> {
  const w = current?.wallet;
  current = null;
  try {
    await w?.features["standard:disconnect"]?.disconnect();
  } catch {
    /* the wallet may not support it */
  }
}

export const connectedSolana = (): SolConnected | null => (current ? { name: current.wallet.name, address: current.account.address } : null);

function need(): { wallet: StdWallet; account: StdAccount } {
  if (!current) throw new Error("Connect a Solana wallet first.");
  return current;
}

function friendly(e: unknown, wallet: string): Error {
  const m = (e as { message?: string })?.message ?? String(e);
  if (/reject|denied|declin|cancel|closed/i.test(m)) return new Error(`You declined the request in ${wallet}. Nothing was signed.`);
  return new Error(`${wallet}: ${m}`);
}

/** Signs an exact UTF-8 message. Returns the base58 ed25519 signature. Costs nothing. */
export async function signMessageB58(message: string): Promise<string> {
  const { wallet, account } = need();
  const f = wallet.features["solana:signMessage"];
  if (!f) throw new Error(`${wallet.name} cannot sign messages.`);
  try {
    const [out] = await f.signMessage({ account, message: new TextEncoder().encode(message) });
    const sig: Uint8Array = out.signature;
    if (!sig || sig.length !== 64) throw new Error("The wallet returned no signature.");
    return bs58.encode(sig);
  } catch (e) {
    throw friendly(e, wallet.name);
  }
}

/** A signer for pump-client's signAndSend: the wallet signs; ContinuSI sends through its RPC proxy. */
export function walletSigner(network: SolNetwork) {
  const { wallet, account } = need();
  const f = wallet.features["solana:signTransaction"];
  if (!f) throw new Error(`${wallet.name} cannot sign transactions for review. Try another wallet.`);
  return {
    publicKey: new PublicKey(account.address),
    async signTransaction(tx: Transaction): Promise<Transaction> {
      try {
        const bytes = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
        const [out] = await f.signTransaction({ account, transaction: new Uint8Array(bytes), chain: chainOf(network) });
        return Transaction.from(out.signedTransaction);
      } catch (e) {
        throw friendly(e, wallet.name);
      }
    },
    async sendTransaction(): Promise<string> {
      throw new Error("Unused: the transaction is signed by the wallet and sent by ContinuSI.");
    },
  };
}

/** Connection through ContinuSI's server-side RPC proxy (/api/rpc/<network>); no key reaches the browser. */
export function rpcConnection(network: SolNetwork, origin = location.origin): Connection {
  return new Connection(`${origin}/api/rpc/${network}`, { commitment: "confirmed", disableRetryOnRateLimit: true });
}
export { PublicKey };
