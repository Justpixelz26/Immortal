/**
 * Import guard for server modules (replaces Next.js "server-only"). Server libraries hold the
 * registry secret and provider keys; if one is ever bundled for a browser, fail loudly at load.
 */
const g = globalThis as { window?: unknown; document?: unknown };
if (typeof g.window !== "undefined" && typeof g.document !== "undefined") {
  throw new Error("lib/ is server-only and must never be bundled for the browser.");
}
export {};
