# Docker sandbox

Run agents in Docker containers, so an agent's mistakes stay away from your machine. A profile needs only `runtime: docker`:

```yaml
profiles:
  sandbox:
    runtime: docker
```

webmux does the rest:

- **Image:** without an `image`, webmux builds a slim default image (debian, git, gh, Node 24, sudo) the first time it is needed and tags it `webmux-sandbox:<hash>`. That first worktree waits a minute or two for the build, and the build output goes to the server log.
- **Agents:** the worktree's agent (claude, codex, opencode, pi, or a [custom agent](agents.md#custom-agents) with `sandboxInstall`) is installed on first launch into the `webmux-sandbox-tools` volume, which every sandbox shares. Your host config for each built-in agent (`~/.claude`, `~/.codex`, …) is mounted when it exists, along with auth env vars such as `ANTHROPIC_API_KEY`. To refresh the installed agents, run `docker volume rm webmux-sandbox-tools`.
- **User:** the agent runs as a `webmux` user with your UID/GID and passwordless `sudo`. Files it writes in the worktree belong to you, and it can install anything.
- **Git and GitHub:** webmux forwards your GitHub token (`GH_TOKEN`, `GITHUB_TOKEN`, or `gh auth token`) and your git identity. `git push`, cloning private repos and `gh pr create` work, and SSH GitHub remotes are routed through the token. Your SSH agent is forwarded for other remotes. `~/.ssh` and `~/.gitconfig` are not mounted.
- **Host protection:** the sandbox protects your machine from accidents; it is not meant to contain a hostile agent. Each container gets its own git config and its own copy of the repo's `.git/hooks`, made when it starts. Commits, branches and objects are shared with the host repo. In the sandbox, `git config`, `git push -u` and hook installers (husky, `lefthook install` in an npm `prepare` script) work, and the host never reads or runs what they write. The sandbox still reads the host's current `.git/config`. The host's `.git/config`, `.git/hooks` and the worktree's git link files are read-only inside the container. `push.default` is set to `current`, so a plain `git push` pushes the branch to the same name on `origin`.

A custom `image` only needs `sh`, `awk`/`find`/`stat` (busybox is fine), `useradd` (or busybox `adduser`), git, and Node/npm. Node/npm is used to install agents and the `bun` that runs the in-container `webmux` CLI.

Containers use host networking (`--network host`): a dev server in the container listens directly on the host, and the `webmux` CLI is mounted into the container so agents can run `webmux port get <label>` there too. On macOS this needs Docker Desktop 4.34 or later with _Settings → Resources → Network → Enable host networking_ turned on (signed in; not compatible with Enhanced Container Isolation), or OrbStack, which supports it natively. webmux can't detect the setting, so it logs a reminder when it launches a container on macOS.
