import "./server-only.js";
import { createHash } from "node:crypto";
import { rateHit, DbUnavailable } from "./db.js";
import { EnvError, GateError } from "./env.js";

export const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(data, { status, headers: { "cache-control": "no-store", ...headers } });
export const fail = (message: string, status = 400, extra: Record<string, unknown> = {}) => json({ error: message, ...extra }, status);

/** Anonymised client key for rate limiting (never stored raw). On Vercel the first X-Forwarded-For hop is set by the platform. */
export function clientKey(req: Request): string {
  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || req.headers.get("x-real-ip") || "unknown";
  return createHash("sha256").update(`immortal:${ip}`).digest("hex").slice(0, 24);
}

export async function limited(req: Request, name: string, windowSeconds: number, limit: number): Promise<Response | null> {
  const ok = await rateHit(`${name}:${clientKey(req)}`, windowSeconds, limit);
  return ok ? null : fail("Too many requests. Wait a minute and try again.", 429);
}

/** Rejects cross-site POSTs from browsers. */
export function sameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  try {
    return new URL(origin).host === (req.headers.get("host") ?? new URL(req.url).host);
  } catch {
    return false;
  }
}

export class BodyTooLarge extends Error {
  constructor(public readonly limit: number) {
    super(`Request body is larger than ${limit} bytes.`);
  }
}

/**
 * Reads a request body as text with a hard byte cap, streaming so a chunked or lying
 * content-length cannot make the server buffer more than `maxBytes`.
 */
export async function readBody(req: Request, maxBytes: number): Promise<string> {
  const declared = Number(req.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > maxBytes) throw new BodyTooLarge(maxBytes);
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new BodyTooLarge(maxBytes);
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    buf.set(c, o);
    o += c.byteLength;
  }
  return new TextDecoder().decode(buf);
}

/** Capped JSON body. Returns a ready error Response on failure. */
export async function readJson<T = unknown>(req: Request, maxBytes: number): Promise<{ ok: true; value: T } | { ok: false; res: Response }> {
  let text: string;
  try {
    text = await readBody(req, maxBytes);
  } catch (e) {
    if (e instanceof BodyTooLarge) return { ok: false, res: fail("Request is too large.", 413) };
    return { ok: false, res: fail("Could not read the request.", 400) };
  }
  try {
    return { ok: true, value: (text ? JSON.parse(text) : null) as T };
  } catch {
    return { ok: false, res: fail("Request body must be JSON.", 400) };
  }
}

/**
 * Path parameters for Vercel Functions with dynamic file names (api/agents/[slug]/chat.ts).
 * `pattern` mirrors the public path, e.g. "/api/agents/:slug/chat". The pathname is the source of
 * truth; when a platform rewrite changed it, the same-named query parameter Vercel adds is used.
 * Returns null when nothing matches.
 */
export function routeParams(req: Request, pattern: string): Record<string, string> | null {
  const url = new URL(req.url);
  const fromPath = matchPath(url.pathname, pattern);
  // A bracketed value means the platform handed us the file path; the real value is in the query.
  if (fromPath && !Object.values(fromPath).some((v) => /^\[.+\]$/.test(v))) return fromPath;
  const names = pattern.split("/").filter((s) => s.startsWith(":")).map((s) => s.slice(1));
  const out: Record<string, string> = {};
  for (const n of names) {
    const v = url.searchParams.get(n);
    if (!v) return null;
    out[n] = v;
  }
  return names.length ? out : null;
}

function matchPath(pathname: string, pattern: string): Record<string, string> | null {
  const path = pathname.replace(/\/+$/, "") || "/";
  const want = pattern.split("/");
  const got = path.split("/");
  if (want.length !== got.length) return null;
  const out: Record<string, string> = {};
  for (let i = 0; i < want.length; i++) {
    if (want[i].startsWith(":")) {
      let v: string;
      try {
        v = decodeURIComponent(got[i]);
      } catch {
        return null;
      }
      if (!v) return null;
      out[want[i].slice(1)] = v;
    } else if (want[i] !== got[i]) return null;
  }
  return out;
}

/** Runs a route body: configuration and gate errors become clear responses, nothing internal leaks. */
export async function run(fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof EnvError) {
      console.error(e.message);
      return fail("This deployment is misconfigured.", 500, { config: e.problems.map((p) => p.split(":")[0]) });
    }
    if (e instanceof GateError) return fail(e.message, e.status);
    if (e instanceof DbUnavailable) return fail(e.message, 503);
    console.error("unhandled", e);
    return fail("Something went wrong on the server.", 500);
  }
}

/** One path parameter, or null. */
export const param = (req: Request, pattern: string, name: string): string | null => routeParams(req, pattern)?.[name] ?? null;
