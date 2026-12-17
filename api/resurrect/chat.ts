import { z } from "zod";
import { buildSystemPrompt, verifyDnaBytes, DNA_MAX_BYTES } from "../../lib/resurrect.js";
import { rateHit, DbUnavailable } from "../../lib/db.js";
import { chatConfigured } from "../../lib/env.js";
import { fail, limited, sameOrigin, readBody, BodyTooLarge, run } from "../../lib/http.js";
import { CHAT_LIMITS, chatInput, pickModel, streamMetered, UNAVAILABLE_MESSAGE } from "../../lib/chat.js";

/** Spend for every recovered agent is pooled under one slug in the inference log (a reserved handle). */
const SLUG = "resurrect";

const input = z
  .object({
    dna: z.string().min(2, "Include the DNA").max(DNA_MAX_BYTES, `DNA is limited to ${DNA_MAX_BYTES} bytes`),
    messages: z.unknown(),
  })
  .strict();

/**
 * POST /api/resurrect/chat
 * Body: { dna: "<exact canonical DNA text>", messages: [{ role, content }] }
 *
 * The DNA comes from the visitor, so it is verified again here (schema 2.0, canonical form) before
 * it shapes a system prompt. Legacy 1.0 files must be upgraded first. The agent gets no tools and no wallet; its instructions are fenced as data.
 */
export async function POST(req: Request): Promise<Response> {
  return run(() => chat(req));
}

async function chat(req: Request): Promise<Response> {
  if (!sameOrigin(req)) return fail("Cross-site requests are not allowed.", 403);
  if (!chatConfigured()) return fail(UNAVAILABLE_MESSAGE, 503, { unavailable: true });

  let body: unknown;
  try {
    body = JSON.parse(await readBody(req, DNA_MAX_BYTES * 2 + CHAT_LIMITS.maxCharsTotal * 4 + 4000));
  } catch (e) {
    if (e instanceof BodyTooLarge) return fail("Request is too large.", 413);
    return fail("Request body must be JSON.");
  }
  const outer = input.safeParse(body);
  if (!outer.success) return fail(outer.error.issues[0]?.message ?? "Invalid request.", 400);
  const conv = chatInput.safeParse({ messages: outer.data.messages });
  if (!conv.success) return fail(conv.error.issues[0]?.message ?? "Invalid request.", 400);

  const bytes = new TextEncoder().encode(outer.data.dna);
  if (bytes.length > DNA_MAX_BYTES) return fail(`DNA is limited to ${DNA_MAX_BYTES} bytes.`, 413);
  const v = await verifyDnaBytes(bytes);
  if (!v.ok || !v.dna) return fail(`This DNA did not verify: ${v.issues[0]?.message ?? "unknown problem"}.`, 422);
  if (v.secrets.some((s) => s.severity === "block"))
    return fail("This DNA contains what looks like a credential, so ContinuSI will not run it. You can still run it yourself with the CLI.", 422);
  const dna = v.dna;

  try {
    const perMinute = await limited(req, "resurrect-chat-min", 60, CHAT_LIMITS.ipPerMinute);
    if (perMinute) return perMinute;
    const perDay = await limited(req, "resurrect-chat-day", 86_400, CHAT_LIMITS.ipPerDay);
    if (perDay) return fail("You have reached today's message limit. Try again tomorrow.", 429);
    if (!(await rateHit(`chat-agent-min:${SLUG}`, 60, CHAT_LIMITS.agentPerMinute)))
      return fail("Recovered agents are answering a lot of people right now. Try again in a minute.", 429);
    if (!(await rateHit(`chat-agent-day:${SLUG}`, 86_400, CHAT_LIMITS.agentPerDay)))
      return fail("Recovered agents have reached today's message limit on this deployment.", 429);

    const model = pickModel(dna.model.preferred);
    return await streamMetered({
      req,
      slug: SLUG,
      model,
      system: buildSystemPrompt(dna, "ContinuSI Resurrect"),
      messages: conv.data.messages,
      temperature: dna.model.temperature,
      maxOutputTokens: Math.min(dna.model.maxOutputTokens, CHAT_LIMITS.maxOutputTokens),
      headers: { "x-immortal-model": model.id, "x-immortal-model-label": model.label, "x-immortal-fingerprint": v.fingerprint },
      label: "resurrect chat",
    });
  } catch (e) {
    if (e instanceof DbUnavailable) return fail("The ContinuSI registry is not configured on this deployment, so usage cannot be metered.", 503);
    console.error("resurrect chat: failed", e);
    return fail("The agent could not answer. Try again.", 500);
  }
}
