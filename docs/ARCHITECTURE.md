# IMMORTAL — backend architecture (approved plan, Dec 16 2026)

The approved visual frontend in `dist/` stays as-is: static HTML/CSS/JS, hash routes, 2.5D
journey and approved emblem images. Technology is added beside it, not instead of it.

## Layout

```
dist/                 approved static frontend (served as-is). Only change: integration.js
                      becomes a real adapter and small status UI is added in existing styles.
dist/vendor/          build output: browser bundles (wallet, inscription, resurrect) — generated
src/client/           sources for dist/vendor bundles (esbuild, ESM, no framework)
api/                  Vercel Functions (Node, Web Request/Response handlers)
lib/                  server libraries shared by api/ (never imported by browser code)
packages/resurrect/   zero-dependency open-source recovery module + CLI (immortal-resurrect)
supabase/migrations/  schema for the `immortal` schema in the Hatchery Supabase project
test/                 vitest suites
```

Vercel project: `immortal-archive` (framework: none, outputDirectory `dist`, buildCommand
`npm run build`). Never deploy to the other project named `immortal`. Preview deployments first;
production only after the owner reviews.

## Networks and gating

- Solana: Pump.fun launches on devnet by default. Mainnet launch requires
  `IMMORTAL_PUMP_NETWORK=mainnet` AND `PUMP_MAINNET_ENABLED=true`. Token lookup/attach works on mainnet
  (read-only).
- Bitcoin: new inscriptions on signet by default; mainnet requires `IMMORTAL_BTC_NETWORK=mainnet` AND
  `BTC_MAINNET_ENABLED=true`. Reading/verifying mainnet inscriptions is always allowed (read-only).
- AI: Vercel AI Gateway via Vercel OIDC (no key) or `AI_GATEWAY_API_KEY`; hard daily budget.

## Agent DNA v2 (`schemaVersion: "2.0"`)

Keeps the frontend's v1.0 field names, adds canonical serialization:
- Canonical bytes = JSON with keys sorted (UTF-16 order), no insignificant whitespace, NFC strings,
  finite numbers. Fingerprint = SHA-256 of exactly those bytes. Those bytes are what is inscribed.
- Immutable identity fields: schemaVersion, identityId (UUID v4), name, description, purpose,
  personality, instructions, knowledge (array of {title, content}), model {preferred, temperature,
  maxOutputTokens, minContextTokens}, image? {sha256, mime, uri?, data?}, createdAt (ISO UTC),
  token {chain:"solana", network, mode:"new"|"existing", mint|null, symbol|null},
  lineage {version, parent|null}.
- NOT in DNA: preservation status, runtime status, treasury balances, conversations, secrets.
- Token association recorded separately when the mint is not known before preservation:
  an association record {fingerprint, mint, network, kind, wallet, signature, evidence} signed by the
  creator wallet and verified on-chain (creator / launch tx). Stored in the registry; can later be
  inscribed as a child record (Eternal Memory, phase 2).
- v1.0 files (frontend prototype) are still importable: hashed as exact uploaded bytes, flagged
  "legacy, not canonical", never marked Bitcoin-verified unless retrieved from an inscription.

## Verification vocabulary (must stay truthful in UI)

- "Local fingerprint" — hash of a file in the browser. Not provenance.
- "Registry copy" — stored by IMMORTAL. Not provenance.
- "Verified on Bitcoin" — bytes retrieved from the inscription's reveal transaction, txid checked,
  BIP-341 commitment proven, SHA-256 equals the DNA fingerprint, confirmed (mainnet ≥3 conf).
- Indexer/provider availability (mempool.space, ordinals.com) is reported separately from provenance.

## Founding agents (data adapters, read-only, cited with timestamps)

- Genesis: new Pump.fun launches (Helius / Solana RPC on the Pump program), bonding-curve progress
  from on-chain curve accounts, holder distribution (getTokenLargestAccounts), configurable rules.
- Oracle: market + narrative intelligence: DexScreener + GeckoTerminal (trending/new pools) and an
  X data adapter through a third-party provider (provider-agnostic interface; off until a key exists).
- Atlas: wallet investigation: Helius Wallet API (balances, history, transfers; identity + funded-by
  on paid plans, otherwise first-funder derived from history), funding graph; always states that
  transfer links are not proof of common ownership.
Agents get read-only tools only; no trading, no wallets, no signing.

## Scheduling

Supabase pg_cron + pg_net call `POST /api/cron/<job>` with `CRON_SECRET` (Vercel Hobby crons are
daily only). Jobs: genesis-indexer (1 min), oracle-snapshot (5 min), reverify-pending (10 min).
