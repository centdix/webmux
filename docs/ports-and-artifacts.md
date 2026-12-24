# Dev server ports and artifacts

## Dev server ports

![dev server ports](https://github.com/windmill-labs/webmux/raw/main/site/static/videos/health.gif)

webmux hands out dev server ports on demand instead of from config. Run a server as `PORT=$(webmux port get <label>) <cmd>` in a command pane, a hook or an agent shell:

```bash
webmux port get web              # print a free port for "web" in this worktree
webmux port get web --keep       # same, but never release it for being idle
webmux port get web --port 5173  # register a port the tool picked itself
webmux port ls                   # list this worktree's ports (and which are kept)
webmux port rm web               # release it
```

- Ports come from 4100–4999 and are never held by two worktrees at once. The same label returns the same port.
- The dashboard links each port while something listens on it.
- A port nothing has listened on for 5 minutes is released, unless it was registered with `--keep`. Use `--keep` for ports that must stay stable, such as ones written to `.env` or used in OAuth callbacks.
- Removing a worktree releases all its ports.
- Docker sandboxes use host networking, so `webmux port get` works the same inside them. On macOS this needs Docker Desktop with host networking enabled, or OrbStack (see [Docker sandbox](docker-sandbox.md)).

## Artifacts

Register a file (a plan, report, screenshot, or other generated file) to show it in the dashboard's artifacts menu:

```bash
webmux artifact add plan.md                 # register a file, print its id and viewer link
webmux artifact add plan.md --title "Plan"  # same, with a custom title
webmux artifact add screenshot.png          # preview PNG, JPEG, WebP, or GIF (up to 5 MiB)
webmux artifact ls                          # list this worktree's artifacts
webmux artifact rm <id|path>                # unregister it (never deletes the file)
```

`add` prints the artifact id, then a dashboard link that selects the worktree and opens the artifact in the viewer. The link uses the address your browser last reached the dashboard at (a tunnel or another host included), or `http://localhost:<port>` before any dashboard has loaded. Agents are told to put that link in their reply.

Registering a new file sends a dashboard notification. Registering the same path again updates the artifact without notifying.
