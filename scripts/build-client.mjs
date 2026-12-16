// Bundles src/client/* entries into dist/vendor/ (ESM, browser). Run by `npm run build`.
import { build } from "esbuild";
import { rm } from "node:fs/promises";

const outdir = "dist/vendor";
await rm(outdir, { recursive: true, force: true });
const result = await build({
  entryPoints: { identity: "src/client/identity.ts", bitcoin: "src/client/bitcoin.ts", solana: "src/client/solana.ts" },
  outdir,
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "browser",
  target: ["es2022"],
  minify: true,
  sourcemap: false,
  legalComments: "linked",
  chunkNames: "chunks/[name]-[hash]",
  define: { "process.env.NODE_ENV": '"production"', global: "globalThis" },
  metafile: true,
  logLevel: "warning",
  plugins: [
    {
      name: "no-server-modules",
      setup(b) {
        b.onLoad({ filter: /lib[\\/]server-only\.ts$/ }, (args) => ({ errors: [{ text: `server-only module bundled for the browser: ${args.path}` }] }));
        b.onResolve({ filter: /^node:/ }, (args) => ({ errors: [{ text: `Node builtin ${args.path} imported by browser code (${args.importer})` }] }));
      },
    },
  ],
});
const outs = Object.entries(result.metafile.outputs).filter(([f]) => f.endsWith(".js"));
for (const [f, o] of outs) console.log(`${f}  ${(o.bytes / 1024).toFixed(1)} kB`);
