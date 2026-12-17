import "./server-only.js";
import { z } from "zod";
import type { BtcNet, SolNetwork } from "./types.js";

/**
 * Every environment variable ContinuSI reads, validated with zod. Values are read on each call
 * (cheap) so tests and `vercel env pull` changes apply without restarts. Secrets never leave
 * this module except to the server code that needs them; /api/health reports only booleans.
 */

const flag = z
  .enum(["true", "false", "1", "0", ""])
  .optional()
  .transform((v) => v === "true" || v === "1");
const optUrl = (name: string) =>
  z
    .string()
    .optional()
    .transform((v) => (v ? v.trim() : ""))
    .refine((v) => v === "" || /^https?:\/\/[^\s]+$/.test(v), { message: `${name} must be an http(s) URL` });
const optStr = z
  .string()
  .optional()
  .transform((v) => (v ? v.trim() : ""));

export const EnvSchema = z.object({
  // Public site (used to pin the wallet-signing domain and permanent metadata URIs).
  IMMORTAL_SITE_URL: optUrl("IMMORTAL_SITE_URL"),
  // Registry (Supabase project, schema `immortal`, accessed through public.immortal_* RPCs).
  SUPABASE_URL: optUrl("SUPABASE_URL"),
  SUPABASE_ANON_KEY: optStr,
  IMMORTAL_SERVER_SECRET: optStr.refine((v) => v === "" || v.length >= 32, { message: "IMMORTAL_SERVER_SECRET must be at least 32 characters" }),
  IMMORTAL_DEV_STORE: flag,
  IMMORTAL_DEV_STORE_PATH: optStr,
  // Networks and gates.
  IMMORTAL_PUMP_NETWORK: z.enum(["devnet", "mainnet", ""]).optional().transform((v) => (v === "mainnet" ? "mainnet" : "devnet") as SolNetwork),
  PUMP_MAINNET_ENABLED: flag,
  IMMORTAL_BTC_NETWORK: z
    .enum(["signet", "testnet4", "mainnet", ""])
    .optional()
    .transform((v) => (v === "mainnet" || v === "testnet4" ? v : "signet") as BtcNet),
  BTC_MAINNET_ENABLED: flag,
  // Solana data.
  HELIUS_API_KEY: optStr,
  SOLANA_RPC_MAINNET: optUrl("SOLANA_RPC_MAINNET"),
  SOLANA_RPC_DEVNET: optUrl("SOLANA_RPC_DEVNET"),
  JUPITER_API_KEY: optStr,
  // Bitcoin data (mempool.space-compatible Esplora; ord server for mainnet content cross-check).
  BTC_ESPLORA_MAINNET: optUrl("BTC_ESPLORA_MAINNET"),
  BTC_ESPLORA_SIGNET: optUrl("BTC_ESPLORA_SIGNET"),
  BTC_ESPLORA_TESTNET4: optUrl("BTC_ESPLORA_TESTNET4"),
  ORD_SERVER_MAINNET: optUrl("ORD_SERVER_MAINNET"),
  // AI (Vercel AI Gateway: OIDC on Vercel, or an explicit key).
  AI_GATEWAY_API_KEY: optStr,
  CHAT_MODEL_DEFAULT: optStr,
  CHAT_DAILY_BUDGET_USD: z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === "" ? 5 : Number(v)))
    .refine((n) => Number.isFinite(n) && n >= 0 && n <= 1000, { message: "CHAT_DAILY_BUDGET_USD must be a number from 0 to 1000" }),
  // Scheduling (Supabase pg_cron + pg_net call /api/cron/<job> with this bearer token).
  CRON_SECRET: optStr.refine((v) => v === "" || v.length >= 24, { message: "CRON_SECRET must be at least 24 characters" }),
  // Oracle X/Twitter data through TwitterAPI.io (off until a key is set). X_PROVIDER_API_KEY is accepted as an alias.
  TWITTERAPI_IO_KEY: optStr,
  X_PROVIDER: optStr,
  /** The owner's Solana wallet: the only wallet that may publish the founding agents (Genesis, Oracle, Atlas). */
  FOUNDER_WALLET: optStr,
  X_PROVIDER_API_KEY: optStr,
  ORACLE_SOCIAL_QUERIES_PER_RUN: z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === "" ? 1 : Number(v)))
    .refine((n) => Number.isInteger(n) && n >= 0 && n <= 5, { message: "ORACLE_SOCIAL_QUERIES_PER_RUN must be an integer from 0 to 5" }),
  // Genesis: Helius webhook shared secret (sent by Helius as the Authorization header) and rules (JSON, see lib/agents/config.ts).
  HELIUS_WEBHOOK_AUTH: optStr.refine((v) => v === "" || v.length >= 24, { message: "HELIUS_WEBHOOK_AUTH must be at least 24 characters" }),
  GENESIS_RULES: optStr,
  // Atlas: wallet investigations per UTC day across the deployment (each costs Helius Wallet API credits).
  ATLAS_DAILY_LIMIT: z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === "" ? 40 : Number(v)))
    .refine((n) => Number.isInteger(n) && n >= 0 && n <= 10_000, { message: "ATLAS_DAILY_LIMIT must be an integer from 0 to 10000" }),
  // Platform (set by Vercel).
  VERCEL: optStr,
  VERCEL_ENV: optStr,
  VERCEL_OIDC_TOKEN: optStr,
  VERCEL_PROJECT_PRODUCTION_URL: optStr,
  NODE_ENV: optStr,
});

export type RawEnv = z.infer<typeof EnvSchema>;

export class EnvError extends Error {
  constructor(readonly problems: string[]) {
    super(`Server configuration is invalid: ${problems.join("; ")}`);
  }
}

/** Parses process.env. Throws EnvError listing every invalid variable by name. */
export function readEnv(source: Record<string, string | undefined> = process.env): RawEnv {
  const r = EnvSchema.safeParse(source);
  if (!r.success) throw new EnvError(r.error.issues.map((i) => `${i.path.join(".") || "env"}: ${i.message}`));
  return r.data;
}

const isProduction = (e: RawEnv) => e.VERCEL_ENV === "production" || e.VERCEL_ENV === "preview" || e.NODE_ENV === "production";

/** The resolved server configuration. */
export function serverEnv() {
  const e = readEnv();
  const heliusMain = e.HELIUS_API_KEY ? `https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(e.HELIUS_API_KEY)}` : "";
  const heliusDev = e.HELIUS_API_KEY ? `https://devnet.helius-rpc.com/?api-key=${encodeURIComponent(e.HELIUS_API_KEY)}` : "";
  return {
    siteUrl: e.IMMORTAL_SITE_URL,
    supabaseUrl: e.SUPABASE_URL.replace(/\/+$/, ""),
    supabaseAnon: e.SUPABASE_ANON_KEY,
    serverSecret: e.IMMORTAL_SERVER_SECRET,
    /** Local JSON store for development without Supabase. Never active in production. */
    devStore: !isProduction(e) && e.IMMORTAL_DEV_STORE,
    aiKey: e.AI_GATEWAY_API_KEY,
    chatModelDefault: e.CHAT_MODEL_DEFAULT || "anthropic/claude-haiku-5.5",
    chatDailyBudgetUsd: e.CHAT_DAILY_BUDGET_USD,
    rpc: {
      mainnet: e.SOLANA_RPC_MAINNET || heliusMain || "https://api.mainnet-beta.solana.com",
      devnet: e.SOLANA_RPC_DEVNET || heliusDev || "https://api.devnet.solana.com",
    } as Record<SolNetwork, string>,
    heliusKey: e.HELIUS_API_KEY,
    jupiterKey: e.JUPITER_API_KEY,
    esplora: { mainnet: e.BTC_ESPLORA_MAINNET, signet: e.BTC_ESPLORA_SIGNET, testnet4: e.BTC_ESPLORA_TESTNET4 } as Record<BtcNet, string>,
    ordMainnet: e.ORD_SERVER_MAINNET,
    cronSecret: e.CRON_SECRET,
    /** TwitterAPI.io key for Oracle social search (TWITTERAPI_IO_KEY, or the generic X_PROVIDER_API_KEY). */
    twitterApiKey: e.TWITTERAPI_IO_KEY || (e.X_PROVIDER === "" || /twitterapi/i.test(e.X_PROVIDER) ? e.X_PROVIDER_API_KEY : ""),
    xProvider: e.TWITTERAPI_IO_KEY || (e.X_PROVIDER_API_KEY && (e.X_PROVIDER === "" || /twitterapi/i.test(e.X_PROVIDER))) ? "twitterapi.io" : "",
    oracleSocialQueriesPerRun: e.ORACLE_SOCIAL_QUERIES_PER_RUN,
    heliusWebhookAuth: e.HELIUS_WEBHOOK_AUTH,
    genesisRulesJson: e.GENESIS_RULES,
    atlasDailyLimit: e.ATLAS_DAILY_LIMIT,
    founderWallet: e.FOUNDER_WALLET || null,
    production: isProduction(e),
    vercel: e.VERCEL === "1",
    oidc: !!e.VERCEL_OIDC_TOKEN,
    vercelProductionHost: e.VERCEL_PROJECT_PRODUCTION_URL,
  };
}
export type ServerEnv = ReturnType<typeof serverEnv>;

/**
 * Network gating, exactly per docs/ARCHITECTURE.md:
 * - Pump.fun launches use devnet by default. Mainnet launches need IMMORTAL_PUMP_NETWORK=mainnet
 *   AND PUMP_MAINNET_ENABLED=true; mainnet selected without the flag fails closed (no launches).
 *   Token lookup/attach is read-only and works on mainnet and devnet regardless.
 * - New Bitcoin inscriptions use signet by default. Mainnet needs IMMORTAL_BTC_NETWORK=mainnet AND
 *   BTC_MAINNET_ENABLED=true. Reading and verifying mainnet inscriptions is always allowed.
 */
export function networks() {
  const e = readEnv();
  const pumpNetwork = e.IMMORTAL_PUMP_NETWORK;
  const pumpLaunchAllowed = pumpNetwork === "devnet" || e.PUMP_MAINNET_ENABLED;
  const btcNetwork = e.IMMORTAL_BTC_NETWORK;
  const btcInscribeAllowed = btcNetwork !== "mainnet" || e.BTC_MAINNET_ENABLED;
  return {
    pump: {
      network: pumpNetwork,
      launchAllowed: pumpLaunchAllowed,
      reason: pumpLaunchAllowed ? null : "Mainnet launches are disabled on this deployment (PUMP_MAINNET_ENABLED is not true).",
    },
    btc: {
      network: btcNetwork,
      inscribeAllowed: btcInscribeAllowed,
      reason: btcInscribeAllowed ? null : "Mainnet inscriptions are disabled on this deployment (BTC_MAINNET_ENABLED is not true).",
    },
  };
}

/** Throws unless a Pump.fun launch on `network` is allowed. */
export function assertPumpLaunch(network: SolNetwork): void {
  const n = networks().pump;
  if (network !== n.network) throw new GateError(`Launches on this deployment use Solana ${n.network}.`, 422);
  if (!n.launchAllowed) throw new GateError(n.reason!, 403);
}

/** Throws unless broadcasting a new inscription on `network` is allowed. Test networks are always allowed. */
export function assertBtcInscribe(network: BtcNet): void {
  if (network !== "mainnet") return;
  const n = networks().btc;
  if (n.network !== "mainnet" || !n.inscribeAllowed) throw new GateError("Mainnet inscriptions are disabled on this deployment.", 403);
}

export class GateError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export const dbConfigured = (e: ServerEnv = serverEnv()) => e.devStore || (!!e.supabaseUrl && !!e.supabaseAnon && !!e.serverSecret);
/** AI Gateway auth: an explicit key, or Vercel OIDC (injected automatically on Vercel deployments). */
export const chatConfigured = (e: ServerEnv = serverEnv()) => !!e.aiKey || e.vercel || e.oidc;
