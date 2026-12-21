# Jira Cloud tickets in Webmux

Give developers a single place to see their assigned Jira tickets and start an agent in the repository they choose. The dashboard’s **Implement** button and `webmux add --from-jira ENG-123` will use the same worktree creation path.

## What ships first

- **Account and scope.** Use the active Atlassian CLI (`acli`) account and Jira Cloud site on the Webmux server. Show assignments across every Jira project that account can access. As in the proposed Linear-style backlog, exclude the Done status category and sort by most recently updated.
- **Repository choice.** The active Webmux project determines where work starts. Show its name in the creation dialog and keep that target fixed if the user switches projects while the dialog is open. A Jira project key never selects a repository.
- **Start work.** Show the ticket key, summary, status, priority, description and Jira link. Let the user choose a branch, agent and profile and add instructions. Default to a branch like `ENG-123-fix-login` and give the agent the ticket context.
- **CLI choice.** `acli` 1.3.43 announces that it will be deprecated, without a date, and recommends the [Teamwork Graph CLI](https://developer.atlassian.com/cloud/twg-cli/). Ship with `acli` and revisit the choice once Atlassian publishes a timeline.
- **Read-only access.** The developer starts work explicitly. Defer label-triggered creation, Jira transitions, comments and linked PR discovery.

## 1. Develop locally with synthetic tickets

Start without an Atlassian account or an installed CLI. Define synthetic search and detail responses for two active assignments in different projects, a Done ticket and an unassigned ticket. Include one rich description with a list, a link and a code block, and one empty description.

After defining the contracts, put a test-only executable named `acli` on the isolated test server's `PATH`. Check the actual command arguments, including JQL and pagination, then return the expected JSON for each command. Simulate an expired login and a failed lookup through exit codes and stderr. Use the same executable for the dashboard and CLI smoke tests with a disposable repository and a test agent that records its prompt.

Treat fixture shapes as provisional until the live check in step 5. The fake verifies what Webmux requests and how it handles responses. Only Jira can verify which tickets the query actually returns.

## 2. Define types and contracts

Define the backend Jira issue and lookup result types first. Add schemas in `packages/api-contract/src/schemas.ts`, routes in `contract.ts` and shared frontend types in `frontend/src/lib/types.ts`. Add the typed project API call in `frontend/src/lib/api.ts` before building the UI.

| Project API under `/api/projects/{prefix}` | Request and response                                                                                                                                                                                                                                                                            |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /jira/issues`                         | Return 200 with `{ availability, issues }`. Availability is `disabled`, `missing_cli`, `unauthenticated` or `ready`. Each issue has a key, title, URL, project key, status, optional priority and description, and suggested branch. Use the existing 502 error envelope for upstream failures. |
| `POST /worktrees`                          | Extend the existing body with `{ "fromJira": { "issueKey": "ENG-123" } }`. Accept normal creation options. Validate the key and reject simultaneous `fromJira` and `fromLinear` with 400. Return the existing 201 worktree response.                                                            |
| Worktree snapshots                         | Add an optional nullable `jiraIssue` containing the matched key, URL and status. Older snapshots can omit it. Keep provider identity explicit wherever Jira and Linear share UI.                                                                                                                |

Test valid keys including project names with digits, malformed input, conflicting sources and compatibility with ordinary and Linear requests.

## 3. Implement and test the backend

1. **Configuration and lookup.** Add `integrations.jira.enabled` to project config, local overrides and the template. Default to off so existing installations opt in. When enabled, run `acli` with an argument array and a bounded timeout. Use the service account’s existing login. Map missing installation and expired login to setup instructions. A signed-out `view` only reports “failed to fetch work item details”, so check `acli jira auth status` after a failed lookup to tell an expired login from a Jira failure. Judge success by the exit code, since `acli` can print notices to stderr when it succeeds. Keep every `acli` call in one adapter module so the CLI can be replaced. Keep a successful empty search distinct from a failed search.
2. **Assigned tickets.** Wire the search into `routes/integration-routes.ts`. Take the project key from the ticket key: `search --fields` refuses `project` and `updated`, while `view` accepts them. Build the browser link as `https://<site>/browse/<key>`, with the site reported by `acli jira auth status`. The `self` URL in the ticket JSON points to an internal Atlassian host. Normalize descriptions to readable Markdown, preserving lists, links and code blocks. Share a short-lived assignment cache and concurrent lookups across enabled repositories on the same account and site. Refresh on account or site changes. Test pagination, missing fields, malformed output, timeouts and concurrent requests.
3. **Worktree creation.** In `routes/worktree-routes.ts`, fetch the selected ticket by key before calling the lifecycle service. Include its key, link, summary and description, then append the user's instructions once. Generate a valid branch from the key and sanitized summary, falling back to the key. Honor explicit branch, base and existing-branch choices. Reuse normal conflict checks and multi-agent creation. A failed lookup must leave zero worktrees or agent sessions behind. Return 503 with setup instructions when Jira is disabled, the CLI is missing or a sign-in error is recognized. Return 502 with generic help for other lookup failures: `acli` doesn't expose a structured status for a missing or inaccessible ticket.
4. **Existing worktrees.** In `project-context.ts` and `services/snapshot-service.ts`, match a complete key in a branch against cached assignments, case-insensitively. Match `feature/eng-123-fix` to `ENG-123` and distinguish it from `ENG-1234`. Avoid running a CLI process per branch or blocking snapshots on Jira. A custom branch without a key has no inferred Jira link. A worktree created from a ticket saves its key and URL, so it keeps the link when the ticket is done, reassigned or someone else's, whatever the branch is called. The status comes from the cached assignments and is unknown when the ticket is not among them.

## 4. Connect the dashboard, then the CLI

- **Dashboard.** Extract the shared list and detail UI from `LinearPanel.svelte` and `LinearDetailDialog.svelte`. Build with fixtures first, then connect a separate Jira section through `App.svelte` and the existing project cache. Support search by key or title, setup guidance, loading, empty and error states. Route **Implement** through `CreateWorktreeDialog.svelte`. Show the matched ticket in the top bar and include its key in worktree search.
- **CLI.** Add `--from-jira <key>` to `bin/src/commands.ts` and wire parsing, validation and the request in `bin/src/worktree-commands.ts`. Resolve tickets on the server for both entry points. Keep progress on stderr and preserve structured output. Document setup and usage in the README.
- **Tests.** Exercise both surfaces with the same ticket. Assert the destination repository, source field, branch override and extra instructions. Cover a project switch during creation, a Jira and Linear issue sharing a key, and a failed lookup followed by a successful retry. Run the existing Linear tests, including linked PR selection and auto-create.

## 5. Release checks

Run `bun run --cwd backend check`, `bun run --cwd frontend check`, `bun run check:bin` and `bun run test`. Use `scripts/run-with-isolated-tmux.sh` for Webmux and tmux smoke tests.

### Live check on a personal test site

Create a separate Jira Cloud Free site with a personal account and fictional tickets. One user and two projects are enough. Assign an open ticket in each project and a Done ticket to yourself, then leave another open ticket unassigned. Keep company credentials and ticket data on the work system. [Jira Free plan](https://www.atlassian.com/software/jira/guides/more/jira-editions)

Run the real CLI as the OS user that runs Webmux. Substitute an actual test ticket key for `ENG-123`.

```sh
acli jira auth login --web
acli jira auth status
acli jira workitem search \
  --jql 'assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC' \
  --fields key,summary,status,priority,description --paginate --json
acli jira workitem view ENG-123 --fields key,summary,status,priority,description,project --json
```

Confirm the service can find the executable and access the login after restart. Compare real output with the fixtures, especially the site in `auth status`, rich text and missing fields. Open one generated browser link. Update the adapter and fixtures as needed. Check multi-page behavior with synthetic data if the site fits on one page.

Atlassian documents [browser login](https://developer.atlassian.com/cloud/acli/reference/commands/jira-auth-login/), [authentication status](https://developer.atlassian.com/cloud/acli/reference/commands/jira-auth-status/), [paginated search](https://developer.atlassian.com/cloud/acli/reference/commands/jira-workitem-search/) and [ticket lookup](https://developer.atlassian.com/cloud/acli/reference/commands/jira-workitem-view/).

| Scenario                                                                                        | Expected result                                                                                                                                                                    |
| ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Two open tickets from different Jira projects, one Done ticket and one assigned to someone else | Both open assignments appear in either enabled repository. The other two stay out of the list.                                                                                     |
| Select **Implement** for one ticket and run `webmux add --from-jira` for the other              | Each starts in the intended repository. Both agents receive the correct ticket content and user instructions. The generated branches link back to the right tickets after refresh. |
| Jira disabled, CLI missing, login expired or issue inaccessible                                 | Disabled projects skip Jira calls. Enabled projects explain how to recover. Ordinary worktree creation and Linear remain usable.                                                   |
