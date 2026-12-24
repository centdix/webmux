# Integrations

## GitHub

![PR and CI](https://github.com/windmill-labs/webmux/raw/main/site/static/videos/ci.gif)

Each worktree shows its pull request status, CI checks and review comments. This needs the [`gh`](https://cli.github.com) CLI, logged in. To remove worktrees when their PR merges, or to track PRs in linked repos, see `integrations.github` in the [configuration schema](configuration.md#full-schema).

## Linear

![linear integration](https://github.com/windmill-labs/webmux/raw/main/site/static/videos/linear.gif)

See your assigned Linear issues alongside your worktrees. Webmux matches branches to issues automatically, so you can browse your backlog, pick an issue, and spin up a worktree for it in one click.

**Auto-create from labels.** When the server polls your assigned Linear issues, it auto-creates a worktree for each issue labeled **`webmux`**, seeded with the issue title + description as the agent prompt.

Each issue is processed once while it stays in Todo + labeled. Remove the label and re-add it to retrigger.

The watcher polls every 60 seconds by default. Override with `LINEAR_AUTO_CREATE_POLL_INTERVAL_MS` (milliseconds) in `~/.config/webmux/.env`.

**Setup — `LINEAR_API_KEY`.** Everything above needs a [Linear API key](https://linear.app/settings/account/security) in the server's environment. webmux runs as a single machine-wide service started from your home directory, so put the key in `~/.config/webmux/.env` — a `KEY=value` file the server loads at startup regardless of which directory it runs from, so it survives `webmux update`:

```bash
mkdir -p ~/.config/webmux
echo 'LINEAR_API_KEY=lin_api_...' >> ~/.config/webmux/.env
chmod 600 ~/.config/webmux/.env
webmux service restart
```

Your assigned issues appear in the dashboard once the service restarts.

## Jira Cloud

See the open Jira tickets assigned to you, from every Jira project your account can access, and start an agent on one of them. webmux only reads from Jira: it never edits, moves or comments on a ticket.

**From the dashboard.** The Jira section under the worktree list finds tickets by key or title. Click a ticket to read it, or **Implement** to start work. The dialog names the webmux project the work starts in: the one you had open, whatever Jira project the ticket is from. Leave the branch empty to get one like `ENG-123-fix-login`, or choose your own branch, agent and profile. The agent gets the ticket's key, link, title and description, followed by any instructions you add.

**From the CLI.** Run this inside the repository to work in. It takes any ticket your account can see, assigned to you or not:

```bash
webmux add --from-jira ENG-123
webmux add my-login-work --from-jira ENG-123 --prompt "Start with a failing test."
```

**Linked worktrees.** The top bar links a worktree to its ticket and shows the ticket's status, and the worktree search and `webmux list --search ENG-123` find it by ticket key. A worktree created from a ticket stays linked whatever its branch is called. Any other worktree is linked when its branch contains the key of an open ticket assigned to you, such as `feature/eng-123-fix`.

**Setup.** webmux reads Jira through Atlassian's CLI, with the login of the user that runs webmux:

1. Install [`acli`](https://developer.atlassian.com/cloud/acli/) on the machine that runs webmux, in a directory on the server's `PATH`.
2. Sign in as the user that runs webmux: `acli jira auth login --web`.
3. Enable Jira in each project's `.webmux.yaml`, or in `.webmux.local.yaml` to enable it only for you. It is off by default:

   ```yaml
   integrations:
     jira:
       enabled: true
       statuses: [Backlog, To Do, In Progress] # Optional ticket picker filter
   ```

   Use Jira status names, not board column names. Omit `statuses` or set it to `[]` to show all non-Done assignments. The filter does not affect worktree links or `webmux add --from-jira`.

4. Restart webmux: `webmux service restart`.

If `acli` is missing or asks you to sign in, the Jira section says what to run. If a ticket lookup fails, check the key and that the server's Jira account can open the ticket, then try again. `acli` doesn't provide a status code that distinguishes a missing or inaccessible ticket from other lookup failures.
