import { cp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { BROWSER_EXTENSION_ZIP } from "@webmux/api-contract/browser";
import { zipSync } from "fflate";

const root = import.meta.dir;
const dist = join(root, "dist");
// The webmux server serves this folder, so the dashboard can link to the zip.
const dashboardDist = join(root, "../../frontend/dist");

await rm(dist, { recursive: true, force: true });
await Bun.build({
  entrypoints: [join(root, "src/background.ts"), join(root, "src/popup.ts")],
  outdir: dist,
  target: "browser",
});
for (const asset of ["manifest.json", "popup.html", "popup.css", "icons"]) {
  await cp(join(root, asset), join(dist, asset), { recursive: true });
}

const files: Record<string, Uint8Array> = {};
for await (const path of new Bun.Glob("**/*").scan(dist)) {
  files[`webmux-browser-extension/${path.replaceAll("\\", "/")}`] = await Bun.file(join(dist, path)).bytes();
}
await mkdir(dashboardDist, { recursive: true });
await Bun.write(join(dashboardDist, BROWSER_EXTENSION_ZIP), zipSync(files));
