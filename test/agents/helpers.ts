import bs58 from "bs58";
import type { ResearchItem, ResearchStore } from "../../lib/agents/store.js";
import { CREATE_DISC } from "../../lib/agents/pump-parse.js";
import { CREATE_V2_DISC, PUMP_PROGRAM } from "../../lib/create/pump-layout.js";
import { borshStr, concat, key, pk, u64 } from "../create/helpers.js";

export { key };

/** In-memory ResearchStore mirroring immortal_list_research ordering (newest observation first). */
export function memStore(): ResearchStore & { items: ResearchItem[]; pruned: [string, string][] } {
  const items: ResearchItem[] = [];
  const pruned: [string, string][] = [];
  return {
    items,
    pruned,
    async insert(xs) {
      for (const x of xs) items.push({ ...x, id: items.length + 1 });
      return xs.length;
    },
    async list(agent, limit = 50, kind = null) {
      return items
        .filter((i) => i.agent === agent && (!kind || i.kind === kind))
        .sort((a, b) => b.observedAt.localeCompare(a.observedAt) || (b.id ?? 0) - (a.id ?? 0))
        .slice(0, limit);
    },
    async prune(agent, olderThan) {
      pruned.push([agent, olderThan]);
      return 2;
    },
  };
}

export function createData(p: { name: string; symbol: string; uri: string; creator: string; v2?: boolean; mayhem?: boolean }): Uint8Array {
  return concat(
    Uint8Array.from(p.v2 ? CREATE_V2_DISC : CREATE_DISC),
    borshStr(p.name),
    borshStr(p.symbol),
    borshStr(p.uri),
    pk(p.creator),
    ...(p.v2 ? [Uint8Array.from([p.mayhem ? 1 : 0, 0, 0, 0])] : []),
  );
}

export interface CreateFixture {
  sig: string;
  mint: string;
  curve: string;
  ata: string;
  user: string;
  creator: string;
  name: string;
  symbol: string;
  blockTime: number;
  v2?: boolean;
  inner?: boolean;
}

export function fixture(seed: number, blockTime: number, extra: Partial<CreateFixture> = {}): CreateFixture {
  return {
    sig: bs58.encode(Uint8Array.from({ length: 64 }, (_, i) => (seed * 13 + i) % 256)),
    mint: key(seed + 100),
    curve: key(seed + 200),
    ata: key(seed + 300),
    user: key(seed + 400),
    creator: key(seed + 400),
    name: `Token ${seed}`,
    symbol: `TK${seed}`,
    blockTime,
    ...extra,
  };
}

/** getTransaction json-encoded transaction (also the Helius raw webhook shape). */
export function rawTx(f: CreateFixture) {
  const filler = (n: number) => key(900 + n);
  // create: mint, mint_authority, bonding_curve, associated_bonding_curve, global, mpl_token_metadata, metadata, user
  // create_v2: mint, mint_authority, bonding_curve, associated_bonding_curve, global, user
  const accounts = f.v2 ? [f.mint, filler(1), f.curve, f.ata, filler(2), f.user] : [f.mint, filler(1), f.curve, f.ata, filler(2), filler(3), filler(4), f.user];
  const keys = [f.user, ...accounts.filter((a) => a !== f.user), PUMP_PROGRAM, key(950)];
  const idx = (a: string) => keys.indexOf(a);
  const ix = { programIdIndex: idx(PUMP_PROGRAM), accounts: accounts.map(idx), data: bs58.encode(createData({ name: f.name, symbol: f.symbol, uri: "https://ipfs.io/ipfs/x", creator: f.creator, v2: f.v2 })) };
  const outer = { programIdIndex: keys.indexOf(key(950)), accounts: [0], data: "1" };
  return {
    slot: 1000 + f.blockTime,
    blockTime: f.blockTime,
    meta: { err: null, innerInstructions: f.inner ? [{ index: 0, instructions: [ix] }] : [], loadedAddresses: { writable: [], readonly: [] } },
    transaction: { signatures: [f.sig], message: { accountKeys: keys, header: { numRequiredSignatures: 1 }, instructions: f.inner ? [outer] : [ix] } },
  };
}

/** Bonding curve account with real reserves (layout from lib/create/pump-layout.ts). */
export function curveData(p: { realToken: bigint; realSol: bigint; complete?: boolean; creator: string }) {
  return concat(
    Uint8Array.from([23, 183, 248, 55, 96, 216, 172, 96]),
    u64(1_073_000_000_000_000n - (793_100_000_000_000n - p.realToken)),
    u64(30_000_000_000n + p.realSol),
    u64(p.realToken),
    u64(p.realSol),
    u64(1_000_000_000_000_000n),
    Uint8Array.from([p.complete ? 1 : 0]),
    pk(p.creator),
    Uint8Array.from([0, 0]),
    new Uint8Array(32),
    u64(0n),
  );
}

export function mintData(supply: bigint, decimals = 6) {
  const b = new Uint8Array(82);
  b.set(u64(supply), 36);
  b[44] = decimals;
  b[45] = 1;
  return b;
}

export const b64 = (d: Uint8Array) => Buffer.from(d).toString("base64");
