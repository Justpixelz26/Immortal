#!/usr/bin/env node
// immortal-resurrect — revive an IMMORTAL agent without the IMMORTAL website.
//
//   immortal-resurrect <inscriptionId | dna.json> [--network mainnet|signet|testnet4]
//                      [--expect <sha256>] [--print-prompt] [--out dna.json] [--allow-unproven]
//                      [--chat] [--provider anthropic|openai] [--base-url URL] [--model ID]
//
// Chat keys come from the environment: ANTHROPIC_API_KEY, or OPENAI_API_KEY with --base-url
// for any OpenAI-compatible endpoint (OpenAI, OpenRouter, Vercel AI Gateway, Ollama…).

import { readFile, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import * as R from "../dist/index.js";

const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const opt = (n, d) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : d;
};
const target = args.find((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1].startsWith("--") && !["chat", "print-prompt", "allow-unproven"].includes(args[i - 1].slice(2))));

const dim = (s) => `\x1b[2m${s}\x1b[0m`;
const ok = (s) => `\x1b[32m${s}\x1b[0m`;
const bad = (s) => `\x1b[31m${s}\x1b[0m`;

if (!target || flag("help")) {
  console.log(`Usage: immortal-resurrect <inscriptionId | dna.json> [--network mainnet|signet|testnet4] [--expect <sha256>] [--allow-unproven]
                          [--print-prompt] [--out file] [--chat] [--provider anthropic|openai] [--base-url URL] [--model ID]`);
  process.exit(target ? 0 : 1);
}

let res;
let rawBytes;
if (/^[0-9a-f]{64}i\d+$/i.test(target)) {
  const network = opt("network", "mainnet");
  console.log(dim(`Retrieving ${target} from Bitcoin ${network}…`));
  res = await R.resurrectFromInscription(target, network, { expectedFingerprint: opt("expect"), allowUnproven: flag("allow-unproven") });
  const r = res.source.retrieved;
  rawBytes = r.bytes;
  console.log(`Transaction   ${r.txid} ${ok("(hashed locally, matches)")}`);
  console.log(`Commitment    ${r.contentCommitted ? ok("inscription script proven against the spent output (BIP 341)") : bad(flag("allow-unproven") ? "NOT proven; accepted only because --allow-unproven was given" : "NOT proven; refusing the bytes (use --allow-unproven to override)")}`);
  console.log(`Confirmed     ${r.confirmed ? ok(`yes, block ${r.blockHeight} (${r.blockTime})`) : bad("not yet")}`);
  console.log(`Content type  ${r.contentType}`);
  console.log(`Sources       ${r.sources.join(", ")}`);
  for (const w of r.warnings) console.log(bad(`Warning       ${w}`));
} else {
  const bytes = new Uint8Array(await readFile(target));
  rawBytes = bytes;
  res = await R.resurrectFromBytes(bytes, { expectedFingerprint: opt("expect"), name: target });
}

const v = res.verification;
console.log(`Fingerprint   ${v.fingerprint}`);
console.log(`Canonical     ${v.canonical ? ok("yes") : bad("no")}`);
if (v.matchesExpected !== null) console.log(`Matches       ${v.matchesExpected ? ok("yes") : bad("NO — this is not the expected DNA")}`);
for (const i of v.issues) console.log(bad(`Issue         ${i.path || "(root)"}: ${i.message}`));
for (const s of v.secrets) console.log(bad(`Secret?       ${s.path}: ${s.kind} (${s.excerpt})`));
if (!v.ok || (!v.dna && !v.legacyDna)) {
  console.log(bad("\nVerification failed. The agent was not reconstructed."));
  process.exit(2);
}
let dna = v.dna;
if (v.legacy) {
  console.log(bad("\nLegacy 1.0 DNA: hashed as the exact bytes given, not canonical."));
  if (res.source.kind !== "inscription") console.log(bad("This is a local fingerprint, not Bitcoin provenance."));
  // A legacy identity is upgraded in memory only so it can speak; the upgrade is a new, unsealed identity.
  dna = R.upgradeLegacyDna(v.legacyDna, {
    identityId: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    network: "devnet",
    preferredModel: opt("model", "anthropic/claude-haiku-5.5"),
  });
}
const proof = res.source.kind === "inscription" ? (res.source.retrieved.contentCommitted ? "Verified on Bitcoin" : "Verified (UNPROVEN commitment)") : "Local fingerprint checked";
console.log(ok(`\n${proof}. ${dna.name} (${dna.identityId}), lineage v${dna.lineage.version}.`));
console.log(dim(`Purpose: ${dna.purpose.slice(0, 240)}`));

if (opt("out")) {
  await writeFile(opt("out"), v.legacy ? rawBytes : R.canonicalize(dna));
  console.log(dim(`Wrote canonical DNA to ${opt("out")}`));
}
const system = R.buildSystemPrompt(dna, "the immortal-resurrect CLI");
if (flag("print-prompt")) console.log("\n" + system);

if (flag("chat")) {
  const providerName = opt("provider", process.env.ANTHROPIC_API_KEY ? "anthropic" : "openai");
  let provider;
  if (providerName === "anthropic") {
    if (!process.env.ANTHROPIC_API_KEY) throw new Error("Set ANTHROPIC_API_KEY to chat with Anthropic models");
    provider = R.anthropicProvider(process.env.ANTHROPIC_API_KEY);
  } else {
    provider = R.openAICompatibleProvider(opt("base-url", "https://api.openai.com/v1"), process.env.OPENAI_API_KEY);
  }
  const model = opt("model", dna.model.preferred);
  console.log(dim(`\nChatting through ${provider.name} with ${model}. The identity is preserved; the computation is yours. Ctrl+C to leave.\n`));
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const history = [];
  for (;;) {
    const q = (await rl.question("you › ")).trim();
    if (!q) continue;
    history.push({ role: "user", content: q });
    try {
      const a = await provider.complete({ system, messages: history.slice(-20), model, temperature: dna.model.temperature, maxTokens: dna.model.maxOutputTokens });
      history.push({ role: "assistant", content: a });
      console.log(`${dna.name} › ${a}\n`);
    } catch (e) {
      history.pop();
      console.log(bad(String(e.message || e)));
    }
  }
}
