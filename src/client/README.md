# src/client — browser bundle sources

esbuild bundles these entries into `dist/vendor/` (generated, git-ignored) during `npm run build`:

| Entry | Output | Contents |
|---|---|---|
| `identity.ts` | `dist/vendor/identity.js` | Agent DNA v2 (packages/resurrect), form → DNA draft (`draft.ts`), image processing |
| `bitcoin.ts` | `dist/vendor/bitcoin.js` | Ordinals commit/reveal builder + BTC wallet adapters |
| `solana.ts` | `dist/vendor/solana.js` | Pump.fun launch transaction checks, mint keypair, Wallet Standard connect/sign (`sol-wallet.ts`), RPC via `/api/rpc/<network>` |

Rules: no server secrets, no imports from `lib/` modules that import `lib/server-only.ts`
(the build fails if one is bundled). `dist/integration.js` loads these bundles lazily (dynamic import) and is the only
frontend module that talks to `/api/*`; `dist/app.js` renders its results.
