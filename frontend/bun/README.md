# Spike: Bun-only frontend

Throwaway branch to pick the "Bun seul" migration back up. Context and results
are in `docs/architecture-audit.md` (section « Bun seul pour le frontend »).
Nothing here is wired into the default dev, build or test commands.

## What's here

- `svelte-plugin.ts`, `options.ts`: the official `bun-plugin-svelte` source
  (copied from `oven-sh/bun/packages/bun-plugin-svelte`, never published past
  0.0.6), with two fixes marked `SPIKE`: Svelte's default whitespace handling,
  and a CSS cache that survives `bun test --isolate`.
- `tailwind-plugin.ts`: re-exports `bun-plugin-tailwind`, so the root
  `bunfig.toml` can resolve it from the frontend workspace.
- `build.ts`: production build with `Bun.build` into `frontend/dist-bun`.
- `test-preload.ts` / `test-preload-jsdom.ts`: `bun test` preloads (happy-dom,
  or jsdom for the DOMPurify tests), wired by `frontend/bunfig.toml` and
  `frontend/bunfig.jsdom.toml`.
- `checks/`: Playwright scripts used for the measurements.

The backend serves `frontend/index.html` with HMR when
`WEBMUX_BUN_FRONTEND=1` (see `STATIC_DIR` in `backend/src/server.ts`), using the
plugins in the root `bunfig.toml` under `[serve.static]`.

## Re-running

Use a Bun release newer than 1.4.5: the `vi` API the tests need (`vi.mocked`,
`vi.hoisted`, `vi.resetModules`, `vi.stubGlobal`) only exists in canary there.

```sh
# dev: one server, HMR (no --watch: it would restart on every .svelte change)
WEBMUX_DEV_ISOLATED=1 WEBMUX_DEV_STATE_SCOPE="$PWD" WEBMUX_BUN_FRONTEND=1 PORT=4101 \
  bash scripts/run-with-isolated-tmux.sh bun backend/src/server.ts

# production build, then serve it
(cd frontend && bun bun/build.ts)
WEBMUX_DEV_ISOLATED=1 WEBMUX_DEV_STATE_SCOPE="$PWD" WEBMUX_STATIC_DIR="$PWD/frontend/dist-bun" PORT=4101 \
  bash scripts/run-with-isolated-tmux.sh bun backend/src/server.ts

# tests
(cd frontend && bun test --conditions=browser --isolate src)
(cd frontend && bun --config=bunfig.jsdom.toml test --conditions=browser --isolate \
  src/lib/markdown.test.ts src/lib/ArtifactViewerDialog.test.ts)

# measurements (from a directory where `playwright` is installed)
bun frontend/bun/checks/hmr-check.ts http://localhost:4101/ "$PWD/frontend/src/App.svelte" /tmp/shot
bun frontend/bun/checks/page-check.ts http://localhost:4101/
```

## Still open

- `ArtifactViewerDialog` fails under jsdom ("not a valid instance of Node" when
  Svelte tears down the DOM).
- xterm is no longer a separate chunk: load it with `import()`.
- HMR of `.svelte.ts` rune modules is untested.
- `public/` is copied by `build.ts`, and `index.html` links became relative.
