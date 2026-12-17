// ContinuSI integration adapter: the only boundary between the approved frontend (app.js) and the
// real backend (/api/*) plus the browser bundles in ./vendor (Agent DNA v2, Solana, Bitcoin).
// Truthful statuses only: a local hash is a "Local fingerprint", a stored record is a
// "Registry copy", and only bytes read back from a confirmed inscription are "Verified on Bitcoin".
// Nothing here claims success before the network confirms it.

export const VOCAB = {
  local: "Local fingerprint",
  registry: "Registry copy",
  bitcoin: "Verified on Bitcoin",
};

const SLUG = /^[a-z0-9-]{1,64}$/;
const INSCRIPTION = /^[0-9a-f]{64}i\d+$/;
const MAINNET_MIN_CONF = 3;

/** Text for an agent record's preservation state (registry field `preservation`). */
export function preservationLabel(agent) {
  if (!agent) return "Not preserved";
  switch (agent.preservation) {
    case "preserved": return VOCAB.bitcoin;
    case "pending": return "Inscribed · awaiting confirmation";
    case "mismatch": return "Mismatch · inscription does not match this DNA";
    default: return "Not preserved on Bitcoin";
  }
}

/** Text for an association kind (how the token link was proven). */
export function associationLabel(kind) {
  return kind === "launched" ? "Launched through ContinuSI (verified on chain)"
    : kind === "verified_creator" ? "Creator verified on chain"
    : kind === "community" ? "Community token (creator not verified)"
    : "Not associated";
}

/** Readout status for a retrieval: only a proven, confirmed, matching inscription is "Verified on Bitcoin". */
export function recoveryStatus(r) {
  const v = r?.verification;
  const got = r?.retrieved;
  if (!got) return { verified: false, label: v?.legacy ? `${VOCAB.local} · legacy 1.0, not canonical` : VOCAB.local };
  if (!v?.ok) return { verified: false, label: "Not verified · see issues below" };
  if (!got.txidVerified || !got.contentCommitted) return { verified: false, label: "Not verified · commitment not proven" };
  if (v.legacy) return { verified: false, label: "Retrieved from Bitcoin · legacy 1.0, not canonical" };
  if (!got.confirmed) return { verified: false, label: "Retrieved from Bitcoin · not yet confirmed" };
  if (got.network === "mainnet" && !(r.confirmations >= MAINNET_MIN_CONF)) return { verified: false, label: `Retrieved from Bitcoin · ${r.confirmations ?? "unknown"} of ${MAINNET_MIN_CONF} confirmations` };
  return { verified: true, label: VOCAB.bitcoin };
}

export const solExplorer = {
  tx: (sig, network) => `https://solscan.io/tx/${sig}${network === "devnet" ? "?cluster=devnet" : ""}`,
  token: (mint, network) => `https://solscan.io/token/${mint}${network === "devnet" ? "?cluster=devnet" : ""}`,
  account: (a, network) => `https://solscan.io/account/${a}${network === "devnet" ? "?cluster=devnet" : ""}`,
};
export const btcExplorer = {
  tx: (txid, net) => `https://mempool.space/${net === "mainnet" ? "" : net + "/"}tx/${txid}`,
  inscription: (id, net) => net === "mainnet" ? `https://ordinals.com/inscription/${id}` : `https://mempool.space/${net}/tx/${id.split("i")[0]}`,
};

/** Reads a text stream (AI SDK toTextStreamResponse) chunk by chunk. */
export async function readTextStream(res, onText) {
  const reader = res.body?.getReader();
  if (!reader) { const t = await res.text(); onText?.(t, t); return t; }
  const dec = new TextDecoder();
  let all = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const piece = dec.decode(value, { stream: true });
    all += piece;
    onText?.(piece, all);
  }
  const tail = dec.decode();
  if (tail) { all += tail; onText?.(tail, all); }
  return all;
}

const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

export function createIntegrations(opts = {}) {
  const f = opts.fetch ?? ((...a) => globalThis.fetch(...a));
  const storage = opts.storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const vendor = {
    identity: opts.vendor?.identity ?? (() => import("./vendor/identity.js")),
    solana: opts.vendor?.solana ?? (() => import("./vendor/solana.js")),
    bitcoin: opts.vendor?.bitcoin ?? (() => import("./vendor/bitcoin.js")),
  };

  /* ------------------------------------------------------------------ HTTP */

  async function call(path, init = {}) {
    let res;
    try {
      res = await f(path, init.json !== undefined
        ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(init.json), ...(init.signal ? { signal: init.signal } : {}) }
        : { cache: "no-store", ...init });
    } catch {
      return { ok: false, status: 0, data: null, error: "Could not reach the ContinuSI server. Check your connection and try again." };
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) return { ok: false, status: res.status, data, error: data?.error || (res.status === 404 ? "Not found." : `The server answered ${res.status}.`) };
    return { ok: true, status: res.status, data, error: null };
  }

  let healthP = null;
  async function health() {
    healthP ??= call("/api/health").then((r) => (r.ok && r.data?.ok ? r.data : null));
    return healthP;
  }
  async function networks() {
    const h = await health();
    return {
      available: !!h,
      pump: h?.networks?.pump ?? { network: "devnet", launches: false },
      bitcoin: h?.networks?.bitcoin ?? { network: "signet", inscriptions: false },
      ai: !!h?.integrations?.ai,
      registry: !!h?.integrations?.registry,
    };
  }

  /* ------------------------------------------------------------------ registry */

  async function listAgents(q = "") {
    const r = await call(`/api/agents${q ? `?q=${encodeURIComponent(q)}` : ""}`);
    return r.ok ? { ok: true, agents: Array.isArray(r.data?.agents) ? r.data.agents : [] } : { ok: false, agents: [], reason: r.error };
  }
  async function getAgent(slug) {
    if (!SLUG.test(slug || "")) return { ok: false, notFound: true, reason: "Agent not found." };
    const r = await call(`/api/agents/${encodeURIComponent(slug)}`);
    return r.ok && r.data?.agent ? { ok: true, agent: r.data.agent } : { ok: false, notFound: r.status === 404, reason: r.error };
  }
  /** Research items for a founding agent; any failure (404, not deployed yet) yields an empty list. */
  async function getResearch(agent) {
    const r = await call(`/api/research/${encodeURIComponent(agent)}`);
    if (!r.ok) return { ok: false, items: [], reason: r.error };
    const d = r.data;
    const items = Array.isArray(d) ? d : Array.isArray(d?.items) ? d.items : Array.isArray(d?.research) ? d.research : [];
    return { ok: true, items: items.filter((i) => i && typeof i === "object"), note: typeof d?.note === "string" ? d.note : null };
  }
  /** The exact canonical DNA bytes of a published agent, re-hashed here against the fingerprint. */
  async function agentDnaBytes(slug, fingerprint) {
    let res;
    try { res = await f(`/api/agents/${encodeURIComponent(slug)}/dna`, { cache: "no-store" }); } catch { throw new Error("Could not reach the ContinuSI server."); }
    if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || `The server answered ${res.status}.`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    const { sha256Hex } = await vendor.identity();
    const fp = await sha256Hex(bytes);
    const want = (fingerprint || res.headers.get("x-immortal-fingerprint") || "").toLowerCase();
    if (want && fp !== want) throw new Error("The downloaded DNA does not match its fingerprint. It was not used.");
    return { bytes, fingerprint: fp };
  }
  async function getTreasury(slug) {
    const r = await call(`/api/agents/${encodeURIComponent(slug)}/treasury`);
    return r.ok ? { ok: true, ...r.data } : { ok: false, reason: r.error };
  }

  /* ------------------------------------------------------------------ Solana wallet */

  const walletListeners = new Set();
  let solWallet = null;
  const emitWallet = () => walletListeners.forEach((l) => l(solWallet));
  function onWalletChange(fn) { walletListeners.add(fn); return () => walletListeners.delete(fn); }
  const connectedWallet = () => solWallet;

  async function listWallets() {
    try {
      const s = await vendor.solana();
      s.startWalletDiscovery();
      await sleep(60); // wallets answer app-ready synchronously or on the next tick
      return { ok: true, wallets: s.listSolanaWallets(), install: s.SOLANA_WALLET_INSTALL };
    } catch {
      return { ok: false, wallets: [], install: [], reason: "The wallet module could not be loaded." };
    }
  }
  async function connectWallet(name) {
    try {
      const s = await vendor.solana();
      solWallet = await s.connectSolana(name);
      emitWallet();
      return { ok: true, ...solWallet };
    } catch (e) {
      return { ok: false, reason: e?.message || "The wallet did not connect." };
    }
  }
  async function disconnectWallet() {
    try { (await vendor.solana()).disconnectSolana(); } catch { /* nothing connected */ }
    solWallet = null;
    emitWallet();
    return { ok: true };
  }
  function needWallet() {
    if (!solWallet) throw new Error("Connect a Solana wallet first.");
    return solWallet;
  }

  /* ------------------------------------------------------------------ create */

  /** Form → DNA v2 → validation → secret scan → canonical bytes + fingerprint (all in the browser). */
  async function prepareDNA(form) {
    const id = await vendor.identity();
    const dna = id.buildDraftDna(form);
    const issues = id.validateDna(dna);
    const secrets = id.scanSecrets(dna);
    if (issues.length) return { ok: false, dna, issues, secrets };
    const sealed = await id.sealDna(dna);
    return { ok: true, dna, canonical: sealed.canonical, fingerprint: sealed.fingerprint, bytes: sealed.bytes.length, issues: [], secrets };
  }

  async function lookupMint(mint, network = "mainnet") {
    const r = await call(`/api/token/${encodeURIComponent(mint)}?network=${network}`);
    if (!r.ok) return { ok: false, reason: r.error, retry: r.status === 502 || r.status === 0, mint };
    if (r.data?.available === false) return { ok: false, unavailable: r.data.reason, reason: r.data.message, mint };
    return { ok: true, token: r.data };
  }
  async function checkCreator(mint, network, wallet = solWallet?.address) {
    if (!wallet) return { ok: false, reason: "Connect a wallet to check creator status." };
    const r = await call(`/api/token/${encodeURIComponent(mint)}/creator?network=${network}&wallet=${encodeURIComponent(wallet)}`);
    return r.ok ? { ok: true, ...r.data } : { ok: false, reason: r.error };
  }

  async function signNonce(body) {
    const n = await call("/api/auth/nonce", { json: body });
    if (!n.ok) throw new Error(n.error);
    const s = await vendor.solana();
    const signature = await s.signMessageB58(n.data.message);
    return { nonce: n.data.nonce, signature, message: n.data.message };
  }

  /** Publishes a sealed DNA: nonce → wallet signs the exact message → POST /api/agents. */
  async function publishAgent({ dna, fingerprint, avatar = null, slug = null, onStep = () => {} }) {
    try {
      const w = needWallet();
      onStep("nonce");
      const token = dna.token.mint ? { mint: dna.token.mint, network: dna.token.network } : null;
      const { nonce, signature } = await signNonce({ wallet: w.address, purpose: "publish", fingerprint, token });
      onStep("signed");
      const r = await call("/api/agents", { json: { dna, wallet: w.address, nonce, signature, ...(avatar ? { avatar } : {}), ...(slug ? { slug } : {}) } });
      if (!r.ok) return { ok: false, reason: r.error, issues: r.data?.issues, secrets: r.data?.secrets, status: r.status };
      onStep("published");
      return { ok: true, agent: r.data.agent, association: r.data.association };
    } catch (e) {
      return { ok: false, reason: e?.message || String(e) };
    }
  }

  async function associate({ slug, fingerprint, mint, network, kind, evidence }) {
    try {
      const w = needWallet();
      const { nonce, signature } = await signNonce({ wallet: w.address, purpose: "associate", fingerprint, association: { mint, network, kind, evidence } });
      const r = await call(`/api/agents/${encodeURIComponent(slug)}/associate`, { json: { wallet: w.address, mint, network, kind, evidence, nonce, signature } });
      return r.ok ? { ok: true, association: r.data.association, agent: r.data.agent } : { ok: false, reason: r.error, status: r.status };
    } catch (e) {
      return { ok: false, reason: e?.message || String(e) };
    }
  }

  const launchKey = (slug) => `immortal:launch:${slug}`;
  const readLaunch = (slug) => { try { return JSON.parse(storage?.getItem(launchKey(slug)) || "null"); } catch { return null; } };
  const writeLaunch = (slug, v) => { storage?.setItem(launchKey(slug), JSON.stringify(v)); };
  const pendingLaunch = (slug) => { const l = readLaunch(slug); return l ? { mint: l.mint, signature: l.signature ?? null, network: l.network } : null; };

  /**
   * New token on Pump.fun (devnet by default), then the association. Steps reported through onStep:
   * prepare → sign → sent (signature) → confirmed → associated. Never reports success before the
   * cluster confirms the transaction. Resumable: the mint co-signer and signature are kept locally
   * until the association is stored.
   */
  async function launchToken({ agent, initialBuySol = 0, onStep = () => {} }) {
    const out = { ok: false, network: null, mint: null, signature: null };
    try {
      const w = needWallet();
      const nets = await networks();
      const network = nets.pump.network;
      out.network = network;
      if (!nets.pump.launches) throw new Error("Token launches are disabled on this deployment.");
      if (agent.tokenNetwork && agent.tokenNetwork !== network) throw new Error(`This agent's DNA names Solana ${agent.tokenNetwork}, but launches here use ${network}.`);
      if (agent.creatorWallet && agent.creatorWallet !== w.address) throw new Error("Connect the wallet that published this agent to launch its token.");
      const s = await vendor.solana();
      s.setLaunchGate({ network, launches: nets.pump.launches });
      const connection = s.rpcConnection(network);
      let saved = readLaunch(agent.slug);
      if (saved && saved.network !== network) saved = null;
      const name = String(agent.name).slice(0, s.PUMP_NAME_MAX);
      const symbol = agent.tokenSymbol;
      if (!symbol) throw new Error("This agent has no token symbol in its DNA.");

      if (!saved?.signature) {
        onStep("prepare");
        if (!saved) {
          const kp = s.newMintKeypair();
          saved = { mint: kp.mint, secret: kp.secret, network };
          writeLaunch(agent.slug, saved);
        }
        out.mint = saved.mint;
        const meta = await call("/api/meta", { json: { mint: saved.mint, network, name, symbol, slug: agent.slug } });
        if (!meta.ok) throw new Error(meta.error);
        onStep("sign");
        const sent = await s.signAndSend({ connection, network, user: new s.PublicKey(w.address), mintSecret: saved.secret, name, symbol, uri: meta.data.uri, initialBuySol }, s.walletSigner(network));
        saved = { ...saved, signature: sent.signature };
        writeLaunch(agent.slug, saved);
      }
      out.mint = saved.mint;
      out.signature = saved.signature;
      onStep("sent", { signature: saved.signature, mint: saved.mint, network });

      const c = await s.confirmLaunch(connection, saved.signature);
      if (c.state === "failed") { storage?.removeItem(launchKey(agent.slug)); return { ...out, reason: c.reason, failed: true }; }
      if (c.state !== "confirmed") return { ...out, reason: c.reason, unconfirmed: true };
      onStep("confirmed", { signature: saved.signature, mint: saved.mint, network });

      const a = await associate({ slug: agent.slug, fingerprint: agent.fingerprint, mint: saved.mint, network, kind: "launched", evidence: { type: "launch_tx", signature: saved.signature } });
      if (!a.ok) return { ...out, confirmed: true, reason: `The token is live on ${network}, but associating it failed: ${a.reason}` };
      storage?.removeItem(launchKey(agent.slug));
      onStep("associated");
      return { ...out, ok: true, confirmed: true, agent: a.agent, association: a.association };
    } catch (e) {
      let reason = e?.message || String(e);
      try { reason = (await vendor.solana()).launchErrorText(e); } catch { /* keep */ }
      return { ...out, reason };
    }
  }

  /**
   * A bonding-curve buy from the connected wallet (used for the creator's first buy right after
   * launch). The server builds it, this browser checks every instruction, the wallet signs and pays.
   * Steps: prepare → sign → sent (signature) → confirmed. Never reports success before confirmation.
   */
  async function buyToken({ mint, sol, slippagePct = 3, onStep = () => {} }) {
    const out = { ok: false, signature: null, network: null };
    try {
      const w = needWallet();
      const nets = await networks();
      const network = nets.pump.network;
      out.network = network;
      if (!nets.pump.launches) throw new Error("Buys are disabled on this deployment.");
      const s = await vendor.solana();
      s.setLaunchGate({ network, launches: nets.pump.launches });
      const connection = s.rpcConnection(network);
      onStep("prepare");
      onStep("sign");
      const sent = await s.buyWithWallet({ connection, network, user: new s.PublicKey(w.address), mint: new s.PublicKey(mint), sol: Number(sol), slippagePct }, s.walletSigner(network));
      out.signature = sent.signature;
      onStep("sent", { signature: sent.signature, network });
      const c = await s.confirmLaunch(connection, sent.signature, { blockhash: sent.blockhash, lastValidBlockHeight: sent.lastValidBlockHeight });
      if (c.state !== "confirmed") return { ...out, reason: c.reason, failed: c.state === "failed" };
      onStep("confirmed", { signature: sent.signature, network });
      return { ...out, ok: true };
    } catch (e) {
      let reason = e?.message || String(e);
      try { reason = (await vendor.solana()).launchErrorText(e); } catch { /* keep */ }
      return { ...out, reason };
    }
  }

  /* ------------------------------------------------------------------ Bitcoin preservation */

  async function btcWallets() {
    const b = await vendor.bitcoin();
    const found = b.detectWallets();
    return { wallets: b.WALLETS.map((w) => ({ ...w, installed: found.includes(w.id) })), faucets: b.FAUCETS, labels: b.NETWORK_LABEL };
  }
  async function inscriptionSession(slug) {
    try { return (await vendor.bitcoin()).loadSession(slug, storage); } catch { return null; }
  }

  /** Forgets an unpaid manual inscription (its one-time key is discarded). Only safe before paying. */
  async function cancelInscription(slug) {
    try { (await vendor.bitcoin()).clearSession(slug, storage); return true; } catch { return false; }
  }

  /**
   * Step 1 of preservation: connect the Bitcoin wallet and price the reveal. Nothing is paid.
   * Returns a quote plus pay(), which persists the ephemeral key BEFORE asking the wallet to send.
   */
  async function prepareInscription({ agent, walletId, receiveAddress = null }) {
    try {
      const nets = await networks();
      const network = nets.bitcoin.network;
      if (!nets.bitcoin.inscriptions) throw new Error("New inscriptions are disabled on this deployment.");
      const b = await vendor.bitcoin();
      const { bytes } = await agentDnaBytes(agent.slug, agent.fingerprint);
      if (walletId === "manual") return prepareManualInscription({ agent, network, b, bytes, receiveAddress });
      const adapter = b.ADAPTERS[walletId];
      if (!adapter) throw new Error("Unknown Bitcoin wallet.");
      const connected = await adapter.connect(network);
      const key = b.generateEphemeralKey();
      const vsize = b.estimateRevealVsize(key, bytes, network, connected.receiveAddress);
      const api = b.createBtcApi("", f);
      const fees = await api.fees(network);
      const q = b.quote(vsize, fees.halfHourFee);
      const commitAddress = b.revealPayment(key, bytes, network).address;
      const quote = { network, label: b.NETWORK_LABEL[network], revealFee: Number(q.revealFee), postage: Number(q.postage), total: Number(q.total), feeRate: q.feeRate, receiveAddress: connected.receiveAddress, commitAddress, bytes: bytes.length };
      return {
        ok: true,
        quote,
        async pay() {
          const session = {
            v: 1, slug: agent.slug, network, fingerprint: agent.fingerprint, keyHex: hex(key), commitAddress,
            amount: q.total.toString(), revealFee: q.revealFee.toString(), feeRate: q.feeRate, receiveAddress: connected.receiveAddress,
            wallet: walletId, createdAt: new Date().toISOString(),
          };
          b.saveSession(session, storage); // the key is on disk before the wallet is asked
          const commitTxid = await adapter.send(network, commitAddress, Number(q.total), q.feeRate);
          b.saveSession({ ...session, commitTxid }, storage);
          return { commitTxid };
        },
      };
    } catch (e) {
      return { ok: false, reason: e?.message || String(e) };
    }
  }

  /**
   * Pay from any wallet (no browser connection): the user sends a plain payment to the one-time
   * commit address from any Bitcoin wallet app, and continueInscription finds it and reveals.
   * The ephemeral key is saved before the payment details are shown. The amount shown is rounded
   * up to the next 1,000 sats so a wallet that takes its fee out of the amount still pays enough;
   * the reveal returns any clear excess to the user's address.
   */
  async function prepareManualInscription({ agent, network, b, bytes, receiveAddress }) {
    const addr = String(receiveAddress || "").trim();
    if (!addr) throw new Error("Paste your Bitcoin address first.");
    if (!b.addressOnNetwork(addr, network)) throw new Error(network === "mainnet" ? "That is not a Bitcoin mainnet address (they start with bc1, 1 or 3)." : `That is not a Bitcoin ${network} address.`);
    const key = b.generateEphemeralKey();
    const vsize = b.estimateRevealVsize(key, bytes, network, addr);
    const api = b.createBtcApi("", f);
    const fees = await api.fees(network);
    const q = b.quote(vsize, fees.halfHourFee);
    const commitAddress = b.revealPayment(key, bytes, network).address;
    const send = Math.ceil(Number(q.total) / 1000) * 1000 + 1000;
    const quote = { network, label: b.NETWORK_LABEL[network], revealFee: Number(q.revealFee), postage: Number(q.postage), total: Number(q.total), send, feeRate: q.feeRate, receiveAddress: addr, commitAddress, bytes: bytes.length };
    const session = {
      v: 1, slug: agent.slug, network, fingerprint: agent.fingerprint, keyHex: hex(key), commitAddress,
      amount: q.total.toString(), send, revealFee: q.revealFee.toString(), feeRate: q.feeRate, receiveAddress: addr,
      wallet: "manual", createdAt: new Date().toISOString(),
    };
    b.saveSession(session, storage); // the key is on disk before the payment details are shown
    return { ok: true, manual: true, quote, session };
  }

  /**
   * Step 2 (also the resume path): find the commit output, sign and broadcast the reveal with the
   * ephemeral key, then ask the server to read it back from Bitcoin (POST /verify).
   */
  async function continueInscription({ agent, onStep = () => {}, attempts = 36, intervalMs = 5000 }) {
    try {
      const b = await vendor.bitcoin();
      const s = b.loadSession(agent.slug, storage);
      if (!s) return { ok: false, reason: "No inscription in progress in this browser." };
      if (s.fingerprint !== agent.fingerprint) return { ok: false, reason: "The saved inscription is for a different DNA fingerprint." };
      const api = b.createBtcApi("", f);
      let revealTxid = s.revealTxid;
      if (!revealTxid) {
        const { bytes } = await agentDnaBytes(agent.slug, agent.fingerprint);
        onStep("commit", { commitTxid: s.commitTxid ?? null, network: s.network });
        let utxo = null;
        for (let i = 0; i < attempts && !utxo; i++) {
          utxo = b.pickCommitUtxo(await api.utxos(s.network, s.commitAddress).catch(() => []), BigInt(s.amount), s.commitTxid);
          if (!utxo) await sleep(intervalMs);
        }
        if (!utxo) return { ok: false, waiting: true, reason: "The commit payment has not reached the network yet. Your progress is saved; check again in a minute." };
        const reveal = b.buildReveal({ privKey: b.fromHexKey(s.keyHex), body: bytes, net: s.network, commit: utxo, receiveAddress: s.receiveAddress, fee: BigInt(s.revealFee), ...(s.wallet === "manual" ? { returnExcess: { feeRate: s.feeRate } } : {}) });
        b.saveSession({ ...s, commitTxid: utxo.txid, commitVout: utxo.vout, revealTxid: reveal.txid, revealHex: reveal.hex }, storage);
        onStep("reveal", { revealTxid: reveal.txid, network: s.network });
        revealTxid = await api.broadcast(s.network, reveal.hex);
        b.saveSession({ ...s, commitTxid: utxo.txid, commitVout: utxo.vout, revealTxid, revealHex: reveal.hex, revealBroadcastAt: new Date().toISOString() }, storage);
      } else if (s.revealHex) {
        const st = await api.tx(s.network, revealTxid).catch(() => null);
        if (st && !st.found) await api.broadcast(s.network, s.revealHex).catch(() => null); // rebroadcast the exact same reveal
      }
      onStep("verify", { revealTxid, network: s.network });
      const v = await verifyInscription(agent.slug, b.inscriptionIdFor(revealTxid), s.network);
      if (v.ok && v.outcome === "preserved") b.clearSession(agent.slug, storage);
      return { ...v, revealTxid, inscriptionId: b.inscriptionIdFor(revealTxid), network: s.network };
    } catch (e) {
      return { ok: false, reason: e?.message || String(e) };
    }
  }

  /** Asks the server to read an inscription from Bitcoin and record only what the chain proves. */
  async function verifyInscription(slug, inscriptionId, network) {
    const body = {};
    if (inscriptionId) body.inscriptionId = String(inscriptionId).trim().toLowerCase();
    if (network) body.network = network;
    const r = await call(`/api/agents/${encodeURIComponent(slug)}/verify`, { json: body });
    const d = r.data || {};
    return { ok: r.ok, outcome: d.outcome ?? null, agent: d.agent ?? null, check: d.check ?? null, reason: r.ok ? null : r.error };
  }

  /* ------------------------------------------------------------------ resurrect */

  function relayFetch(network, endpoints) {
    return (url, init) => {
      const u = String(url);
      for (const [source, base] of [["esplora", endpoints.esplora], ["ord", endpoints.ord]]) {
        if (base && u.startsWith(base)) {
          const q = new URLSearchParams({ network, source, path: u.slice(base.length) });
          return f(`/api/resurrect/fetch?${q}`, { cache: "no-store", headers: init?.headers });
        }
      }
      return Promise.reject(new Error("The relay does not forward this address."));
    };
  }

  async function tipHeight(network) {
    const base = network === "mainnet" ? "https://mempool.space/api" : `https://mempool.space/${network}/api`;
    try {
      const r = await f(`${base}/blocks/tip/height`, { cache: "no-store" });
      const n = Number((await r.text()).trim());
      return r.ok && Number.isInteger(n) ? n : null;
    } catch { return null; }
  }

  /**
   * Reads an inscription straight from Bitcoin in this browser (raw reveal tx, txid check, BIP-341
   * commitment proof, SHA-256). Falls back to ContinuSI's read-only relay when direct requests are
   * blocked; the relay cannot alter bytes without failing the txid and commitment checks.
   */
  async function retrieveInscription(id, network = "mainnet") {
    const value = String(id || "").trim().toLowerCase();
    if (!INSCRIPTION.test(value)) return { ok: false, reason: "Enter a valid inscription ID (64 hex characters followed by i and an index).", id: value };
    if (!["mainnet", "signet", "testnet4"].includes(network)) return { ok: false, reason: "Unsupported Bitcoin network." };
    const idm = await vendor.identity();
    const endpoints = idm.DEFAULT_ENDPOINTS[network];
    let res, via = "direct", directError = null;
    try {
      res = await idm.resurrectFromInscription(value, network, { fetch: f });
    } catch (e) {
      directError = e?.message || String(e);
      if (/does not exist|No inscription envelope|content-encoding|refusing it/.test(directError)) return { ok: false, reason: directError, id: value, network };
      try {
        res = await idm.resurrectFromInscription(value, network, { fetch: relayFetch(network, endpoints) });
        via = "relay";
      } catch (e2) {
        const m = e2?.message || String(e2);
        return { ok: false, reason: /answered 404/.test(m) || /answered 404/.test(directError) ? `This transaction was not found on Bitcoin ${network}. Check the ID and the network.` : `Could not read the inscription: ${m}`, id: value, network, providers: { direct: directError, relay: m } };
      }
    }
    const got = res.source.retrieved;
    const tip = got.confirmed && got.blockHeight !== null ? await tipHeight(network) : null;
    const confirmations = got.confirmed ? (tip !== null && got.blockHeight !== null ? Math.max(1, tip - got.blockHeight + 1) : 1) : 0;
    const out = { ok: true, id: value, network, retrieved: got, verification: res.verification, confirmations, via, providers: { direct: directError, sources: got.sources, warnings: got.warnings } };
    out.status = recoveryStatus(out);
    return out;
  }

  /** A DNA file chosen by the visitor (v2 or legacy 1.0): a local fingerprint, never provenance. */
  async function importDNAFile(bytes, name) {
    const idm = await vendor.identity();
    const verification = await idm.importDnaFile(bytes);
    const out = { ok: true, name, verification, retrieved: null };
    out.status = recoveryStatus(out);
    return out;
  }

  /** The labeled demonstration: a fixed example DNA, sealed here. Not retrieved from Bitcoin. */
  async function exampleDNA() {
    const idm = await vendor.identity();
    const sealed = await idm.sealDna(idm.EXAMPLE_DNA_V2);
    const verification = await idm.verifyDnaBytes(sealed.bytes);
    return { ok: true, example: true, verification, retrieved: null, status: { verified: false, label: "Example DNA · demonstration, not retrieved from Bitcoin" } };
  }

  /* ------------------------------------------------------------------ chat */

  async function streamChat(path, body, onText) {
    let res;
    try {
      res = await f(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    } catch {
      return { ok: false, reason: "Could not reach the ContinuSI server." };
    }
    if (!res.ok) {
      const d = await res.json().catch(() => null);
      return { ok: false, status: res.status, unavailable: !!d?.unavailable, budget: !!d?.budget, reason: d?.error || `The server answered ${res.status}.` };
    }
    const model = res.headers.get("x-immortal-model-label") || res.headers.get("x-immortal-model");
    try {
      const text = await readTextStream(res, onText);
      if (!text.trim()) return { ok: false, reason: "The model returned an empty answer. Nothing was generated.", model };
      return { ok: true, text, model };
    } catch {
      return { ok: false, reason: "The answer was interrupted. Try again.", model };
    }
  }
  /** Chat with a published agent. messages: [{role:"user"|"assistant", content}] (last is the user's). */
  async function sendAgentMessage(slug, messages, onText) {
    if (!slug || !SLUG.test(slug)) return { ok: false, reason: "Only published agents can chat. Example agents and local drafts have no hosted runtime." };
    return streamChat(`/api/agents/${encodeURIComponent(slug)}/chat`, { messages: trimHistory(messages) }, onText);
  }
  /** Chat with a recovered DNA (canonical v2 text); the server verifies it again before use. */
  async function resurrectChat(dnaText, messages, onText) {
    return streamChat("/api/resurrect/chat", { dna: dnaText, messages: trimHistory(messages) }, onText);
  }

  return {
    health, networks,
    listAgents, getAgent, getResearch, agentDnaBytes, getTreasury,
    listWallets, connectWallet, disconnectWallet, connectedWallet, onWalletChange,
    prepareDNA, lookupMint, checkCreator, publishAgent, associate, launchToken, pendingLaunch, buyToken,
    btcWallets, inscriptionSession, cancelInscription, prepareInscription, continueInscription, verifyInscription,
    inscribeDNA: prepareInscription,
    retrieveInscription, importDNAFile, exampleDNA,
    sendAgentMessage, resurrectChat,
  };
}

/** The hosted chat accepts at most 12 messages and 12,000 characters; keep the most recent turns. */
export function trimHistory(messages, maxMessages = 12, maxChars = 12000) {
  let list = messages.filter((m) => m && (m.role === "user" || m.role === "assistant") && String(m.content).trim()).slice(-maxMessages);
  while (list.length > 1 && list.reduce((n, m) => n + m.content.length, 0) > maxChars) list = list.slice(1);
  while (list.length && list[0].role !== "user") list = list.slice(1);
  return list.map((m) => ({ role: m.role, content: String(m.content).slice(0, 2000) }));
}

export const integrations = createIntegrations();
