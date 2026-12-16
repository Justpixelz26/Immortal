/**
 * Minimal Solana JSON-RPC client over fetch. No web3.js on the server path, so it is easy to
 * test with a mocked fetch and cheap to cold-start on Vercel.
 */
import bs58 from "bs58";

export type FetchLike = typeof fetch;

export class RpcError extends Error {
  constructor(message: string, readonly code?: number) {
    super(message);
  }
}

export interface RawAccount {
  owner: string;
  lamports: number;
  data: Uint8Array;
  executable: boolean;
}

export interface RpcClient {
  call<T>(method: string, params: unknown[]): Promise<T>;
  getAccount(address: string): Promise<RawAccount | null>;
  getSignaturesForAddress(address: string, opts?: { before?: string; limit?: number }): Promise<{ signature: string; err: unknown; blockTime: number | null }[]>;
  getTransaction(signature: string): Promise<RpcTransaction | null>;
}

export interface RpcTransaction {
  slot: number;
  blockTime: number | null;
  meta: { err: unknown; logMessages?: string[] | null } | null;
  transaction: {
    signatures: string[];
    message: {
      accountKeys: (string | { pubkey: string; signer: boolean; writable: boolean })[];
      header?: { numRequiredSignatures: number };
      instructions: { programIdIndex?: number; programId?: string; accounts?: number[]; data?: string }[];
    };
  };
}

export function rpcClient(endpoint: string, f: FetchLike = fetch, timeoutMs = 8000): RpcClient {
  let id = 0;
  async function call<T>(method: string, params: unknown[]): Promise<T> {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    let r: Response;
    try {
      r = await f(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
        signal: ctrl.signal,
        cache: "no-store",
      });
    } catch (e) {
      throw new RpcError(`Solana RPC unreachable (${(e as Error).name === "AbortError" ? "timed out" : (e as Error).message})`);
    } finally {
      clearTimeout(t);
    }
    if (r.status === 429) throw new RpcError("Solana RPC is rate limiting requests", 429);
    if (!r.ok) throw new RpcError(`Solana RPC answered ${r.status}`, r.status);
    const j = (await r.json()) as { result?: T; error?: { message: string; code: number } };
    if (j.error) throw new RpcError(`Solana RPC error: ${j.error.message}`, j.error.code);
    return j.result as T;
  }
  return {
    call,
    async getAccount(address) {
      const res = await call<{ value: { owner: string; lamports: number; data: [string, string]; executable: boolean } | null }>("getAccountInfo", [
        address,
        { encoding: "base64", commitment: "confirmed" },
      ]);
      if (!res?.value) return null;
      return { owner: res.value.owner, lamports: res.value.lamports, executable: res.value.executable, data: b64ToBytes(res.value.data[0]) };
    },
    getSignaturesForAddress(address, opts = {}) {
      return call("getSignaturesForAddress", [address, { limit: opts.limit ?? 1000, before: opts.before, commitment: "confirmed" }]);
    },
    getTransaction(signature) {
      return call("getTransaction", [signature, { encoding: "json", commitment: "confirmed", maxSupportedTransactionVersion: 1 }]);
    },
  };
}

export function b64ToBytes(b64: string): Uint8Array {
  return Uint8Array.from(Buffer.from(b64, "base64"));
}

export const pubkeyAt = (data: Uint8Array, offset: number) => bs58.encode(data.subarray(offset, offset + 32));

export function u64At(data: Uint8Array, offset: number): bigint {
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(offset, true);
}

/** Account keys as plain strings for legacy and v0 json-encoded transactions. */
export const accountKeys = (tx: RpcTransaction) => tx.transaction.message.accountKeys.map((k) => (typeof k === "string" ? k : k.pubkey));

/** Signer keys: the first `numRequiredSignatures` account keys. */
export function signerKeys(tx: RpcTransaction): string[] {
  const keys = accountKeys(tx);
  const n = tx.transaction.message.header?.numRequiredSignatures ?? tx.transaction.signatures.length;
  return keys.slice(0, n);
}
