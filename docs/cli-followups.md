# CLI: follow-ups

Open work on the `webmux` CLI, now a thin client over the server's HTTP API. Remove an item once it is done.

- **CLI overhaul:** in progress as a PR stack, plan in [`cli-audit.md`](cli-audit.md).
- **`init` vs `project add`:** both generate `.webmux.yaml`; drop `init`, keep `project add`, move the dependency checks into `serve` / `service install` (see `cli-audit.md` §6).
