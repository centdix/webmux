import { join } from "node:path";
import { bundle } from "@remotion/bundler";
import { renderMedia, selectComposition } from "@remotion/renderer";

const OUTPUT = join(import.meta.dir, "out/webmux-demo.mp4");
/** Remotion downloads its own when unset. */
const browserExecutable = process.env.CHROME;

const serveUrl = await bundle({
  entryPoint: join(import.meta.dir, "src/index.ts"),
  publicDir: join(import.meta.dir, "public"),
});
const composition = await selectComposition({ serveUrl, id: "demo", browserExecutable });
await renderMedia({
  composition,
  serveUrl,
  browserExecutable,
  codec: "h264",
  crf: 20,
  muted: true,
  colorSpace: "bt709",
  concurrency: 5,
  outputLocation: OUTPUT,
});
console.log(`${composition.durationInFrames / composition.fps}s → ${OUTPUT}`);
