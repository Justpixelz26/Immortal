// The sources use extensionless relative imports so bundlers (Turbopack, webpack, Vite) can
// consume src/ directly. Node's ESM loader needs explicit extensions, so add ".js" to dist/.
import { readdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
const dist = fileURLToPath(new URL("../dist/", import.meta.url));
for (const f of await readdir(dist)) {
  if (!/\.(js|d\.ts)$/.test(f)) continue;
  const p = dist + f;
  const s = await readFile(p, "utf8");
  const t = s.replace(/(from\s+["'])(\.\.?\/[^"']+?)(["'])/g, (m, a, spec, b) => (/\.(m?js|json)$/.test(spec) ? m : `${a}${spec}.js${b}`));
  if (t !== s) await writeFile(p, t);
}
