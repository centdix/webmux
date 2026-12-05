import globalJsdom from "global-jsdom";
import { plugin } from "bun";
import { SveltePlugin } from "./svelte-plugin";

globalJsdom(undefined, { url: "http://localhost/", pretendToBeVisual: true });
plugin(SveltePlugin({ forceSide: "client", development: true }));
await import("../src/test-setup");
