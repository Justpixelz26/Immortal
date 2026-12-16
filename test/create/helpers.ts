import bs58 from "bs58";
import type { RpcClient, RawAccount, RpcTransaction } from "../../lib/create/solana-rpc.js";

export const key = (seed: number) => bs58.encode(Uint8Array.from({ length: 32 }, (_, i) => (seed * 31 + i * 7 + 1) % 256));

export function borshStr(s: string): Uint8Array {
  const b = new TextEncoder().encode(s);
  const out = new Uint8Array(4 + b.length);
  new DataView(out.buffer).setUint32(0, b.length, true);
  out.set(b, 4);
  return out;
}
export const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) (out.set(p, o), (o += p.length));
  return out;
};
export const u64 = (n: bigint) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n, true);
  return b;
};
export const u16 = (n: number) => {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, n, true);
  return b;
};
export const u32 = (n: number) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
};
export const pk = (s: string) => bs58.decode(s);

/** SPL mint base (82 bytes). */
export function mintBase(supply: bigint, decimals: number): Uint8Array {
  const b = new Uint8Array(82);
  b.set(u64(supply), 36);
  b[44] = decimals;
  b[45] = 1;
  return b;
}

/** Token-2022 mint with a TokenMetadata extension. */
export function token2022Mint(p: { supply: bigint; decimals: number; name: string; symbol: string; uri: string; mint: string; authority: string }) {
  const base = new Uint8Array(166);
  base.set(mintBase(p.supply, p.decimals), 0);
  base[165] = 1; // account type: mint
  const pointer = concat(u16(18), u16(64), pk(p.authority), pk(p.mint));
  const metaVal = concat(pk(p.authority), pk(p.mint), borshStr(p.name), borshStr(p.symbol), borshStr(p.uri), u32(0));
  const meta = concat(u16(19), u16(metaVal.length), metaVal);
  return concat(base, pointer, meta);
}

export function bondingCurveData(p: { creator: string; vToken: bigint; vQuote: bigint; supply: bigint; complete?: boolean }) {
  return concat(
    Uint8Array.from([23, 183, 248, 55, 96, 216, 172, 96]),
    u64(p.vToken), u64(p.vQuote), u64(0n), u64(0n), u64(p.supply),
    Uint8Array.from([p.complete ? 1 : 0]), pk(p.creator), Uint8Array.from([0, 0]), new Uint8Array(32), u64(0n),
  );
}

export function mockRpc(p: {
  accounts?: Record<string, RawAccount>;
  sigs?: Record<string, { signature: string; err: null; blockTime: number }[]>;
  txs?: Record<string, RpcTransaction>;
  fail?: boolean;
}): RpcClient & { calls: string[] } {
  const calls: string[] = [];
  const guard = (m: string) => {
    calls.push(m);
    if (p.fail) throw new Error("Solana RPC unreachable (timed out)");
  };
  return {
    calls,
    async call() {
      throw new Error("not mocked");
    },
    async getAccount(a) {
      guard(`getAccount:${a}`);
      return p.accounts?.[a] ?? null;
    },
    async getSignaturesForAddress(a, o) {
      guard(`sigs:${a}:${o?.before ?? ""}`);
      const all = p.sigs?.[a] ?? [];
      const start = o?.before ? all.findIndex((s) => s.signature === o.before) + 1 : 0;
      return all.slice(start, start + (o?.limit ?? 1000));
    },
    async getTransaction(s) {
      guard(`tx:${s}`);
      return p.txs?.[s] ?? null;
    },
  };
}

export function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
