import "../server-only.js";
import bs58 from "bs58";
import { PUMP_PROGRAM, CREATE_V2_DISC } from "../create/pump-layout.js";
import { pubkeyAt } from "../create/solana-rpc.js";
import { clean } from "./store.js";
import { arr, obj, num, str } from "./fetch.js";

/**
 * Parses Pump.fun `create` / `create_v2` instructions (IDL in @pump-fun/pump-sdk 4.3.1) from
 * transactions in the three shapes Genesis receives: Solana RPC `getTransaction` json encoding,
 * Helius raw webhooks (same shape), and Helius enhanced webhooks (instructions with programId and
 * account addresses). Top-level and inner (CPI) instructions are both scanned.
 */

export const CREATE_DISC = [24, 30, 200, 40, 5, 28, 7, 119];
/** PDA ["mint-authority"] of the Pump program. Every create instruction includes it, trades do not. */
export const PUMP_MINT_AUTHORITY = "TSLvdd1pWpHVjahSpsvCXUbgwsL3JAcvokwaKt1eokM";

export interface PumpCreate {
  signature: string;
  slot: number | null;
  blockTime: number | null;
  instruction: "create" | "create_v2";
  mint: string;
  bondingCurve: string;
  associatedBondingCurve: string;
  user: string;
  creator: string;
  name: string;
  symbol: string;
  uri: string;
  mayhemMode: boolean | null;
}

interface CreateArgs {
  instruction: "create" | "create_v2";
  name: string;
  symbol: string;
  uri: string;
  creator: string;
  mayhemMode: boolean | null;
}

const starts = (d: Uint8Array, disc: number[]) => d.length >= 8 && disc.every((b, i) => d[i] === b);

function borshString(d: Uint8Array, o: number, max: number): { value: string; next: number } | null {
  if (o + 4 > d.length) return null;
  const len = new DataView(d.buffer, d.byteOffset, d.byteLength).getUint32(o, true);
  if (len > max || o + 4 + len > d.length) return null;
  return { value: new TextDecoder("utf-8", { fatal: false }).decode(d.subarray(o + 4, o + 4 + len)), next: o + 4 + len };
}

/** Decodes the instruction data of create/create_v2. Null for anything else or malformed data. */
export function decodeCreateData(data: Uint8Array): CreateArgs | null {
  const kind = starts(data, CREATE_DISC) ? "create" : starts(data, CREATE_V2_DISC) ? "create_v2" : null;
  if (!kind) return null;
  const name = borshString(data, 8, 256);
  if (!name) return null;
  const symbol = borshString(data, name.next, 64);
  if (!symbol) return null;
  const uri = borshString(data, symbol.next, 1024);
  if (!uri || uri.next + 32 > data.length) return null;
  const creator = pubkeyAt(data, uri.next);
  const mayhemMode = kind === "create_v2" && uri.next + 33 <= data.length ? data[uri.next + 32] === 1 : null;
  return { instruction: kind, name: clean(name.value, 64), symbol: clean(symbol.value, 16), uri: clean(uri.value, 300), creator, mayhemMode };
}

function decodeB58(data: unknown): Uint8Array | null {
  if (typeof data !== "string" || !data || data.length > 4000) return null;
  try {
    return bs58.decode(data);
  } catch {
    return null;
  }
}

function build(args: CreateArgs, accounts: string[], sig: string, slot: number | null, blockTime: number | null): PumpCreate | null {
  // create: mint, mint_authority, bonding_curve, associated_bonding_curve, global, mpl_token_metadata, metadata, user, …
  // create_v2: mint, mint_authority, bonding_curve, associated_bonding_curve, global, user, …
  const userIdx = args.instruction === "create" ? 7 : 5;
  if (accounts.length <= userIdx || accounts.some((a) => typeof a !== "string")) return null;
  return {
    signature: sig,
    slot,
    blockTime,
    instruction: args.instruction,
    mint: accounts[0],
    bondingCurve: accounts[2],
    associatedBondingCurve: accounts[3],
    user: accounts[userIdx],
    creator: args.creator,
    name: args.name,
    symbol: args.symbol,
    uri: args.uri,
    mayhemMode: args.mayhemMode,
  };
}

/** getTransaction (json encoding) or a Helius raw webhook entry. */
export function createsFromRawTx(tx: unknown): PumpCreate[] {
  const t = obj(tx);
  const transaction = obj(t.transaction);
  const message = obj(transaction.message);
  const meta = obj(t.meta);
  if (meta.err) return []; // failed transactions created nothing
  const sig = str(arr(transaction.signatures)[0]);
  if (!sig) return [];
  const loaded = obj(meta.loadedAddresses);
  const keys = [
    ...arr(message.accountKeys).map((k) => (typeof k === "string" ? k : str(obj(k).pubkey) ?? "")),
    ...arr(loaded.writable).map(String),
    ...arr(loaded.readonly).map(String),
  ];
  const slot = num(t.slot);
  const blockTime = num(t.blockTime);
  const ixs: unknown[] = [...arr(message.instructions)];
  for (const inner of arr(meta.innerInstructions)) ixs.push(...arr(obj(inner).instructions));
  const out: PumpCreate[] = [];
  for (const raw of ixs) {
    const ix = obj(raw);
    const pid = typeof ix.programIdIndex === "number" ? keys[ix.programIdIndex] : str(ix.programId);
    if (pid !== PUMP_PROGRAM) continue;
    const data = decodeB58(ix.data);
    const args = data && decodeCreateData(data);
    if (!args) continue;
    const accounts = arr(ix.accounts).map((a) => (typeof a === "number" ? keys[a] : String(a)));
    const c = build(args, accounts, sig, slot, blockTime);
    if (c) out.push(c);
  }
  return out;
}

/** Helius enhanced webhook entry: { signature, slot, timestamp, instructions: [{ programId, accounts, data, innerInstructions }] }. */
export function createsFromEnhancedTx(tx: unknown): PumpCreate[] {
  const t = obj(tx);
  const sig = str(t.signature);
  if (!sig || t.transactionError) return [];
  const ixs: unknown[] = [];
  for (const raw of arr(t.instructions)) {
    ixs.push(raw);
    ixs.push(...arr(obj(raw).innerInstructions));
  }
  const out: PumpCreate[] = [];
  for (const raw of ixs) {
    const ix = obj(raw);
    if (ix.programId !== PUMP_PROGRAM) continue;
    const data = decodeB58(ix.data);
    const args = data && decodeCreateData(data);
    if (!args) continue;
    const c = build(args, arr(ix.accounts).map(String), sig, num(t.slot), num(t.timestamp));
    if (c) out.push(c);
  }
  return out;
}

/** A webhook body: an array of raw or enhanced transactions. Unknown shapes are ignored. Deduplicated by mint. */
export function createsFromWebhook(body: unknown, max = 50): PumpCreate[] {
  const list = Array.isArray(body) ? body : arr(obj(body).transactions);
  const seen = new Set<string>();
  const out: PumpCreate[] = [];
  for (const tx of list.slice(0, 500)) {
    const t = obj(tx);
    const found = t.transaction ? createsFromRawTx(t) : createsFromEnhancedTx(t);
    for (const c of found) {
      if (seen.has(c.mint)) continue;
      seen.add(c.mint);
      out.push(c);
      if (out.length >= max) return out;
    }
  }
  return out;
}
