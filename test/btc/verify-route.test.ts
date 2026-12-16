import { describe, it, expect, vi, beforeEach } from "vitest";
import type { AgentRecord } from "../../lib/types.js";
import type { Retrieved } from "../../lib/resurrect.js";
import { sampleAgent } from "./fixtures.js";

/* ---------------------------------------------------------------- mocks */
const store = vi.hoisted(() => ({ agent: null as AgentRecord | null, writes: [] as Record<string, unknown>[] }));
const chain = vi.hoisted(() => ({ next: null as null | ((id: string) => Promise<Retrieved>) }));

vi.mock("../../lib/db.js", () => ({
  DbUnavailable: class extends Error {},
  rateHit: async () => true,
  getAgent: async (slug: string) => (store.agent && store.agent.slug === slug ? { ...store.agent } : null),
  setPreservation: async (_slug: string, p: Record<string, unknown>) => {
    store.writes.push(p);
    const clean = Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined && v !== null));
    store.agent = { ...store.agent!, ...clean } as AgentRecord;
    return { ...store.agent, dnaCanonical: undefined };
  },
}));
vi.mock("../../lib/resurrect.js", async (orig) => {
  const real = await orig<typeof import("../../lib/resurrect.js")>();
  return { ...real, retrieveInscription: vi.fn((id: string) => chain.next!(id)) };
});

const { POST } = await import("../../api/agents/[slug]/verify.js");
const { verifyAgentInscription } = await import("../../lib/verify.js");
const real = await vi.importActual<typeof import("../../lib/resurrect.js")>("../../lib/resurrect.js");

/* ---------------------------------------------------------------- helpers */
const REVEAL = "9f".repeat(32);
const ID = `${REVEAL}i0`;

function retrieved(bytes: Uint8Array, over: Partial<Retrieved> = {}): Retrieved {
  return { inscriptionId: ID, network: "signet", txid: REVEAL, contentType: "application/json", bytes, confirmed: false, blockHeight: null, blockTime: null, sources: ["mempool.space"], txidVerified: true, contentCommitted: true, warnings: [], ...over };
}

async function call(body: unknown, slug = "ferryman") {
  const req = new Request(`http://localhost/api/agents/${slug}/verify`, { method: "POST", headers: { "content-type": "application/json", host: "localhost" }, body: JSON.stringify(body) });
  const res = await POST(req);
  return { status: res.status, data: await res.json() };
}

// tip height for confirmations
globalThis.fetch = (async (u: RequestInfo | URL) => {
  if (String(u).endsWith("/blocks/tip/height")) return new Response("271036");
  return new Response("not mocked", { status: 500 });
}) as typeof fetch;

let agent: AgentRecord;
let dna: Uint8Array;
beforeEach(async () => {
  agent = await sampleAgent();
  dna = new TextEncoder().encode(agent.dnaCanonical!);
  store.agent = { ...agent };
  store.writes = [];
});

describe("POST /api/agents/[slug]/verify", () => {
  it("unconfirmed matching inscription → pending, with ids", async () => {
    chain.next = async () => retrieved(dna);
    const r = await call({ inscriptionId: ID, network: "signet" });
    expect(r.status).toBe(200);
    expect(r.data.outcome).toBe("pending");
    expect(store.writes[0]).toMatchObject({ preservation: "pending", inscriptionId: ID, revealTxid: REVEAL, btcNetwork: "signet" });
    expect(r.data.check).toMatchObject({ matches: true, confirmed: false, confirmations: 0 });
    expect(store.agent!.preservation).toBe("pending");
  });

  it("confirmed matching inscription → preserved with block height and block time", async () => {
    chain.next = async () => retrieved(dna, { confirmed: true, blockHeight: 271_034, blockTime: "2026-12-16T10:00:00.000Z" });
    const r = await call({ inscriptionId: ID, network: "signet" });
    expect(r.data.outcome).toBe("preserved");
    expect(store.writes[0]).toMatchObject({ preservation: "preserved", blockHeight: 271_034, inscribedAt: "2026-12-16T10:00:00.000Z" });
    expect(r.data.check.confirmations).toBe(3);
    // re-verification by anyone, with no body, reads the inscription on record
    const again = await call({});
    expect(again.data.outcome).toBe("preserved");
  });

  it("a new inscription with different bytes is rejected and never attached", async () => {
    const other = new TextEncoder().encode(agent.dnaCanonical!.replace("Ferryman", "Ferrymen"));
    chain.next = async () => retrieved(other, { confirmed: true, blockHeight: 1, blockTime: "2026-12-16T10:00:00.000Z" });
    const r = await call({ inscriptionId: ID, network: "signet" });
    expect(r.status).toBe(422);
    expect(r.data.outcome).toBe("rejected");
    expect(store.writes).toHaveLength(0);
    expect(store.agent!.inscriptionId).toBeNull();
  });

  it("wrong content type is rejected even when bytes match", async () => {
    chain.next = async () => retrieved(dna, { contentType: "text/plain;charset=utf-8", confirmed: true, blockHeight: 1, blockTime: "2026-12-16T10:00:00.000Z" });
    const r = await call({ inscriptionId: ID, network: "signet" });
    expect(r.status).toBe(422);
    expect(r.data.check.reasons.join(" ")).toMatch(/application\/json/);
    expect(store.writes).toHaveLength(0);
  });

  it("the inscription on record no longer matching → mismatch", async () => {
    store.agent = { ...agent, inscriptionId: ID, revealTxid: REVEAL, btcNetwork: "signet", preservation: "pending" };
    chain.next = async () => retrieved(new TextEncoder().encode("{}"));
    const r = await call({});
    expect(r.data.outcome).toBe("mismatch");
    expect(store.writes).toEqual([{ preservation: "mismatch", blockHeight: null, inscribedAt: null }]);
  });

  it("a preserved agent cannot be re-attached to another inscription", async () => {
    store.agent = { ...agent, inscriptionId: ID, revealTxid: REVEAL, btcNetwork: "signet", preservation: "preserved", blockHeight: 5 };
    chain.next = async () => retrieved(dna, { inscriptionId: `${"aa".repeat(32)}i0` });
    const r = await call({ inscriptionId: `${"aa".repeat(32)}i0`, network: "signet" });
    expect(r.status).toBe(409);
    expect(store.writes).toHaveLength(0);
  });

  it("unknown transaction → 404 not_found, nothing written", async () => {
    chain.next = async () => {
      throw new Error("mempool.space answered 404 for /signet/api/tx/x/hex");
    };
    const r = await call({ inscriptionId: ID, network: "signet" });
    expect(r.status).toBe(404);
    expect(r.data.outcome).toBe("not_found");
    expect(store.writes).toHaveLength(0);
  });

  it("an unproven witness commitment changes nothing", async () => {
    chain.next = async () => retrieved(dna, { contentCommitted: false, confirmed: true, blockHeight: 9, blockTime: "2026-12-16T10:00:00.000Z" });
    const r = await call({ inscriptionId: ID, network: "signet" });
    expect(r.status).toBe(502);
    expect(store.writes).toHaveLength(0);
  });

  it("validates input: bad id, another test network, unknown agent", async () => {
    expect((await call({ inscriptionId: "nope", network: "signet" })).status).toBe(400);
    expect((await call({ inscriptionId: ID, network: "testnet4" })).status).toBe(400);
    expect((await call({ inscriptionId: ID, network: "signet" }, "nobody")).status).toBe(404);
  });

  it("ignores a body larger than the cap", async () => {
    const req = new Request("http://localhost/api/agents/ferryman/verify", { method: "POST", headers: { host: "localhost" }, body: "x".repeat(5000) });
    expect((await POST(req)).status).toBe(413);
  });
});

describe("mainnet reads are always allowed", () => {
  it("a signet deployment may attach a mainnet proof (real chain data, cannot be faked cheaply)", async () => {
    const MAIN = `${"ee".repeat(32)}i0`;
    chain.next = async () => retrieved(dna, { inscriptionId: MAIN, txid: "ee".repeat(32), network: "mainnet", confirmed: true, blockHeight: 271_034, blockTime: "2026-12-16T10:00:00.000Z" });
    const r = await call({ inscriptionId: MAIN, network: "mainnet" });
    expect(r.status).toBe(200);
    expect(r.data.outcome).toBe("preserved");
    expect(store.writes[0]).toMatchObject({ btcNetwork: "mainnet", inscriptionId: MAIN });
  });
});

describe("verifyAgentInscription on a mainnet deployment (H2)", () => {
  const MAIN_ID = `${"bb".repeat(32)}i0`;
  function deps(r: Retrieved, tip: number | null = 1000) {
    return {
      getAgent: async () => ({ ...store.agent! }),
      setPreservation: async (_s: string, p: Record<string, unknown>) => {
        store.writes.push(p);
        store.agent = { ...store.agent!, ...p } as AgentRecord;
        return store.agent;
      },
      retrieve: async () => ({ retrieved: r, commitTxid: "cc".repeat(32) }),
      verifyBytes: real.verifyDnaBytes,
      tipHeight: async () => tip,
      deploymentNetwork: "mainnet" as const,
    };
  }

  it("refuses a signet inscription as a new attachment", async () => {
    const r = await verifyAgentInscription("ferryman", { inscriptionId: ID, network: "signet" }, deps(retrieved(dna)));
    expect(r.status).toBe(400);
    expect(store.writes).toHaveLength(0);
  });

  it("a mainnet proof replaces a preserved signet record", async () => {
    store.agent = { ...agent, inscriptionId: ID, revealTxid: REVEAL, btcNetwork: "signet", preservation: "preserved", blockHeight: 5 };
    const r = await verifyAgentInscription(
      "ferryman",
      { inscriptionId: MAIN_ID },
      deps(retrieved(dna, { inscriptionId: MAIN_ID, txid: "bb".repeat(32), network: "mainnet", confirmed: true, blockHeight: 990, blockTime: "2026-12-16T10:00:00.000Z" })),
    );
    expect(r.body.outcome).toBe("preserved");
    expect(store.agent).toMatchObject({ btcNetwork: "mainnet", inscriptionId: MAIN_ID, commitTxid: "cc".repeat(32), blockHeight: 990 });
  });

  it("a preserved mainnet record is final", async () => {
    store.agent = { ...agent, inscriptionId: MAIN_ID, revealTxid: "bb".repeat(32), btcNetwork: "mainnet", preservation: "preserved", blockHeight: 5 };
    const other = `${"dd".repeat(32)}i0`;
    const r = await verifyAgentInscription("ferryman", { inscriptionId: other }, deps(retrieved(dna, { inscriptionId: other })));
    expect(r.status).toBe(409);
  });

  it("mainnet needs 3 confirmations before preserved", async () => {
    const one = await verifyAgentInscription(
      "ferryman",
      { inscriptionId: MAIN_ID },
      deps(retrieved(dna, { inscriptionId: MAIN_ID, confirmed: true, blockHeight: 1000, blockTime: "2026-12-16T10:00:00.000Z" }), 1000),
    );
    expect(one.body.outcome).toBe("pending");
    expect(store.writes.at(-1)).toMatchObject({ preservation: "pending", blockHeight: null });
    const three = await verifyAgentInscription(
      "ferryman",
      { inscriptionId: MAIN_ID },
      deps(retrieved(dna, { inscriptionId: MAIN_ID, confirmed: true, blockHeight: 998, blockTime: "2026-12-16T10:00:00.000Z" }), 1000),
    );
    expect(three.body.outcome).toBe("preserved");
  });
});
