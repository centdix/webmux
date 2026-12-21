# Jira Cloud tickets: handoff

For whoever continues the `jira-linear-integration` branch, on a machine with access to a real Jira Cloud site. The design and the reasons behind it are in [the plan](jira-cloud-plan.md). User documentation is in the [README](../README.md#jira-cloud-integration).

## Where it stands

The backend, dashboard and CLI are implemented. Automated tests use made-up tickets. The signed-in smoke test checked the dashboard and CLI on Jira Cloud with `acli` 1.3.22, and direct read-only probes confirmed the response format with 1.3.43. The branch includes the `main` merge and the long-terminal-prompt fix from #265.

## Before you start

- **This repository is public.** Never commit, push or put in a PR anything from the real site: ticket text, keys, project names, people, the site name, screenshots. When real output differs from the fixtures, copy its _shape_ into `backend/src/__tests__/fixtures/jira/work-items.json` with invented content.
- **Only read from Jira.** Webmux runs three commands: `auth status`, `workitem search` and `workitem view`. Nothing here needs any other `workitem` command.
- **Webmux has no login and listens on every network interface.** While it runs with Jira enabled, anyone who can reach the port can read the tickets. Use a trusted network or a firewall.
- **Keep tests away from the tmux you work in.** Run anything that starts tmux through `scripts/run-with-isolated-tmux.sh`, and never run `tmux kill-server` without `-L <socket>`.
- **Webmux uses `acli`, not another Jira connection.** If your agent reaches Jira through an MCP server or an API token, you still need to install [`acli`](https://developer.atlassian.com/cloud/acli/) and sign in with it.
- **PRs go to `centdix/webmux`**, not to the upstream repository.

## Set up

```sh
git clone https://github.com/centdix/webmux.git && cd webmux
git switch jira-linear-integration
bun install          # Bun 1.5 or later
bun run build
acli jira auth login --web
```

The checks, as CI runs them:

```sh
bun fmt --check && bun lint --max-warnings=0
bun run --cwd backend check && bun run --cwd frontend check && bun run check:bin
bun run test
```

At the end of step 4, on Linux, they were all clean: 1136 backend tests passed (3 skipped, they need a Docker image), 369 for `bin`, 627 for the frontend, 50 for the contract and 46 for `pi-acp`.

## 1. Check it against real Jira

The plan suggests a personal test site. A real one works too, as long as you only read from it and keep its data out of this repository.

### Compare the output

These commands show the shape of the output without printing ticket text. The first line defines the exact search Webmux runs.

```sh
search() { acli jira workitem search --jql 'assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC' --fields key,summary,status,priority,description --paginate --json; }

acli jira auth status | sed -E 's/(:).*/\1 …/'
search | jq -c 'type, length'
search | jq -r '[.[] | del(.fields.description) | paths(scalars) | map(tostring) | join(".")] | unique | .[]'
search | jq -c '[.[].fields.description | type] | unique'
search | jq -c '[.[].fields.description | .. | objects | .type? | strings] | unique'
search | jq -c '[.[].fields.status.statusCategory.key] | unique'
search | jq '[.[].key | select(test("^[A-Z][A-Z0-9]+-[0-9]+$") | not)] | length'
```

| What Webmux expects                                                   | If it differs                                                                                                                                                                                            |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth status` has a `Site:` line and an `Email:` line                 | Without the site, no ticket loads. See `readAccount` in `backend/src/adapters/acli.ts`.                                                                                                                  |
| `search` prints one JSON array, also when there are several pages     | The whole list fails. Check it with an account that has more open tickets than fit on one page, if you can.                                                                                              |
| Each ticket has `key`, `fields.summary` and `fields.status.name`      | One ticket without them makes the whole list fail. See `RawWorkItemSchema` in the same file.                                                                                                             |
| Descriptions are `object` (Atlassian's rich text), `string` or `null` | They come out empty. See `backend/src/lib/adf-markdown.ts`.                                                                                                                                              |
| Rich text nodes are ones that file handles                            | An unknown node keeps its text but loses its formatting.                                                                                                                                                 |
| Status categories are `new`, `indeterminate` or `done`                | Any other one counts as `new`, including `undefined`, which is Jira's No Category.                                                                                                                       |
| No key is refused: the last command prints `0`                        | **One key with an underscore, such as `MY_APP-12`, makes the whole list fail.** Extend `JiraIssueKeySchema` in `packages/api-contract/src/schemas.ts`, and the branch matching in `findLinkedJiraIssue`. |

Then check the errors:

- **Missing or inaccessible ticket.** `acli` returns localized stderr and no structured status, even with `--json`. Webmux returns 502 with generic lookup help rather than guessing a 404 from the language.
- **Expired login.** This is the least certain part. Webmux shows the sign-in help only when the error starts with `unauthorized`, which is what a signed-out `acli` says. Nobody has seen what an _expired_ login says. If it differs, the panel shows a general error instead. `acli jira auth logout` only reproduces the signed-out case, and it signs the user out, so ask them first.

### Try it in Webmux

Start a separate server on a throwaway repository. Replace `/path/to/webmux` with this checkout:

```sh
mkdir jira-check && cd jira-check && git init -b main
printf 'integrations:\n  jira:\n    enabled: true\n' > .webmux.yaml
git add .webmux.yaml && git commit -m init

env -u TMUX -u TMUX_PANE WEBMUX_DEV_ISOLATED=1 WEBMUX_DEV_STATE_SCOPE="$PWD" \
  bash /path/to/webmux/scripts/run-with-isolated-tmux.sh \
  bun /path/to/webmux/bin/webmux.js serve --server 6121
```

Open `http://localhost:6121`. For the CLI, run this from another terminal, in the same `jira-check` folder:

```sh
bun /path/to/webmux/bin/webmux.js --server 6121 add --from-jira ENG-123
```

This starts a real agent on a real ticket. Pick a harmless one, or tell the agent with `--prompt` to only summarize it.

Check that:

- [ ] The Jira section (under the worktree list, collapsed at first) shows your open tickets from every Jira project, without the done ones or other people's.
- [ ] A ticket with rich text reads correctly in the dialog, and its link opens the right page in Jira.
- [ ] **Implement** and `--from-jira` both start in `jira-check`, on a branch like `ENG-123-fix-login`. The agent gets the ticket and your instructions once.
- [ ] The top bar links the worktree to its ticket. After a refresh it shows the status too, if the ticket is assigned to you.
- [ ] A ticket assigned to someone else works with `--from-jira`.
- [ ] With `integrations.jira.enabled: false` and a restart, there is no Jira section and ordinary worktrees still work.
- [ ] If Webmux runs as a service, it still finds `acli` and its login after `webmux service restart`.

## Long terminal prompts

Oversized agent launch commands are staged in a private file under the worktree's Git metadata directory and removed as the shell opens them. tmux sees only the path; the agent still receives the full ticket and any additional instructions as its first user message.

## Smaller known gaps

- A failed create closes the dialog and loses the typed instructions. Every create does this, not only from Jira.
- With Linear and Jira both open in a short window (about 560 px), the worktree list is almost hidden.
- A web address typed as plain text in a ticket is not clickable in the dialog. Real Jira links are.
- Atlassian says `acli` will be deprecated, without a date. Every call to it is in `backend/src/adapters/acli.ts`, so that it can be replaced.

## Where things are

| Part                                               | Files                                                                                                                          |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `acli` calls, parsing and error mapping            | `backend/src/adapters/acli.ts`                                                                                                 |
| Rich text to Markdown                              | `backend/src/lib/adf-markdown.ts`                                                                                              |
| Ticket cache, branch names, links to worktrees     | `backend/src/services/jira-service.ts`                                                                                         |
| Agent prompt from a ticket                         | `backend/src/services/jira-seed-service.ts`, `issue-seed.ts` (shared with Linear)                                              |
| Routes                                             | `backend/src/routes/integration-routes.ts` (list), `worktree-routes.ts` (create)                                               |
| API types                                          | `packages/api-contract/src/schemas.ts`, `contract.ts`                                                                          |
| Dashboard                                          | `frontend/src/lib/JiraPanel.svelte`, `JiraButton.svelte`; `IssuePanel.svelte`, `IssueDetailDialog.svelte` (shared with Linear) |
| CLI                                                | `bin/src/commands.ts`, `worktree-commands.ts`                                                                                  |
| Fake `acli` and its tickets                        | `backend/src/__tests__/fake-acli.ts`, `backend/src/__tests__/fixtures/jira/work-items.json`                                    |
| End-to-end tests, with a real server, CLI and tmux | `bin/src/jira.e2e.test.ts`, `e2e-server.ts`                                                                                    |
