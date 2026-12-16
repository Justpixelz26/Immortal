import { describe, it, expect, afterEach, vi } from "vitest";
import { readEnv, serverEnv, networks, assertPumpLaunch, assertBtcInscribe, EnvError, GateError } from "../../lib/env.js";
import { routeParams } from "../../lib/http.js";

afterEach(() => vi.unstubAllEnvs());

describe("network gating (docs/ARCHITECTURE.md)", () => {
  it("defaults: Pump.fun devnet, Bitcoin signet, launches and inscriptions allowed there", () => {
    const n = networks();
    expect(n.pump).toMatchObject({ network: "devnet", launchAllowed: true });
    expect(n.btc).toMatchObject({ network: "signet", inscribeAllowed: true });
    expect(() => assertPumpLaunch("devnet")).not.toThrow();
    expect(() => assertPumpLaunch("mainnet")).toThrow(GateError);
  });

  it("mainnet launch needs IMMORTAL_PUMP_NETWORK=mainnet AND PUMP_MAINNET_ENABLED=true; one alone fails closed", () => {
    vi.stubEnv("IMMORTAL_PUMP_NETWORK", "mainnet");
    expect(networks().pump.launchAllowed).toBe(false);
    expect(() => assertPumpLaunch("mainnet")).toThrow(/disabled/);
    expect(() => assertPumpLaunch("devnet")).toThrow(/use Solana mainnet/);
    vi.stubEnv("PUMP_MAINNET_ENABLED", "true");
    expect(() => assertPumpLaunch("mainnet")).not.toThrow();
    vi.unstubAllEnvs();
    vi.stubEnv("PUMP_MAINNET_ENABLED", "true"); // flag alone does nothing
    expect(networks().pump.network).toBe("devnet");
  });

  it("mainnet inscriptions need IMMORTAL_BTC_NETWORK=mainnet AND BTC_MAINNET_ENABLED=true; test networks always", () => {
    expect(() => assertBtcInscribe("mainnet")).toThrow(GateError);
    expect(() => assertBtcInscribe("signet")).not.toThrow();
    expect(() => assertBtcInscribe("testnet4")).not.toThrow();
    vi.stubEnv("BTC_MAINNET_ENABLED", "true");
    expect(() => assertBtcInscribe("mainnet")).toThrow(GateError);
    vi.stubEnv("IMMORTAL_BTC_NETWORK", "mainnet");
    expect(() => assertBtcInscribe("mainnet")).not.toThrow();
  });
});

describe("env validation", () => {
  it("names every invalid variable", () => {
    try {
      readEnv({ IMMORTAL_PUMP_NETWORK: "mainet", CHAT_DAILY_BUDGET_USD: "lots", SUPABASE_URL: "ftp://x", IMMORTAL_SERVER_SECRET: "short" });
      throw new Error("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(EnvError);
      const names = (e as EnvError).problems.map((p) => p.split(":")[0]);
      expect(names).toEqual(expect.arrayContaining(["IMMORTAL_PUMP_NETWORK", "CHAT_DAILY_BUDGET_USD", "SUPABASE_URL", "IMMORTAL_SERVER_SECRET"]));
    }
  });

  it("derives Helius RPC URLs from HELIUS_API_KEY unless explicit URLs are set", () => {
    vi.stubEnv("HELIUS_API_KEY", "k-123");
    expect(serverEnv().rpc).toEqual({ mainnet: "https://mainnet.helius-rpc.com/?api-key=k-123", devnet: "https://devnet.helius-rpc.com/?api-key=k-123" });
    vi.stubEnv("SOLANA_RPC_MAINNET", "https://rpc.example.com");
    expect(serverEnv().rpc.mainnet).toBe("https://rpc.example.com");
  });

  it("the dev store is never active in production", () => {
    vi.stubEnv("IMMORTAL_DEV_STORE", "1");
    expect(serverEnv().devStore).toBe(true);
    vi.stubEnv("VERCEL_ENV", "production");
    expect(serverEnv().devStore).toBe(false);
  });
});

describe("routeParams", () => {
  const r = (u: string) => new Request(`https://x.test${u}`);
  it("reads dynamic segments from the path", () => {
    expect(routeParams(r("/api/agents/fer-ry/chat"), "/api/agents/:slug/chat")).toEqual({ slug: "fer-ry" });
    expect(routeParams(r("/api/agents/fer-ry/chat/"), "/api/agents/:slug/chat")).toEqual({ slug: "fer-ry" });
    expect(routeParams(r("/api/agents/fer-ry/dna"), "/api/agents/:slug/chat")).toBeNull();
    expect(routeParams(r("/api/agents/%E0%A4%A"), "/api/agents/:slug")).toBeNull();
  });
  it("falls back to the query parameter Vercel adds after a rewrite", () => {
    expect(routeParams(r("/api/agents/[slug]/chat?slug=abc"), "/api/agents/:slug/chat")).toEqual({ slug: "abc" });
    expect(routeParams(r("/api/agents_slug_chat?slug=abc"), "/api/agents/:slug/chat")).toEqual({ slug: "abc" });
  });
});
