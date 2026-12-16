# src/client — browser bundle sources

esbuild bundles these entries into `dist/vendor/` (generated, git-ignored) during `npm run build`:

| Entry | Output | Contents |
|---|---|---|
| `identity.ts` | `dist/vendor/identity.js` | Agent DNA v2 (packages/resurrect) + image processing |
| `bitcoin.ts` | `dist/vendor/bitcoin.js` | Ordinals commit/reveal builder + BTC wallet adapters |
| `solana.ts` | `dist/vendor/solana.js` | Pump.fun launch transaction checks, mint keypair, wallet signing |

Rules: no server secrets, no imports from `lib/` modules that import `lib/server-only.ts`
(the build fails if one is bundled). The approved frontend (`dist/app.js`, `dist/integration.js`)
is not wired to these bundles yet; that is the next phase.
