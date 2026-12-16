import "../server-only.js";
import { z } from "zod";
import { EnvError, serverEnv } from "../env.js";

/**
 * Founding-agent configuration. Genesis rules come from GENESIS_RULES (JSON); every field is
 * optional and falls back to the defaults below. The caps keep Helius free-plan credit use modest:
 * with the defaults one genesis-indexer run makes at most
 *   1 getSignaturesForAddress + maxTransactionsPerRun getTransaction
 *   + 1 getMultipleAccounts + maxEnrichPerRun getTokenLargestAccounts
 * = 11 RPC calls per minute (about 16k per day).
 */
export const GenesisRulesSchema = z
  .object({
    // Rules (evaluated on each enriched launch; a launch "passes" when every rule passes).
    minCurveProgressPct: z.number().min(0).max(100).default(0),
    maxCurveProgressPct: z.number().min(0).max(100).default(100),
    maxTop10HolderPct: z.number().min(0).max(100).default(60),
    minRealSolReserves: z.number().min(0).default(0),
    excludeCompleted: z.boolean().default(false),
    // Budget caps.
    signaturesPerRun: z.number().int().min(1).max(100).default(25),
    maxTransactionsPerRun: z.number().int().min(0).max(25).default(5),
    maxEnrichPerRun: z.number().int().min(0).max(20).default(4),
    maxWebhookCreates: z.number().int().min(1).max(200).default(50),
    // Enrich a launch once it is at least this old (so the curve has had time to trade) and not older than maxAgeMinutes.
    enrichAfterSeconds: z.number().int().min(0).max(86_400).default(300),
    maxAgeMinutes: z.number().int().min(1).max(10_080).default(120),
  })
  .strict();

export type GenesisRules = z.infer<typeof GenesisRulesSchema>;

export function genesisRules(json: string = serverEnv().genesisRulesJson): GenesisRules {
  if (!json) return GenesisRulesSchema.parse({});
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new EnvError(["GENESIS_RULES: must be a JSON object"]);
  }
  const r = GenesisRulesSchema.safeParse(raw);
  if (!r.success) throw new EnvError(r.error.issues.map((i) => `GENESIS_RULES: ${i.path.join(".") || "rules"} ${i.message}`));
  return r.data;
}

/** Retention per founding agent (prune cron job). */
export const RETENTION = {
  genesis: "3 days",
  oracle: "14 days",
  atlas: "30 days",
} as const;

export const ATLAS_LIMITS = {
  /** Wallet API calls per investigation (each 100 Helius credits). */
  maxApiCalls: 8,
  maxDepth: 2,
  maxCounterparties: 6,
  expandPerLevel: 2,
  maxNodes: 25,
  maxEdges: 40,
  cacheHours: 6,
  ipPerHour: 6,
} as const;

export const ORACLE_LIMITS = {
  maxPools: 20,
  maxNarratives: 8,
  maxEvidencePerNarrative: 10,
  tweetsPerQuery: 20,
  /** Live social searches from chat per UTC day across the deployment. */
  chatSocialPerDay: 60,
} as const;

export const FOUNDING_SLUGS = ["genesis", "oracle", "atlas"] as const;
export type FoundingSlug = (typeof FOUNDING_SLUGS)[number];
export const isFoundingSlug = (s: string): s is FoundingSlug => (FOUNDING_SLUGS as readonly string[]).includes(s);
