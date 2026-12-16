/**
 * Server-side proof that a Pump.fun launch happened as claimed: the transaction is confirmed
 * without error, the wallet paid for and signed it, the mint co-signed, it called Pump's
 * create_v2 for that mint, and the resulting bonding curve names the wallet as creator.
 */
import bs58 from "bs58";
import { accountKeys, signerKeys, type RpcClient } from "./solana-rpc.js";
import { PUMP_PROGRAM, CREATE_V2_DISC, bondingCurveAddress, decodeBondingCurve } from "./pump-layout.js";

export type LaunchProof =
  | { ok: true; name: string; symbol: string; uri: string; blockTime: number | null }
  | { ok: false; reason: string };

function readStr(data: Uint8Array, o: number): [string, number] {
  const len = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(o, true);
  if (len > 400 || o + 4 + len > data.length) throw new Error("bad string");
  return [new TextDecoder().decode(data.subarray(o + 4, o + 4 + len)), o + 4 + len];
}

export function decodeCreateV2Args(data: Uint8Array): { name: string; symbol: string; uri: string } | null {
  if (data.length < 8 + 12 || !CREATE_V2_DISC.every((b, i) => data[i] === b)) return null;
  try {
    const [name, p1] = readStr(data, 8);
    const [symbol, p2] = readStr(data, p1);
    const [uri] = readStr(data, p2);
    return { name, symbol, uri };
  } catch {
    return null;
  }
}

export async function verifyLaunch(p: { signature: string; mint: string; wallet: string; rpc: RpcClient }): Promise<LaunchProof> {
  if (!/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(p.signature)) return { ok: false, reason: "That is not a Solana transaction signature." };
  const tx = await p.rpc.getTransaction(p.signature);
  if (!tx) return { ok: false, reason: "The launch transaction was not found as confirmed on this network yet. Wait a few seconds and try again." };
  if (!tx.meta || tx.meta.err) return { ok: false, reason: "The launch transaction failed on chain, so no token was created." };
  const keys = accountKeys(tx);
  const signers = signerKeys(tx);
  if (keys[0] !== p.wallet) return { ok: false, reason: "The launch transaction was not paid for by your connected wallet." };
  if (!signers.includes(p.mint)) return { ok: false, reason: "The launch transaction was not signed by this mint, so it did not create it." };

  let args: { name: string; symbol: string; uri: string } | null = null;
  for (const ix of tx.transaction.message.instructions) {
    const program = ix.programId ?? (ix.programIdIndex !== undefined ? keys[ix.programIdIndex] : undefined);
    if (program !== PUMP_PROGRAM || !ix.data) continue;
    let data: Uint8Array;
    try {
      data = bs58.decode(ix.data);
    } catch {
      continue;
    }
    const decoded = decodeCreateV2Args(data);
    const firstAccount = ix.accounts?.[0] !== undefined ? keys[ix.accounts[0]] : undefined;
    if (decoded && firstAccount === p.mint) {
      args = decoded;
      break;
    }
  }
  if (!args) return { ok: false, reason: "The transaction did not create a Pump.fun token for this mint." };

  const curve = await p.rpc.getAccount(bondingCurveAddress(p.mint));
  const c = curve && curve.owner === PUMP_PROGRAM ? decodeBondingCurve(curve.data) : null;
  if (!c) return { ok: false, reason: "No Pump.fun bonding curve exists for this mint." };
  if (c.creator !== p.wallet) return { ok: false, reason: "The bonding curve's creator is not your connected wallet." };
  return { ok: true, ...args, blockTime: tx.blockTime };
}
