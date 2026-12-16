import "../server-only.js";

export type FetchLike = typeof fetch;

export class SourceError extends Error {
  constructor(readonly source: string, message: string, readonly status?: number) {
    super(`${source}: ${message}`);
  }
}

const MAX_BYTES = 2_000_000;

/**
 * GET JSON from a third-party data source with a timeout, a size cap, no redirects, and one
 * retry with backoff on 503/429 (TwitterAPI.io does not bill 503s). Never logs headers (keys).
 */
export async function getJson<T = unknown>(
  source: string,
  url: string,
  opts: { fetch?: FetchLike; headers?: Record<string, string>; timeoutMs?: number; retries?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<T> {
  const f = opts.fetch ?? fetch;
  const retries = opts.retries ?? 1;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt++) {
    let r: Response;
    try {
      r = await f(url, {
        headers: { accept: "application/json", ...(opts.headers ?? {}) },
        signal: AbortSignal.timeout(opts.timeoutMs ?? 8000),
        cache: "no-store",
        redirect: "error",
      });
    } catch (e) {
      throw new SourceError(source, (e as Error).name === "TimeoutError" || (e as Error).name === "AbortError" ? "timed out" : "unreachable");
    }
    if ((r.status === 503 || r.status === 429) && attempt < retries) {
      await sleep(500 * 2 ** attempt);
      continue;
    }
    if (!r.ok) throw new SourceError(source, `answered ${r.status}`, r.status);
    const text = await r.text();
    if (text.length > MAX_BYTES) throw new SourceError(source, "response too large");
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new SourceError(source, "returned invalid JSON");
    }
  }
}

export const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : null;
};
export const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
export const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
export const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
