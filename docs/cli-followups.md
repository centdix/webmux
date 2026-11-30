# CLI: follow-ups

Open work on the `webmux` CLI, now a thin client over the server's HTTP API. Remove an item once it is done.

- **Isolated dev server saver:** with `WEBMUX_DEV_ISOLATED=1` the session snapshot saver still writes the same `.git` snapshot file as the live server and can overwrite it; gate it like the startup restore (see `isIsolatedDev()`).
- **`init` vs `project add`:** both generate `.webmux.yaml`; drop `init`, keep `project add`, move the dependency checks into `serve` / `service install` (see `cli-audit.md` §6).
