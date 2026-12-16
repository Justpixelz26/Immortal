import { getAvatar, DbUnavailable } from "../../lib/db.js";
import { limited, param } from "../../lib/http.js";

const SAFE = new Set(["image/webp", "image/png", "image/jpeg"]);

/** GET /api/avatar/:slug — the agent's image bytes (the DNA commits to their SHA-256). */
export async function GET(req: Request): Promise<Response> {
  // Generous: a gallery page loads many avatars, and responses are immutable and CDN-cached.
  const slug = param(req, "/api/avatar/:slug", "slug");
  if (!slug || !/^[a-z0-9-]{1,64}$/.test(slug)) return new Response("Not found", { status: 404 });
  try {
    const rl = await limited(req, "avatar", 60, 300);
    if (rl) return rl;
    const a = await getAvatar(slug);
    if (!a || !SAFE.has(a.mime)) return new Response("Not found", { status: 404, headers: { "cache-control": "public, max-age=60" } });
    return new Response(new Uint8Array(a.bytes), {
      headers: {
        "content-type": a.mime,
        "content-length": String(a.bytes.length),
        // An agent's image is bound to its DNA fingerprint and never changes for a slug.
        "cache-control": "public, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
      },
    });
  } catch (e) {
    if (e instanceof DbUnavailable) return new Response("Registry unavailable", { status: 503 });
    return new Response("Error", { status: 500 });
  }
}
