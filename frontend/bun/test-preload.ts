import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { plugin } from "bun";
import { SveltePlugin } from "./svelte-plugin";

GlobalRegistrator.register({ url: "http://localhost/" });
plugin(SveltePlugin({ forceSide: "client", development: true }));
await import("../src/test-setup");
