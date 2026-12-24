import { join } from "node:path";
import { CLIP_NAMES } from "../src/clips";
import page from "./index.html";

const PUBLIC = join(import.meta.dir, "../public");
const video = () => Bun.file(join(import.meta.dir, "../out/webmux-demo.mp4"));

const startedAt = Date.now();

/** Live preview of the video: picks up scenes as they are filmed. Loopback only, unless HOST names another address. */
const server = Bun.serve({
  hostname: process.env.HOST ?? "127.0.0.1",
  port: Number(process.env.PORT ?? 0),
  development: false,
  routes: {
    "/": page,
    "/webmux-demo.mp4": async () =>
      (await video().exists())
        ? new Response(video(), { headers: { "Content-Disposition": "attachment", "Cache-Control": "no-cache" } })
        : new Response("Not rendered yet", { status: 404 }),
    "/clips.json": async () => {
      const rendered = await video().exists();
      let version = `${rendered}-`;
      const clips: Record<string, unknown> = {};
      for (const name of CLIP_NAMES) {
        const file = Bun.file(join(PUBLIC, `clips/${name}.json`));
        const exists = await file.exists();
        clips[name] = exists ? await file.json() : null;
        version += `${exists ? file.lastModified : 0}-`;
      }
      return Response.json({ startedAt, version, rendered, clips });
    },
    "/clips/:file": (request) => {
      const { file } = request.params;
      if (!/^[a-z]+\.mp4$/.test(file)) return new Response("", { status: 404 });
      return new Response(Bun.file(join(PUBLIC, "clips", file)), { headers: { "Cache-Control": "no-cache" } });
    },
  },
});
console.log(`Preview on ${server.url}`);
