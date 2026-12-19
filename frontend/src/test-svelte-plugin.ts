import { plugin } from "bun";
import { compile, compileModule } from "svelte/compiler";

// Compiles `.svelte` components and `.svelte.ts` rune modules for `bun test`.
plugin({
  name: "svelte-test",
  setup(build) {
    const ts = new Bun.Transpiler({ loader: "ts" });
    build.onLoad({ filter: /\.svelte$/ }, async ({ path }) => {
      const source = await Bun.file(path).text();
      const { js } = compile(source, { filename: path, generate: "client", dev: true, css: "injected" });
      return { contents: js.code, loader: "ts" };
    });
    build.onLoad({ filter: /\.svelte\.[jt]s$/ }, async ({ path }) => {
      const source = await Bun.file(path).text();
      const js = path.endsWith(".ts") ? ts.transformSync(source) : source;
      return { contents: compileModule(js, { filename: path, generate: "client", dev: true }).js.code, loader: "js" };
    });
  },
});
