/**
 * Bitcoin wallet adapters for the commit payment. Only two things are ever asked of a wallet:
 * its addresses (to receive the inscription) and one plain send to the commit address.
 * No keys, no seed phrases, no PSBTs.
 */
import type { BtcNet } from "../../lib/types.js";
import { addressOnNetwork } from "./btc-client.js";

export type WalletId = "xverse" | "unisat" | "leather";

export interface WalletInfo {
  id: WalletId;
  name: string;
  install: string;
}

export const WALLETS: WalletInfo[] = [
  { id: "xverse", name: "Xverse", install: "https://www.xverse.app/download" },
  { id: "unisat", name: "UniSat", install: "https://unisat.io/download" },
  { id: "leather", name: "Leather", install: "https://leather.io/install-extension" },
];

export interface Connected {
  wallet: WalletId;
  /** Where the inscribed sat goes. Taproot when the wallet has one. */
  receiveAddress: string;
  /** Address that pays the commit, for display only. */
  paymentAddress: string | null;
}

export interface BtcWallet extends WalletInfo {
  connect(net: BtcNet): Promise<Connected>;
  send(net: BtcNet, to: string, sats: number, feeRate: number): Promise<string>;
}

/* ----------------------------------------------------------- injected providers (typed loosely) */

interface UniSat {
  requestAccounts(): Promise<string[]>;
  getChain?(): Promise<{ enum: string }>;
  switchChain?(chain: string): Promise<unknown>;
  getNetwork?(): Promise<string>;
  switchNetwork?(n: string): Promise<unknown>;
  sendBitcoin(to: string, sats: number, opts?: { feeRate?: number }): Promise<string>;
}
interface LeatherProvider {
  request(method: string, params?: unknown): Promise<{ result?: Record<string, unknown> } & Record<string, unknown>>;
}
type W = Window & { unisat?: UniSat; LeatherProvider?: LeatherProvider; XverseProviders?: { BitcoinProvider?: unknown } };
const win = () => (typeof window === "undefined" ? undefined : (window as W));

export function detectWallets(): WalletId[] {
  const w = win();
  if (!w) return [];
  const found: WalletId[] = [];
  if (w.XverseProviders?.BitcoinProvider) found.push("xverse");
  if (w.unisat) found.push("unisat");
  if (w.LeatherProvider) found.push("leather");
  return found;
}

const TXID = /^[0-9a-f]{64}$/i;
const cleanTxid = (t: unknown, wallet: string) => {
  if (typeof t !== "string" || !TXID.test(t)) throw new Error(`${wallet} did not return a transaction ID`);
  return t.toLowerCase();
};

function rejected(e: unknown, wallet: string): Error {
  const m = (e as { message?: string; error?: { message?: string } })?.message ?? (e as { error?: { message?: string } })?.error?.message ?? String(e);
  if (/reject|denied|cancel|declin|user/i.test(m)) return new Error(`The request was declined in ${wallet}. Nothing was sent.`);
  return new Error(`${wallet}: ${m}`);
}

/* ----------------------------------------------------------- Xverse via sats-connect */

const XVERSE_NET: Record<BtcNet, "Mainnet" | "Signet" | "Testnet4"> = { mainnet: "Mainnet", signet: "Signet", testnet4: "Testnet4" };
const XVERSE_ID = "XverseProviders.BitcoinProvider";

const xverse: BtcWallet = {
  ...WALLETS[0],
  async connect(net) {
    const sc = await import("sats-connect");
    const name = XVERSE_NET[net] as unknown as import("sats-connect").BitcoinNetworkType;
    const res = await sc.request(
      "wallet_connect",
      { addresses: [sc.AddressPurpose.Ordinals, sc.AddressPurpose.Payment], network: name, message: "Connect to preserve an agent's DNA on Bitcoin." },
      XVERSE_ID,
    );
    if (res.status === "error") throw rejected(res.error, "Xverse");
    if (res.result.network?.bitcoin?.name !== name) {
      const sw = await sc.request("wallet_changeNetwork", { name }, XVERSE_ID);
      if (sw.status === "error") throw new Error(`Switch Xverse to ${XVERSE_NET[net]} in its settings, then connect again.`);
    }
    let addrs = res.result.addresses;
    if (!addrs.some((a) => addressOnNetwork(a.address, net))) {
      const again = await sc.request("getAccounts", { purposes: [sc.AddressPurpose.Ordinals, sc.AddressPurpose.Payment] }, XVERSE_ID);
      if (again.status === "success") addrs = again.result as typeof addrs;
    }
    const ord = addrs.find((a) => a.purpose === "ordinals" && addressOnNetwork(a.address, net));
    const pay = addrs.find((a) => a.purpose === "payment" && addressOnNetwork(a.address, net));
    if (!ord) throw new Error(`Xverse is not on ${XVERSE_NET[net]}. Switch networks in Xverse and connect again.`);
    return { wallet: "xverse", receiveAddress: ord.address, paymentAddress: pay?.address ?? null };
  },
  async send(_net, to, sats) {
    const sc = await import("sats-connect");
    const r = await sc.request("sendTransfer", { recipients: [{ address: to, amount: sats }] }, XVERSE_ID);
    if (r.status === "error") throw rejected(r.error, "Xverse");
    return cleanTxid(r.result.txid, "Xverse");
  },
};

/* ----------------------------------------------------------- UniSat (window.unisat) */

const UNISAT_CHAIN: Record<BtcNet, string> = { mainnet: "BITCOIN_MAINNET", signet: "BITCOIN_SIGNET", testnet4: "BITCOIN_TESTNET4" };

const unisat: BtcWallet = {
  ...WALLETS[1],
  async connect(net) {
    const u = win()?.unisat;
    if (!u) throw new Error("UniSat is not installed in this browser");
    try {
      const want = UNISAT_CHAIN[net];
      const cur = u.getChain ? await u.getChain().catch(() => null) : null;
      if (cur?.enum !== want) {
        if (!u.switchChain) throw new Error(`Update UniSat, or switch it to ${want.replace("BITCOIN_", "").toLowerCase()} manually.`);
        await u.switchChain(want);
      }
      const [address] = await u.requestAccounts();
      if (!address || !addressOnNetwork(address, net)) throw new Error("UniSat returned an address for a different network. Switch networks in UniSat and connect again.");
      return { wallet: "unisat", receiveAddress: address, paymentAddress: address };
    } catch (e) {
      throw rejected(e, "UniSat");
    }
  },
  async send(_net, to, sats, feeRate) {
    const u = win()?.unisat;
    if (!u) throw new Error("UniSat is not installed in this browser");
    try {
      return cleanTxid(await u.sendBitcoin(to, sats, { feeRate: Math.max(1, Math.ceil(feeRate)) }), "UniSat");
    } catch (e) {
      throw rejected(e, "UniSat");
    }
  },
};

/* ----------------------------------------------------------- Leather (window.LeatherProvider) */

const leather: BtcWallet = {
  ...WALLETS[2],
  async connect(net) {
    const l = win()?.LeatherProvider;
    if (!l) throw new Error("Leather is not installed in this browser");
    try {
      const r = await l.request("getAddresses");
      const list = ((r.result?.addresses ?? []) as { symbol?: string; type?: string; address: string }[]).filter((a) => a.symbol === "BTC" || !a.symbol);
      const tr = list.find((a) => a.type === "p2tr" && addressOnNetwork(a.address, net));
      const wp = list.find((a) => a.type === "p2wpkh" && addressOnNetwork(a.address, net));
      const recv = tr ?? wp;
      if (!recv) throw new Error(`Leather is not on ${net}. Switch its network and connect again.`);
      return { wallet: "leather", receiveAddress: recv.address, paymentAddress: wp?.address ?? null };
    } catch (e) {
      throw rejected(e, "Leather");
    }
  },
  async send(net, to, sats) {
    const l = win()?.LeatherProvider;
    if (!l) throw new Error("Leather is not installed in this browser");
    try {
      const r = await l.request("sendTransfer", { recipients: [{ address: to, amount: String(sats) }], network: net });
      return cleanTxid(r.result?.txid, "Leather");
    } catch (e) {
      throw rejected(e, "Leather");
    }
  },
};

export const ADAPTERS: Record<WalletId, BtcWallet> = { xverse, unisat, leather };
