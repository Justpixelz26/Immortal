import "../server-only.js";
import { z } from "zod";
import { EnvError, serverEnv } from "../env.js";

/**
 * Founding-agent configuration. Genesis rules come from GENESIS_RULES (JSON); every field is
 * optional and falls back to the defaults below. The caps keep Helius free-plan credit use modest:
 * with the defaults one genesis-indexer run makes at most
 *   1 getSignaturesForAddress + maxTransactionsPerRun getTransaction
 *   + 1 getMultipleAccounts + maxEnrichPerRun getSignaturesForAddress (curve activity)
 *   + getTokenLargestAccounts for qualifying launches only
 * = at most ~23 RPC calls per minute, usually fewer.
 */
export const GenesisRulesSchema = z
  .object({
    // Qualification: Genesis only lists launches with real activity.
    minTransactions: z.number().int().min(1).max(100).default(10),
    minMarketCapUsd: z.number().min(0).default(3000),
    // Optional extra rules; each is only checked when set away from its default.
    minCurveProgressPct: z.number().min(0).max(100).default(0),
    maxCurveProgressPct: z.number().min(0).max(100).default(100),
    maxTop10HolderPct: z.number().min(0).max(100).default(100),
    minRealSolReserves: z.number().min(0).default(0),
    excludeCompleted: z.boolean().default(false),
    // Budget caps.
    signaturesPerRun: z.number().int().min(1).max(100).default(25),
    maxTransactionsPerRun: z.number().int().min(0).max(25).default(5),
    maxEnrichPerRun: z.number().int().min(0).max(20).default(8),
    maxWebhookCreates: z.number().int().min(1).max(200).default(50),
    // Check a launch once it is at least this old, recheck non-qualifying ones every recheckMinutes, give up after maxAgeMinutes.
    enrichAfterSeconds: z.number().int().min(0).max(86_400).default(120),
    recheckMinutes: z.number().int().min(1).max(1_440).default(10),
    maxAgeMinutes: z.number().int().min(1).max(10_080).default(60),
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
