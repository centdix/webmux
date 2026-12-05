import { SveltePlugin } from "./svelte-plugin";
import tailwind from "bun-plugin-tailwind";
import { cp, rm } from "node:fs/promises";

const out = new URL("../dist-bun/", import.meta.url).pathname;
await rm(out, { recursive: true, force: true });
const t = performance.now();
const result = await Bun.build({
  entrypoints: [new URL("../index.html", import.meta.url).pathname],
  outdir: out,
  target: "browser",
  minify: true,
  splitting: true,
  sourcemap: "linked",
  naming: { chunk: "assets/[name]-[hash].[ext]", asset: "assets/[name]-[hash].[ext]", entry: "[name].[ext]" },
  plugins: [SveltePlugin({ development: false }), tailwind],
});
if (!result.success) {
  for (const l of result.logs) console.error(l);
  process.exit(1);
}
await cp(new URL("../public/", import.meta.url).pathname, out, { recursive: true });
console.log(`built in ${(performance.now() - t).toFixed(0)} ms`);
for (const o of result.outputs)
  console.log(o.kind.padEnd(10), (o.size / 1024).toFixed(1).padStart(8), "KB", o.path.replace(out, ""));
