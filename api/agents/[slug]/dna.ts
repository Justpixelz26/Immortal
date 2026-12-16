import { fail, limited, param, run } from "../../../lib/http.js";
import { getAgent } from "../../../lib/db.js";
import { sha256Hex } from "../../../lib/resurrect.js";

/** GET /api/agents/:slug/dna — the exact canonical DNA bytes whose SHA-256 is the agent's fingerprint. */
export async function GET(req: Request): Promise<Response> {
  return run(async () => {
    const rl = await limited(req, "dna", 60, 30);
    if (rl) return rl;
    const slug = param(req, "/api/agents/:slug/dna", "slug");
    if (!slug || !/^[a-z0-9-]{1,64}$/.test(slug)) return fail("Agent not found.", 404);
    const agent = await getAgent(slug);
    if (!agent?.dnaCanonical) return fail("Agent not found.", 404);
    const bytes = new TextEncoder().encode(agent.dnaCanonical);
    const fp = await sha256Hex(bytes);
    if (fp !== agent.fingerprint.toLowerCase()) return fail("Stored DNA does not match its fingerprint. It will not be served.", 500);
    return new Response(bytes, {
      headers: {
        "content-type": "application/json",
        "content-length": String(bytes.length),
        "content-disposition": `attachment; filename="${agent.slug.replace(/[^a-z0-9-]/g, "")}.dna.json"`,
        "x-immortal-fingerprint": fp,
        "x-content-type-options": "nosniff",
        "cache-control": "public, max-age=300",
      },
    });
  });
}
