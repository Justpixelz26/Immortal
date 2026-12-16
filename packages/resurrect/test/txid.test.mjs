import test from "node:test";
import assert from "node:assert/strict";
import * as R from "../dist/index.js";
import * as btc from "@scure/btc-signer";
import * as ordinals from "micro-ordinals";
import { hex } from "@scure/base";

const NET = btc.TEST_NETWORK;
const fundPriv = hex.decode("0404040404040404040404040404040404040404040404040404040404040404");
const revealPriv = hex.decode("0303030303030303030303030303030303030303030303030303030303030303");

function revealPayment(body) {
  const pub = btc.utils.pubSchnorr(revealPriv);
  return btc.p2tr(undefined, ordinals.p2tr_ord_reveal(pub, [{ tags: { contentType: "application/json" }, body }]), NET, false, [ordinals.OutOrdinalReveal]);
}

/** A real commit tx (key-path spend of a funding output) paying to the reveal address. */
function commitTx(payment) {
  const fund = btc.p2tr(btc.utils.pubSchnorr(fundPriv), undefined, NET);
  const tx = new btc.Transaction();
  tx.addInput({ txid: "75ddabb27b8845f5247975c8a5ba7c6f336c4570708ebe230caf6db5217ae858", index: 1, witnessUtxo: { script: fund.script, amount: 200000n }, tapInternalKey: fund.tapInternalKey });
  tx.addOutputAddress(payment.address, 100000n, NET);
  tx.sign(fundPriv, undefined, new Uint8Array(32));
  tx.finalize();
  return tx;
}

function revealTx(payment, prevTxid, value = 99000n) {
  const tx = new btc.Transaction({ customScripts: [ordinals.OutOrdinalReveal] });
  tx.addInput({ ...payment, txid: prevTxid, index: 0, witnessUtxo: { script: payment.script, amount: 100000n } });
  tx.addOutputAddress("tb1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqp3mvzv", value, NET);
  tx.sign(revealPriv, undefined, new Uint8Array(32));
  tx.finalize();
  return tx;
}

const enc = (s) => new TextEncoder().encode(s);

function mock(map) {
  return async (url) => {
    for (const [suffix, body] of Object.entries(map)) if (url.endsWith(suffix)) return new Response(body);
    return new Response("not found", { status: 404 });
  };
}
const status = JSON.stringify({ confirmed: true, block_height: 1, block_time: 1 });

test("computeTxid matches btc-signer's txid for a segwit reveal", async () => {
  const p = revealPayment(enc('{"a":1}'));
  const c = commitTx(p);
  const r = revealTx(p, c.id);
  assert.equal(await R.computeTxid(R.parseRawTx(hex.encode(r.extract()))), r.id);
  assert.equal(await R.computeTxid(R.parseRawTx(hex.encode(c.extract()))), c.id);
});

test("an honest source: txid verified and the witness commitment is proven", async () => {
  const p = revealPayment(enc('{"a":1}'));
  const c = commitTx(p);
  const r = revealTx(p, c.id);
  const got = await R.retrieveInscription(`${r.id}i0`, "signet", {
    fetch: mock({ [`/tx/${r.id}/hex`]: hex.encode(r.extract()), [`/tx/${r.id}/status`]: status, [`/tx/${c.id}/raw`]: c.extract() }),
  });
  assert.equal(got.txidVerified, true);
  assert.equal(got.contentCommitted, true, got.warnings.join("; "));
  assert.deepEqual(got.bytes, enc('{"a":1}'));
});

test("a source that swaps the witness keeps the txid but fails the commitment proof", async () => {
  const p = revealPayment(enc('{"a":1}'));
  const c = commitTx(p);
  const r = revealTx(p, c.id);
  const forged = revealTx(revealPayment(enc('{"a":2}')), c.id); // same prevout and outputs, different script
  assert.equal(forged.id, r.id, "txid does not cover the witness");
  const got = await R.retrieveInscription(`${r.id}i0`, "signet", {
    fetch: mock({ [`/tx/${r.id}/hex`]: hex.encode(forged.extract()), [`/tx/${r.id}/status`]: status, [`/tx/${c.id}/raw`]: c.extract() }),
  });
  assert.equal(got.contentCommitted, false);
  assert.ok(got.warnings.some((w) => /not committed/.test(w)));
});

test("a source that alters the transaction body is refused", async () => {
  const p = revealPayment(enc('{"a":1}'));
  const c = commitTx(p);
  const r = revealTx(p, c.id);
  const altered = revealTx(p, c.id, 98000n);
  await assert.rejects(
    R.retrieveInscription(`${r.id}i0`, "signet", { fetch: mock({ [`/tx/${r.id}/hex`]: hex.encode(altered.extract()), [`/tx/${r.id}/status`]: status }) }),
    /refusing it/,
  );
});

test("trailing bytes after a transaction are rejected", () => {
  const p = revealPayment(enc('{"a":1}'));
  const r = revealTx(p, commitTx(p).id);
  assert.throws(() => R.parseRawTx(hex.encode(r.extract()) + "00"), /Unexpected bytes/);
});
