# IMMORTAL — The Eternal Archive

Visual front-end handoff, built with dependency-free HTML, CSS and JavaScript.
The visual design follows the approved archive mockup. Five original WebP
architectural backgrounds form a pinned, reversible, scroll-driven walkthrough
with progressively moving, zooming cameras and short seam transitions.
This is **2.5D image-based motion, not a connected real-time 3D model**.
The images are separate clean assets so the scroll renderer can be replaced with
a single connected Three.js / R3F scene without rewriting the UI.

## Preview

Use an HTTP server on localhost; browser cryptographic functions need a secure
context, such as HTTPS or localhost.

```sh
cd dist
python3 -m http.server 8080
```

Open http://localhost:8080. The static site uses hash-based routes, so it works
from a simple host without server-side rewrite configuration.

For Vercel: deploy the project as a static site, with output directory `dist`,
no framework, no build command. Production preview: https://immortal-archive.vercel.app/. The source repository
is the editable project; the separate standalone HTML export is not required.

## Source map

- `dist/index.html`: accessible page shell.
- `dist/styles.css`: design tokens, mobile layouts, cinematic and app styles.
- `dist/app.js`: routes, scroll camera keyframes, agent creation, local drafts,
  explorer, profile, DNA upload/export, example recovery.
- `dist/integration.js`: explicit stub adapter, to replace with actual reviewed
  backend integrations.
- `dist/assets/`: clean scene assets (exterior, entrance, hall, record, exit)
  and the final engraved-glass agent emblems (genesis, oracle, atlas).

## Fully local functionality

- Example agents clearly labeled as examples.
- Two DNA draft creation paths (new token draft OR existing-mint draft).
- Solana public-key format checks; no on-chain ownership or mint validation.
- Versioned JSON export, exact serialized-content SHA-256 fingerprint.
- Local storage for drafts, no shared database.
- Search/filter, profile, DNA import and local structural checks.
- Interactive resurrection demo that does not claim Bitcoin provenance.
- Reduced motion, mobile layout, chapter navigation and direct app access.

## Claude integration tasks

Keep the visual language, routes, and responsive design. Prefer replacing
`integration.js` with a real backend API boundary before adding more visuals.
Research current supported Pump.fun, Solana RPC / wallet, and Bitcoin Ordinals
integrations. Add a real token association, confirmed inscription content
retrieval, exact content verification and provenance, an independent recovery
module, real inference and a secure backend. Use noncustodial signing and
explicit approval before any real transaction. Never include private keys or
secrets in Agent DNA; warn if information will be public and enduring.
Never fake mainnet activity, verification, market data, AI messages or runtime.

DNA schema is a prototype intended for review/versioning. SHA-256 hashes
the exact UTF-8 serialized file, not arbitrary semantically equivalent JSON.
Identity preservation does not guarantee identical model outputs,
ongoing computation, or complete historical memory.

## Visual refinement

The 2.5D camera renderer is in `initJourney()` of app.js. It is deliberately
independent of the fixed interface overlays. A later connected real-time 3D
environment can expose camera progress at the same normalized chapter stops
(0, .17, .37, .59, .81, 1). Keep an optimized image-based fallback for mobile
and reduced-motion users. Respect the protected interaction window for recovery.

Claude Code should read `CLAUDE.md` before beginning the backend integration.
