/**
 * Screenshots of the dashboard on mock data, with no backend:
 *
 *   bun scripts/screenshot.ts [--mobile] <out.png>
 *
 * To click around or change the data first, use `openDashboard` from a script.
 */
import { parseArgs } from "node:util";
import {
  hubApiPaths,
  projectApiBasePath,
  projectApiPaths,
  type AllProjectWorktreesResponse,
  type AppConfig,
  type BrowserStatus,
  type JiraIssuesResponse,
  type LinearIssuesResponse,
  type ProjectsResponse,
  type ProjectWorktreeSnapshot,
  type WorktreeArtifactListResponse,
} from "@webmux/api-contract";
import { chromium, devices, type Page } from "playwright-core";
import { createServer } from "vite";

const PROJECT = "demo-shop";
const TERMINAL_LAST_LINE = "Edited src/search.ts";
const TERMINAL_OUTPUT = [
  "\x1b[1mClaude Code\x1b[0m",
  "",
  "> Add filters to the search page",
  "",
  "\x1b[32m●\x1b[0m Reading the search page...",
  `\x1b[32m●\x1b[0m ${TERMINAL_LAST_LINE}`,
  "",
].join("\r\n");

function mockWorktree(branch: string, overrides: Partial<ProjectWorktreeSnapshot> = {}): ProjectWorktreeSnapshot {
  return {
    id: `wt-${branch}`,
    managed: true,
    branch,
    label: null,
    path: `/repo/${branch}`,
    dir: `/repo/${branch}`,
    archived: false,
    profile: "default",
    agentName: "claude",
    agentLabel: "Claude",
    agentTerminalStale: false,
    mux: true,
    dirty: false,
    unpushed: false,
    paneCount: 1,
    status: "idle",
    elapsed: "3m",
    services: [],
    prs: [],
    linearIssue: null,
    jiraIssue: null,
    creation: null,
    tabs: [],
    activeTabId: null,
    agentMode: null,
    agentWaiting: false,
    ...overrides,
  };
}

const projects: ProjectsResponse = {
  projects: [{ prefix: PROJECT, name: PROJECT, path: "/repo", active: true }],
};
const worktrees: AllProjectWorktreesResponse = {
  projects: [
    {
      prefix: PROJECT,
      name: PROJECT,
      worktrees: [
        mockWorktree("add-search-filters", { status: "running" }),
        mockWorktree("fix-cart-total"),
        mockWorktree("update-docs", { mux: false }),
      ],
      pendingCreations: [],
      error: null,
    },
  ],
};
const config: AppConfig = {
  name: PROJECT,
  profiles: [{ name: "default" }],
  agents: [
    {
      id: "claude",
      label: "Claude",
      kind: "builtin",
      capabilities: { terminal: true, inAppChat: true, conversationHistory: true, interrupt: true, resume: true },
    },
  ],
  defaultProfileName: "default",
  defaultAgentId: "claude",
  localDefaultAgentId: null,
  autoName: false,
  startupEnvs: {},
  linkedRepos: [],
  linearAutoCreateWorktrees: false,
  autoRemoveOnMerge: false,
  projectDir: "/repo",
  mainBranch: "main",
  ide: "cursor",
};
const linearIssues: LinearIssuesResponse = { availability: "disabled", issues: [] };
const jiraIssues: JiraIssuesResponse = { availability: "disabled", issues: [] };
const browserStatus: BrowserStatus = { state: "disconnected" };
const artifacts: WorktreeArtifactListResponse = { artifacts: [] };

const projectBase = projectApiBasePath(PROJECT);
const responses = new Map<string, unknown>([
  [hubApiPaths.fetchProjects, projects],
  [hubApiPaths.fetchAllProjectWorktrees, worktrees],
  [hubApiPaths.fetchBrowser, browserStatus],
  [projectBase + projectApiPaths.fetchConfig, config],
  [projectBase + projectApiPaths.fetchLinearIssues, linearIssues],
  [projectBase + projectApiPaths.fetchJiraIssues, jiraIssues],
  ...worktrees.projects[0].worktrees.map(({ id }): [string, unknown] => [
    projectBase + projectApiPaths.worktreeArtifacts.replace(":id", id),
    artifacts,
  ]),
]);

async function mockApi(page: Page): Promise<void> {
  await page.route(
    (url) => url.pathname.startsWith("/api/"),
    (route) => {
      const { pathname } = new URL(route.request().url());
      if (responses.has(pathname)) return route.fulfill({ json: responses.get(pathname) });
      if (pathname !== hubApiPaths.streamNotifications) console.warn(`No mock for ${pathname}`);
      return route.fulfill({ status: 404, json: { error: "Not mocked" } });
    },
  );
  await page.routeWebSocket(/\/api\//, (socket) => {
    let attached = false;
    // The terminal's first message is its size: output sent before it is lost.
    socket.onMessage(() => {
      if (attached) return;
      attached = true;
      socket.send(`o${TERMINAL_OUTPUT}`);
    });
  });
}

/** The dashboard on mock data, once its terminal shows. A `page.route` added
 *  by the caller wins over the mocks here; reload to apply it. */
export async function openDashboard({ mobile = false } = {}): Promise<{ page: Page; close: () => Promise<void> }> {
  // Never proxy to the live backend: nothing listens on this port.
  process.env.PORT = "1";
  // Its own cache, so a dev server running in this worktree keeps its own.
  const server = await createServer({
    root: `${import.meta.dirname}/..`,
    cacheDir: "node_modules/.vite-screenshot",
    logLevel: "warn",
    server: { port: 0 },
  });
  await server.listen();
  const url = server.resolvedUrls?.local[0];
  if (!url) throw new Error("Vite did not start");

  // Without WebGL the terminal uses its DOM renderer: with it, it is blank on a mobile page.
  const browser = await chromium.launch({ args: ["--disable-3d-apis"] });
  const context = await browser.newContext(mobile ? devices["iPhone 13"] : { viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await mockApi(page);
  await page.goto(url);
  await page.getByText(TERMINAL_LAST_LINE).waitFor();
  return {
    page,
    close: async () => {
      await browser.close();
      await server.close();
    },
  };
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({ options: { mobile: { type: "boolean" } }, allowPositionals: true });
  const out = positionals[0];
  if (!out) {
    console.error("Usage: bun scripts/screenshot.ts [--mobile] <out.png>");
    process.exit(1);
  }
  const { page, close } = await openDashboard({ mobile: values.mobile });
  await page.screenshot({ path: out });
  await close();
}
