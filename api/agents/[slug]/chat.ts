import { handleChat } from "../../../lib/chat.js";
import { fail, param, run } from "../../../lib/http.js";

/** POST /api/agents/:slug/chat — streamed, metered chat with a published agent (text stream). */
export async function POST(req: Request): Promise<Response> {
  return run(async () => {
    const slug = param(req, "/api/agents/:slug/chat", "slug");
    if (!slug || !/^[a-z0-9-]{1,64}$/.test(slug)) return fail("Agent not found.", 404);
    return handleChat(req, slug);
  });
}
