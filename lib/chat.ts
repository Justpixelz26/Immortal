import "./server-only.js";
import { z } from "zod";
import { streamText, isStepCount, type ToolSet } from "ai";
import { createGateway } from "@ai-sdk/gateway";
import { buildSystemPrompt, validateDna, type AgentDNA } from "./resurrect.js";
import { getAgent, rateHit, reserveInference, settleInference, DbUnavailable } from "./db.js";
import { serverEnv, chatConfigured } from "./env.js";
import { fail, limited, sameOrigin, readBody, BodyTooLarge, clientKey } from "./http.js";
import { ALLOWED_MODELS, type AllowedModel } from "./models.js";
import { foundingBySlug, foundingByIdentity, FOUNDING_LABEL } from "./agents/founding.js";
import { foundingTools, foundingSystemPrompt, MAX_STEPS, TOOL_OUTPUT_MAX_CHARS, MAX_TOOL_CALLS } from "./agents/tools.js";

/** Hosted chat limits. Shared by the route, the UI copy and the tests. */
export const CHAT_LIMITS = {
  maxMessages: 12,
  maxCharsEach: 2000,
  maxCharsTotal: 12_000,
  maxOutputTokens: 1000,
  ipPerMinute: 12,
  ipPerDay: 120,
  agentPerMinute: 40,
  agentPerDay: 800,
} as const;

export const chatInput = z
  .object({
    messages: z
      .array(
        z.object({
          role: z.enum(["user", "assistant"]),
          content: z.string().trim().min(1, "Messages cannot be empty").max(CHAT_LIMITS.maxCharsEach, `Each message is limited to ${CHAT_LIMITS.maxCharsEach} characters`),
        }),
      )
      .min(1, "Send at least one message")
      .max(CHAT_LIMITS.maxMessages, `At most ${CHAT_LIMITS.maxMessages} messages of history`),
  })
  .strict()
  .refine((v) => v.messages.reduce((n, m) => n + m.content.length, 0) <= CHAT_LIMITS.maxCharsTotal, {
    message: `The conversation is longer than ${CHAT_LIMITS.maxCharsTotal} characters. Start a new one.`,
  })
  .refine((v) => v.messages[v.messages.length - 1]?.role === "user", { message: "The last message must be yours" });

export type ChatInput = z.infer<typeof chatInput>;

export type { AllowedModel };

/** The DNA's preferred model when ContinuSI hosts it, otherwise the deployment default. */
export function pickModel(preferred: string | undefined | null, fallback = serverEnv().chatModelDefault): AllowedModel {
  return (
    ALLOWED_MODELS.find((m) => m.id === preferred) ??
    ALLOWED_MODELS.find((m) => m.id === fallback) ??
    ALLOWED_MODELS[0]
  );
}

/** Cost in USD from real token counts and the catalog price of the model. */
export function costUsd(model: AllowedModel, inputTokens: number, outputTokens: number): number {
  const i = Number.isFinite(inputTokens) && inputTokens > 0 ? inputTokens : 0;
  const o = Number.isFinite(outputTokens) && outputTokens > 0 ? outputTokens : 0;
  return i * model.inPerTok + o * model.outPerTok;
}

/** Rough token count for text when the provider reports none (aborted streams). Errs high. */
export const roughTokens = (chars: number) => Math.ceil(chars / 3.5);

export function parseDna(canonical: string | undefined): AgentDNA | null {
  if (!canonical) return null;
  try {
    const d = JSON.parse(canonical);
    return validateDna(d).length === 0 ? (d as AgentDNA) : null;
  } catch {
    return null;
  }
}

/**
 * Upper bound on one call's cost: one token per input character (real tokenisers average 3–4
 * characters) plus the full output allowance.
 */
export function worstCaseUsd(model: AllowedModel, inputChars: number, maxOutputTokens: number): number {
  return costUsd(model, Math.max(0, Math.ceil(inputChars)), Math.max(0, maxOutputTokens));
}

/**
 * Worst case for a tool-using reply: every step re-sends the prompt plus all tool output so far
 * (each tool result is capped at TOOL_OUTPUT_MAX_CHARS, at most MAX_TOOL_CALLS of them) and may
 * produce the full output allowance.
 */
export function toolWorstCaseUsd(model: AllowedModel, inputChars: number, maxOutputTokens: number, steps: number, tools: boolean): number {
  if (!tools || steps <= 1) return worstCaseUsd(model, inputChars, maxOutputTokens);
  const perStepInput = inputChars + MAX_TOOL_CALLS * (TOOL_OUTPUT_MAX_CHARS + 2000) + steps * maxOutputTokens * 4;
  return costUsd(model, steps * perStepInput, steps * maxOutputTokens);
}

export const BUDGET_SPENT_MESSAGE = "Chat is paused for today: this deployment has used its daily inference budget. It resets at midnight UTC.";
export const BUDGET_UNKNOWN_MESSAGE = "Chat is paused because today's spending could not be checked.";

/**
 * Streams one metered model call. The worst-case cost is reserved against the daily budget in
 * the registry before the model is called (atomic, so concurrent requests cannot overshoot), and
 * the reservation is settled with real usage on finish, abort or error. A reservation that is
 * never settled stays at its worst case, which keeps the budget conservative.
 */
export async function streamMetered(p: {
  req: Request;
  slug: string;
  model: AllowedModel;
  system: string;
  messages: ChatInput["messages"];
  temperature: number;
  maxOutputTokens: number;
  headers: Record<string, string>;
  label: string;
  /** Read-only tools (founding agents). With tools, up to `maxSteps` model calls run per reply. */
  tools?: ToolSet;
  maxSteps?: number;
}): Promise<Response> {
  const inputChars = p.system.length + p.messages.reduce((n, m) => n + m.content.length, 0);
  const steps = p.tools ? Math.max(1, p.maxSteps ?? MAX_STEPS) : 1;
  let reservation: number | null;
  try {
    reservation = await reserveInference(p.slug, p.model.id, toolWorstCaseUsd(p.model, inputChars, p.maxOutputTokens, steps, !!p.tools), serverEnv().chatDailyBudgetUsd);
  } catch (e) {
    if (e instanceof DbUnavailable) throw e;
    console.error(`${p.label}: could not reserve budget`, e);
    return fail(BUDGET_UNKNOWN_MESSAGE, 503, { budget: true });
  }
  if (reservation === null) return fail(BUDGET_SPENT_MESSAGE, 503, { budget: true });
  const id = reservation;

  let streamedChars = 0;
  let settled = false;
  const settle = async (inTok: number, outTok: number) => {
    if (settled) return;
    settled = true;
    try {
      await settleInference(id, inTok, outTok, costUsd(p.model, inTok, outTok));
    } catch (e) {
      // The reservation stays at its worst case, so the budget remains honest.
      console.error(`${p.label}: failed to settle inference`, e);
    }
  };

  try {
    const aiKey = serverEnv().aiKey;
    // An explicit key when set; otherwise the gateway provider authenticates with Vercel OIDC.
    const gateway = createGateway(aiKey ? { apiKey: aiKey } : {});
    const result = streamText({
      model: gateway(p.model.id),
      instructions: p.system,
      messages: p.messages,
      temperature: p.temperature,
      maxOutputTokens: p.maxOutputTokens,
      ...(p.tools ? { tools: p.tools, stopWhen: isStepCount(steps) } : {}),
      abortSignal: p.req.signal,
      maxRetries: 1,
      onChunk: ({ chunk }) => {
        if (chunk.type === "text-delta") streamedChars += chunk.text.length;
      },
      onEnd: async ({ totalUsage }) => {
        // Prefer the provider's real counts; fall back to a high estimate only when it reports none.
        await settle(totalUsage.inputTokens ?? roughTokens(inputChars), totalUsage.outputTokens ?? roughTokens(streamedChars));
      },
      onAbort: async () => {
        // Stopped by the visitor: the provider still billed what it produced. Log a high estimate.
        await settle(roughTokens(inputChars), roughTokens(streamedChars));
      },
      onError: async ({ error }) => {
        console.error(`${p.label}: model error`, error);
        // A failed call may still have been billed for its input and partial output.
        await settle(roughTokens(inputChars), roughTokens(streamedChars));
      },
    });
    return result.toTextStreamResponse({ headers: { "cache-control": "no-store", "x-content-type-options": "nosniff", ...p.headers } });
  } catch (e) {
    await settle(roughTokens(inputChars), roughTokens(streamedChars));
    throw e;
  }
}

export const UNAVAILABLE_MESSAGE = "Chat is unavailable: no AI provider is configured on this deployment.";

/** POST /api/agents/:slug/chat */
export async function handleChat(req: Request, slug: string): Promise<Response> {
  if (!sameOrigin(req)) return fail("Cross-site requests are not allowed.", 403);
  if (!chatConfigured()) return fail(UNAVAILABLE_MESSAGE, 503, { unavailable: true });

  let body: unknown;
  try {
    body = JSON.parse(await readBody(req, CHAT_LIMITS.maxCharsTotal * 4 + 4000));
  } catch (e) {
    if (e instanceof BodyTooLarge) return fail("Request is too large.", 413);
    return fail("Request body must be JSON.");
  }
  const parsed = chatInput.safeParse(body);
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Invalid request.", 400);

  try {
    const perMinute = await limited(req, "chat-min", 60, CHAT_LIMITS.ipPerMinute);
    if (perMinute) return perMinute;
    const perDay = await limited(req, "chat-day", 86_400, CHAT_LIMITS.ipPerDay);
    if (perDay) return fail("You have reached today's message limit. Try again tomorrow.", 429);

    const agent = await getAgent(slug);
    const founding = foundingBySlug(slug);
    if (!agent && !founding) return fail("Agent not found.", 404);
    if (agent && !agent.chatEnabled) return fail("Chat is turned off for this agent.", 503, { unavailable: true });
    const name = agent?.name ?? founding!.dna.name;
    const budgetSlug = agent?.slug ?? founding!.slug;

    if (!(await rateHit(`chat-agent-min:${budgetSlug}`, 60, CHAT_LIMITS.agentPerMinute)))
      return fail(`${name} is answering a lot of people right now. Try again in a minute.`, 429);
    if (!(await rateHit(`chat-agent-day:${budgetSlug}`, 86_400, CHAT_LIMITS.agentPerDay)))
      return fail(`${name} has reached today's message limit.`, 429);

    // A registry agent speaks from its stored DNA. A founding agent that is not yet published speaks
    // from its canonical founding DNA and is labelled as such.
    const dna = agent ? parseDna(agent.dnaCanonical) : founding!.dna;
    if (!dna) return fail("This agent's stored DNA could not be read, so it cannot speak.", 500);
    // Research tools only for the founding identities themselves (matched by identityId, not by name or slug).
    const tooled = agent ? foundingByIdentity(dna.identityId) : founding;

    const model = pickModel(dna.model.preferred);
    const headers: Record<string, string> = { "x-immortal-model": model.id, "x-immortal-model-label": model.label };
    if (!agent) headers["x-immortal-founding"] = FOUNDING_LABEL;
    if (tooled) headers["x-immortal-tools"] = "read-only";
    return await streamMetered({
      req,
      slug: budgetSlug,
      model,
      system: tooled ? foundingSystemPrompt(dna, tooled.slug, !!agent && agent.preservation === "preserved") : buildSystemPrompt(dna, "ContinuSI"),
      messages: parsed.data.messages,
      temperature: dna.model.temperature,
      maxOutputTokens: Math.min(dna.model.maxOutputTokens, CHAT_LIMITS.maxOutputTokens),
      headers,
      label: "chat",
      ...(tooled ? { tools: foundingTools(tooled.slug, { client: clientKey(req) }), maxSteps: MAX_STEPS } : {}),
    });
  } catch (e) {
    if (e instanceof DbUnavailable) return fail("The ContinuSI registry is not configured on this deployment.", 503);
    console.error("chat: failed", e);
    return fail("The agent could not answer. Try again.", 500);
  }
}
