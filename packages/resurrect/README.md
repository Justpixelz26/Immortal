# immortal-resurrect

Retrieve, verify and revive an ContinuSI agent from its Bitcoin inscription or a DNA file, without the ContinuSI
website. Zero runtime dependencies. Runs in modern browsers and Node 18+.

The identity is preserved; computation still requires a compatible model, infrastructure and funding. This
module gives you back the identity, proves it is the one that was inscribed, and hands you a system prompt for
any chat model you choose.

- Format specification: [SPEC.md](./SPEC.md) (Agent DNA `schemaVersion "2.0"`; legacy 1.0 files import as "legacy, not canonical")
- Protocol documentation: `/docs` on any ContinuSI deployment

## Command line

```sh
# Retrieve from Bitcoin, verify, and chat (keys come from the environment)
npx immortal-resurrect <inscription-id> --network signet --chat

# Pin the identity you expect; fail with exit code 2 if it differs
npx immortal-resurrect <inscription-id> --network signet --expect <sha256-fingerprint>

# Save the verified canonical DNA, and print the exact system prompt a model would receive
npx immortal-resurrect <inscription-id> --network signet --out agent.immortal.json --print-prompt

# Verify a downloaded file
npx immortal-resurrect ./agent.immortal.json --expect <sha256-fingerprint>
```

| Flag | Meaning |
|---|---|
| `--network mainnet\|signet\|testnet4` | Bitcoin network of the inscription. Default `mainnet` |
| `--expect <sha256>` | Fingerprint you expect. A mismatch fails verification |
| `--out <file>` | Write the verified canonical DNA |
| `--print-prompt` | Print the system prompt built from the DNA |
| `--chat` | Open a terminal conversation with the agent |
| `--provider anthropic\|openai` | Chat provider. Default: `anthropic` when `ANTHROPIC_API_KEY` is set, else `openai` |
| `--base-url <url>` | Any OpenAI-compatible endpoint: OpenAI, OpenRouter, Vercel AI Gateway, Ollama, LM Studio, vLLM |
| `--model <id>` | Model to use. Default: the DNA's `model.preferred` |

Environment: `ANTHROPIC_API_KEY`, or `OPENAI_API_KEY` with `--base-url`. Keys are read from the environment only and
never written anywhere. Exit status is `2` when verification fails.

What the CLI checks, in order: the reveal transaction hashes to the requested txid; the inscription script is
committed to by the output it spends (BIP 341); the content type is `application/json`; the body is canonical,
valid DNA 2.0 (or an exact-bytes legacy 1.0 file, labelled as such), free of credentials and, if given, equal to the expected fingerprint.

## Library

```ts
import { resurrectFromInscription, resurrectFromBytes, buildSystemPrompt } from "immortal-resurrect";

const { source, verification } = await resurrectFromInscription("<txid>i0", "signet", {
  expectedFingerprint: "<sha256>",           // optional
  endpoints: { esplora: "https://mempool.space/signet/api" }, // optional; any Esplora API
  fetch,                                     // optional; inject your own (proxy, cache, tests)
});

if (!verification.ok || !verification.dna) {
  console.error(verification.issues);         // [{ path, message }]; legacy 1.0 files land in verification.legacyDna
} else {
  const system = buildSystemPrompt(verification.dna, "my host");
  // send `system` plus the conversation to any chat model
}
```

### Retrieval

| Export | Description |
|---|---|
| `resurrectFromInscription(id, network, opts?)` | Retrieve and verify. Returns `{ source: { kind: "inscription", retrieved }, verification }` |
| `resurrectFromBytes(bytes, opts?)` | Verify a file's bytes. `opts`: `expectedFingerprint`, `name` |
| `retrieveInscription(id, network, opts?)` | Exact body bytes plus `txid`, `contentType`, `confirmed`, `blockHeight`, `blockTime`, `sources`, `txidVerified`, `contentCommitted`, `warnings` |
| `parseInscriptionId(id)` | `{ txid, index }`, or throws with a readable message |
| `DEFAULT_ENDPOINTS`, `EXPLORERS` | Public Esplora / ord bases and explorer links per network |

### Verification

| Export | Description |
|---|---|
| `verifyDnaBytes(bytes, expected?, { allowLegacy? })` | `{ ok, fingerprint, canonical, legacy, schemaVersion, matchesExpected, issues, secrets, dna, legacyDna, bytes }` |
| `importDnaFile(bytes, expected?)` | A file chosen by a person: v2 must be canonical; 1.0 is accepted and flagged `legacy`. `provenance: "local-file"` (never Bitcoin provenance) |
| `validateLegacyDna(value)`, `upgradeLegacyDna(v1, opts)` | Check a 1.0 file; convert it into a new v2 identity to review and seal |
| `isSolanaAddress(s)` | Base58 that decodes to 32 bytes |
| `canonicalize(value)` | Canonical JSON string (SPEC section 3) |
| `sealDna(dna)` | `{ canonical, bytes, fingerprint }`; throws above 60,000 bytes |
| `validateDna(value)` | Schema issues as `{ path, message }[]` |
| `scanSecrets(value)` | Credential findings, `severity: "block" \| "warn"` |
| `sha256Hex(data)`, `toHex`, `fromHex`, `utf8` | Helpers |
| `DNA_SCHEMA_VERSION`, `LEGACY_SCHEMA_VERSION`, `DNA_MAX_BYTES`, `DNA_LIMITS` | `"2.0"`, `"1.0"`, `60000`, field limits |

### Bitcoin primitives

| Export | Description |
|---|---|
| `parseRawTx(hexOrBytes)` | Inputs with witnesses, outputs, and the stripped serialisation |
| `computeTxid(tx)` | Double SHA-256 of the stripped serialisation, byte-reversed |
| `envelopesFromTx(tx)` | Every inscription envelope, in index order, with its input |
| `taprootCommits(script, control, outputScript)` | BIP 341 check that a leaf script is committed to by a P2TR output |

### Running an agent

| Export | Description |
|---|---|
| `buildSystemPrompt(dna, host?)` | System prompt that fences the DNA as untrusted data under fixed host rules |
| `anthropicProvider(key, base?, fetch?)` | Minimal Anthropic Messages client |
| `openAICompatibleProvider(base, key?, fetch?)` | Minimal client for any OpenAI-compatible endpoint |

## Security notes

- **Sources are not trusted.** The reveal transaction must hash to the requested txid, and the inscription script is
  proven against the taproot key of the output it spends. If that proof cannot be made (for example, the spent
  transaction is unavailable), `contentCommitted` is `false` and a warning explains why.
- **Confirmation is reported, not proven.** Block height and time come from the data source. Use your own node or
  compare two sources when it matters.
- **DNA is untrusted input.** It is parsed strictly and unknown fields are rejected. `buildSystemPrompt` places persona
  text inside an `<agent_dna>` container that it cannot close, under rules it cannot override: no tools, no wallet,
  no signing, no requests for seed phrases, no financial advice.
- **Never put secrets in DNA.** Inscriptions are public and permanent. `scanSecrets` catches common credentials; it is
  a heuristic, not a guarantee. If a DNA contains a credential, treat it as compromised.
- **No keys leave your machine.** The CLI reads chat keys from the environment and sends them only to the provider
  you chose.

## Development

```sh
npm run build   # tsc, then add .js extensions to dist/ for Node's ESM loader
npm test        # builds, then runs node --test test/*.test.mjs
```

Sources use extensionless relative imports so bundlers can consume `src/` directly; `scripts/esm-extensions.mjs`
adds the extensions Node needs to `dist/`. Tests use real transactions built with `@scure/btc-signer` and
`micro-ordinals`, including a forged witness that keeps the txid, to check the commitment proof.

MIT licensed.
