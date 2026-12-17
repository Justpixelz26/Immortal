/** Models ContinuSI will run in hosted chat. Prices are USD per token from the Vercel AI Gateway catalog (Dec 2026). */
export const ALLOWED_MODELS = [
  { id: "anthropic/claude-haiku-5.5", label: "Claude Haiku 5.5", note: "Fast and inexpensive", inPerTok: 0.0000001, outPerTok: 0.0000005 },
  { id: "anthropic/claude-sonnet-5.5", label: "Claude Sonnet 5.5", note: "Deeper reasoning, about 20× the cost", inPerTok: 0.000002, outPerTok: 0.00001 },
  { id: "openai/gpt-5-mini", label: "GPT-5 mini", note: "OpenAI alternative", inPerTok: 0.00000025, outPerTok: 0.000002 },
] as const;
export type AllowedModelId = (typeof ALLOWED_MODELS)[number]["id"];
export type AllowedModel = (typeof ALLOWED_MODELS)[number];
