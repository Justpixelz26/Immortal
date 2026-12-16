# IMMORTAL — Claude Code handoff

IMMORTAL is an agent identity preservation platform. A creator prepares a
portable AI Agent DNA identity tied to a Solana token. The intended prototype
uses Bitcoin inscriptions for recoverable public identity records, and a
separate inference runtime to run a restored agent.

## Preserve the approved design

- Keep the existing cinematic, scroll-driven limestone archive, warm amber
  lighting, ivory app surfaces, typography, layout, and mobile/reduced-motion
  behavior. The current motion is 2.5D, not a true unified 3D scene.
- Do not replace the approved imagery with generic gradients, stock art, crypto
  logos, or dashboards. The three approved glass emblems are
  `dist/assets/genesis.webp`, `oracle.webp`, and `atlas.webp`.
- Maintain all existing pages, hash routes and responsive flows. If a framework
  migration is necessary, obtain visual parity before introducing new behavior.

## Founding agent identities

These are examples until backed by real, verified data and AI inference.
The owner intends the following Solana memecoin-focused utilities:

- **Genesis**: launch discovery and research — track newly launched tokens,
  bonding progress, trading activity, and distribution with configurable rules.
- **Oracle**: market intelligence — aggregate real market and public social
  trends, document emerging narratives and cite evidence with timestamps.
- **Atlas**: on-chain research — maps transactions, funding relationships and
  potential wallet clusters. Be transparent about uncertainty; transfer
  relationships are not definitive proof of common ownership.

Do not claim live feeds, transactions, or agent responses without a real data
source. No agent executes trades in this starter.

## Integration sequence

1. Inspect `dist/app.js`, `dist/integration.js`, `dist/index.html`,
   `dist/styles.css`, and README. Run the app locally and verify current routes.
2. Propose a reviewed architecture and schema. Version the public Agent DNA
   format, define immutable identity fields and optional snapshot/memory fields.
   Keep credentials, private conversation content and other secrets out of DNA
   that will be published. A local fingerprint is not on-chain verification.
3. Add real server-side API endpoints, a data store for indexed records and
   opt-in user data, and environment validation. Never ship API keys or server
   credentials to the browser. Use a noncustodial wallet adapter and explicit
   transaction review/approval. Keep a devnet/test environment as appropriate.
4. Research current official Solana RPC, Pump.fun and Bitcoin inscription
   APIs/protocol constraints. Implement verified token mint association, mint
   creation only when requested, exact Bitcoin inscription bytes retrieval,
   hashing/provenance validation and deterministic recovery of the versioned
   DNA payload. Separate indexer/provider availability from verified on-chain
   provenance. Do not infer that a token mint alone proves ownership.
5. Implement model inference from a reconstructed agent identity, server-side
   provider credentials, rate limits, and clear error states. Add verified data
   adapters for the founding agents. Preserving identity cannot guarantee exact
   outputs, full memory or perpetual computation.
6. Replace the explicit adapter stubs in `dist/integration.js` with actual
   APIs, preserving truthful statuses and fallback handling. Test create/export,
   token association, preservation/retrieval, hash validation, resurrection
   and chat end-to-end in a test environment before enabling mainnet actions.
7. Maintain responsive/mobile accessibility and test every route; keep sample
   agents clearly marked until real records are configured.

## Deployment

Existing live visual frontend: https://immortal-archive.vercel.app/
Vercel project: immortal-archive (Rudy team). Do not overwrite a different
Vercel project named immortal. The initial project is static and dependency-free.
Use the repository as source of truth. If adding a backend or framework, update
build settings explicitly; do not silently change the production domain. Do not
deploy experimental live transaction flows without review.

## Secrets and configuration

Document required env variables in a non-secret `.env.example` once providers
are selected. Use local environment files and Vercel environment settings for
actual values. Never commit keys, wallet seed phrases or tokens.

## Backend layout

Binding plan: `docs/ARCHITECTURE.md`. Summary of what exists:

- `api/` — Vercel Functions (Web `GET`/`POST(request)` handlers). Dynamic segments come from
  file names (`api/agents/[slug]/chat.ts`); read them with `param(req, "/api/agents/:slug/chat", "slug")`
  from `lib/http.ts`. Wrap bodies in `run()` so config/gate errors become clear responses.
- `lib/` — server-only (`lib/server-only.ts` guard). `env.ts` validates every variable (zod) and owns
  network gating (`networks()`, `assertPumpLaunch`, `assertBtcInscribe`). `db.ts` calls Supabase RPCs
  (`public.immortal_*`, writes need `IMMORTAL_SERVER_SECRET`) or the local dev store. `deps.ts` wires the
  pure modules (`create/publish.ts`, `association.ts`, `verify.ts`) to real services.
- `packages/resurrect/` — Agent DNA v2 (canonical bytes, fingerprint, validation, secret scan, legacy 1.0
  import, inscription retrieval with txid + BIP-341 proof, `buildSystemPrompt`). Zero dependencies.
- `src/client/` → `dist/vendor/` browser bundles (esbuild), loaded on demand by `dist/integration.js`,
  which `dist/app.js` uses for every real feature.
- `supabase/migrations/` — 0001–0003 are live; 0004 (pg_cron schedule) is applied only once production
  serves the API.
- `lib/agents/` — Genesis, Oracle, Atlas data adapters and read-only chat tools; `api/research/*`,
  `api/webhooks/helius.ts`, `api/cron/[job].ts`.
- Tests: `npm test`. Never weaken the security fixes recorded in tests (commitment proof, txid check,
  keypair/BIP-39 blocking, strict base64, prompt fence, budget reservation, pinned signing domain).
