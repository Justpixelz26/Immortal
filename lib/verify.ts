/**
 * Verification of an agent's Bitcoin inscription. Pure logic with injected dependencies so it
 * can be tested offline. Writes only what the chain proves:
 *  - bytes match + unconfirmed  → pending
 *  - bytes match + confirmed    → preserved (block height, block time)
 *  - bytes differ               → mismatch, but only for the inscription already on record;
 *                                 a new, non-matching inscription is never attached.
 * New attachments are accepted on the deployment's own Bitcoin network, or on Bitcoin mainnet
 * (reading/verifying mainnet is always allowed and a mainnet inscription cannot be faked cheaply);
 * a free test-network inscription can never claim an agent on a mainnet deployment. A preserved test-network record may be
 * replaced by a mainnet proof; any other preserved record is final. "Preserved" needs
 * MIN_CONFIRMATIONS on mainnet; fewer confirmations stay "pending".
 */
import type { AgentRecord, BtcNet, Preservation } from "./types.js";
import type { Retrieved, Verification } from "./resurrect.js";
import type { PreservationUpdate } from "./db.js";

export interface VerifyDeps {
  getAgent(slug: string): Promise<AgentRecord | null>;
  setPreservation(slug: string, p: PreservationUpdate): Promise<AgentRecord>;
  retrieve(id: string, net: BtcNet): Promise<{ retrieved: Retrieved; commitTxid: string | null }>;
  verifyBytes(bytes: Uint8Array, fingerprint: string): Promise<Verification>;
  tipHeight(net: BtcNet): Promise<number | null>;
  /** The deployment's Bitcoin network (IMMORTAL_BTC_NETWORK). New test-network attachments must use it. */
  deploymentNetwork: BtcNet;
}

/** Confirmations required before an inscription counts as preserved. */
export const MIN_CONFIRMATIONS: Record<BtcNet, number> = { mainnet: 3, signet: 1, testnet4: 1 };

export interface VerifyInput {
  inscriptionId?: unknown;
  network?: unknown;
}

export interface VerifyResult {
  status: number;
  body: {
    error?: string;
    outcome?: "pending" | "preserved" | "mismatch" | "not_found" | "rejected";
    agent?: AgentRecord;
    check?: {
      inscriptionId: string;
      network: BtcNet;
      revealTxid: string;
      commitTxid: string | null;
      confirmed: boolean;
      blockHeight: number | null;
      blockTime: string | null;
      confirmations: number | null;
      tipHeight: number | null;
      contentType: string | null;
      bytes: number;
      fingerprint: string;
      expectedFingerprint: string;
      matches: boolean;
      reasons: string[];
      checkedAt: string;
    };
  };
}

const ID = /^[0-9a-f]{64}i\d+$/;
/** A downgrade clears what the chain no longer proves. */
const MISMATCH: PreservationUpdate = { preservation: "mismatch", blockHeight: null, inscribedAt: null };

export async function verifyAgentInscription(slug: string, input: VerifyInput, d: VerifyDeps): Promise<VerifyResult> {
  const agent = await d.getAgent(slug);
  if (!agent) return { status: 404, body: { error: "Agent not found" } };

  const given = typeof input.inscriptionId === "string" ? input.inscriptionId.trim().toLowerCase() : null;
  if (given && !ID.test(given)) return { status: 400, body: { error: "An inscription ID looks like 64 hex characters, then i and a number, for example …a1b2i0" } };
  const id = given ?? agent.inscriptionId;
  if (!id) return { status: 400, body: { error: "This agent has no inscription on record yet. Provide an inscription ID." } };

  const onRecord = !!agent.inscriptionId && id === agent.inscriptionId;
  let net: BtcNet;
  if (onRecord && agent.btcNetwork) net = agent.btcNetwork;
  else {
    if (input.network === "mainnet") net = "mainnet";
    else if (input.network === undefined || input.network === null || input.network === d.deploymentNetwork) net = d.deploymentNetwork;
    else return { status: 400, body: { error: `This deployment attaches inscriptions on Bitcoin ${d.deploymentNetwork} (or mainnet) only.` } };
  }

  // A mainnet proof may supersede a test-network record; anything else that is preserved is final.
  const upgrade = !onRecord && agent.preservation === "preserved" && agent.btcNetwork !== "mainnet" && net === "mainnet";
  if (!onRecord && agent.preservation === "preserved" && !upgrade)
    return { status: 409, body: { error: `This agent is already preserved by inscription ${agent.inscriptionId}. An agent's original inscription cannot be replaced.` } };

  let got: { retrieved: Retrieved; commitTxid: string | null };
  try {
    got = await d.retrieve(id, net);
  } catch (e) {
    const m = (e as Error).message || "";
    if (/answered 404|answered 400|not found/i.test(m))
      return { status: 404, body: { outcome: "not_found", error: "The network does not know this transaction yet. If it was just broadcast, wait a minute and check again." } };
    if (/inscription envelope|index i\d+ does not exist|content-encoding/i.test(m)) {
      if (onRecord) {
        const a = await d.setPreservation(slug, MISMATCH);
        return { status: 200, body: { outcome: "mismatch", agent: a, error: m } };
      }
      return { status: 422, body: { outcome: "rejected", error: `${m}. Nothing was attached to this agent.` } };
    }
    return { status: 502, body: { error: m.startsWith("Could not") ? m : `Could not read the inscription from the network: ${m}` } };
  }

  const r = got.retrieved;
  if (!r.contentCommitted)
    return {
      status: 502,
      body: { error: `The transaction was found, but its inscription could not be proven against the output it spends. ${r.warnings.join(" ")} Nothing was changed; try again shortly.`.trim() },
    };
  const v = await d.verifyBytes(r.bytes, agent.fingerprint);
  const reasons: string[] = [];
  if (v.matchesExpected !== true) reasons.push("The inscribed bytes do not hash to this agent's DNA fingerprint.");
  if (!r.contentType || !/^application\/json\s*(;|$)/i.test(r.contentType)) reasons.push(`Content type is ${r.contentType ? `"${r.contentType}"` : "missing"}, expected application/json.`);
  const matches = reasons.length === 0;

  const tip = r.confirmed && r.blockHeight !== null ? await d.tipHeight(net).catch(() => null) : null;
  const check = {
    inscriptionId: r.inscriptionId,
    network: net,
    revealTxid: r.txid,
    commitTxid: got.commitTxid,
    confirmed: r.confirmed,
    blockHeight: r.blockHeight,
    blockTime: r.blockTime,
    confirmations: r.confirmed && r.blockHeight !== null && tip !== null ? Math.max(1, tip - r.blockHeight + 1) : r.confirmed ? 1 : 0,
    tipHeight: tip,
    contentType: r.contentType,
    bytes: v.bytes,
    fingerprint: v.fingerprint,
    expectedFingerprint: agent.fingerprint,
    matches,
    reasons,
    checkedAt: new Date().toISOString(),
  };

  if (!matches) {
    if (onRecord) {
      const a = await d.setPreservation(slug, MISMATCH);
      return { status: 200, body: { outcome: "mismatch", agent: a, check } };
    }
    return { status: 422, body: { outcome: "rejected", check, error: "This inscription does not contain this agent's DNA. Nothing was attached." } };
  }

  const deep = r.confirmed && check.confirmations !== null && check.confirmations >= MIN_CONFIRMATIONS[net] && (net !== "mainnet" || tip !== null);
  const preservation: Preservation = deep ? "preserved" : "pending";
  const a = await d.setPreservation(slug, {
    btcNetwork: net,
    inscriptionId: r.inscriptionId,
    revealTxid: r.txid,
    commitTxid: got.commitTxid ?? null,
    preservation,
    blockHeight: deep ? r.blockHeight : null,
    inscribedAt: deep ? r.blockTime : null,
  });
  return { status: 200, body: { outcome: preservation, agent: a, check } };
}
