import { defineConfig, mergeConfig } from "vitest/config";
import viteConfig from "./vite.config.ts";

export default mergeConfig(
  viteConfig,
  defineConfig({
    resolve: {
      conditions: ["browser"],
    },
    test: {
      environment: "happy-dom",
      silent: "passed-only",
      include: ["src/**/*.test.ts"],
      setupFiles: ["src/test-setup.ts"],
      coverage: {
        provider: "v8",
        include: ["src/**/*.ts", "src/**/*.svelte"],
        exclude: ["src/test-setup.ts", "src/vite-env.d.ts", "src/**/__tests__/**"],
      },
    },
  }),
);
