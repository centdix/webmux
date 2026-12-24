import { join } from "node:path";
import type {
  AgentChatEvent,
  AgentChatItem,
  AgentChatSession,
  AppConfig,
  AppNotification,
  JiraIssue,
  LinearIssue,
  PendingWorktreeCreation,
  PrEntry,
  ProjectWorktreeSnapshot,
  WorktreeArtifact,
  WorktreeDiffResponse,
} from "../../packages/api-contract/src";
import { drawScreen, type Screen } from "./term";

const ROOT = join(import.meta.dir, "..");
const PROJECT = "acme-shop";

interface TermSocket {
  kind: "term";
  id: string;
  cols: number;
  rows: number;
}
interface ChatSocket {
  kind: "chat";
  id: string;
}
type SocketData = TermSocket | ChatSocket;

export interface ChatState {
  session: AgentChatSession;
  items: AgentChatItem[];
}

/** A stand-in for the webmux server: serves the built dashboard with scripted demo data. */
export class DemoServer {
  worktrees: ProjectWorktreeSnapshot[] = [];
  apiWorktrees: ProjectWorktreeSnapshot[] = [];
  pending: PendingWorktreeCreation[] = [];
  screens = new Map<string, Screen>();
  chats = new Map<string, ChatState>();
  linearIssues: LinearIssue[] = [];
  jiraIssues: JiraIssue[] = [];
  artifacts: WorktreeArtifact[] = [];
  artifactContent = "";
  diff: WorktreeDiffResponse | null = null;
  /** What the UI posted, for the scripts to react to. */
  onCreate: (body: { worktreeId: string }) => Promise<void> = async () => {};
  onPermission: () => void = () => {};
  onSend: (text: string) => void = () => {};
  onMode: (mode: "chat" | "terminal") => void = () => {};
  readonly unhandled = new Set<string>();

  #sockets = new Set<Bun.ServerWebSocket<SocketData>>();
  #notify = new Set<(event: string, data: AppNotification) => void>();
  #server: Bun.Server<SocketData>;

  constructor() {
    this.#server = Bun.serve<SocketData>({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 255,
      fetch: (request, server) => this.#fetch(request, server),
      websocket: {
        open: (ws) => {
          this.#sockets.add(ws);
          if (ws.data.kind === "term") ws.send(JSON.stringify({ type: "attached" }));
          else this.#sendSnapshot(ws);
        },
        close: (ws) => void this.#sockets.delete(ws),
        message: (ws, raw) => {
          const message = JSON.parse(String(raw));
          if (ws.data.kind !== "term" || message.type !== "resize") return;
          ws.data.cols = message.cols;
          ws.data.rows = message.rows;
          ws.send(`o\x1b[2J`);
          this.draw(ws.data.id);
        },
      },
    });
  }

  get url(): string {
    return `http://127.0.0.1:${this.#server.port}/`;
  }

  stop(): void {
    void this.#server.stop(true);
  }

  draw(id: string): void {
    const screen = this.screens.get(id);
    if (!screen) return;
    for (const ws of this.#sockets) {
      if (ws.data.kind === "term" && ws.data.id === id && ws.data.cols > 0)
        ws.send(`o${drawScreen(screen, ws.data.cols, ws.data.rows)}`);
    }
  }

  chat(id: string, event: AgentChatEvent): void {
    for (const ws of this.#sockets) if (ws.data.kind === "chat" && ws.data.id === id) ws.send(JSON.stringify(event));
  }

  notify(notification: AppNotification): void {
    for (const send of this.#notify) send("notification", notification);
  }

  #snapshot(id: string) {
    const chat = this.chats.get(id)!;
    return {
      epoch: "e1",
      session: chat.session,
      items: chat.items,
      hasMore: false,
      pending: chat.items.filter((item) => item.type === "permission_request" && item.status === "pending"),
    };
  }

  #sendSnapshot(ws: Bun.ServerWebSocket<SocketData>): void {
    if (this.chats.has(ws.data.id)) ws.send(JSON.stringify({ type: "snapshot", snapshot: this.#snapshot(ws.data.id) }));
  }

  async #fetch(request: Request, server: Bun.Server<SocketData>): Promise<Response | undefined> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (!path.startsWith("/api/")) return this.#file(path);

    if (path === "/api/projects") return Response.json({ projects: PROJECTS });
    if (path === "/api/projects/worktrees") {
      return Response.json({
        projects: [
          { prefix: PROJECT, name: PROJECT, worktrees: this.worktrees, pendingCreations: this.pending, error: null },
          { prefix: "acme-api", name: "acme-api", worktrees: this.apiWorktrees, pendingCreations: [], error: null },
        ],
      });
    }
    if (path === "/api/agents") return Response.json({ agents: [] });
    if (path === "/api/settings") return Response.json({ defaultAgentMode: "terminal" });
    if (path === "/api/notifications/stream") return this.#notificationStream(request);

    const route = path.replace(/^\/api\/projects\/[^/]+/, "");
    const id = route.match(/worktrees\/([^/]+)/)?.[1] ?? "";
    if (route.startsWith("/ws/agents/")) {
      server.upgrade(request, { data: { kind: "chat", id } });
      return undefined;
    }
    if (route.startsWith("/ws/")) {
      server.upgrade(request, { data: { kind: "term", id: route.slice(4), cols: 0, rows: 0 } });
      return undefined;
    }
    if (route === "/config") return Response.json(config(path.includes("acme-api") ? "acme-api" : PROJECT));
    if (route === "/worktrees" && request.method === "POST") {
      const body = (await request.json()) as { worktreeId: string };
      await this.onCreate(body);
      return Response.json(
        {
          worktrees: [{ worktreeId: body.worktreeId, branch: "x", tmux: { session: "s", windowTarget: "s:0" } }],
        },
        { status: 201 },
      );
    }
    if (route.endsWith("/chat/attach")) return Response.json(this.#snapshot(id));
    if (route.includes("/chat/permissions/")) {
      this.onPermission();
      return Response.json({ ok: true });
    }
    if (route.endsWith("/send")) {
      const { text } = (await request.json()) as { text: string };
      this.onSend(text);
      return Response.json({ ok: true, delivery: "typed" });
    }
    if (route.endsWith("/mode")) {
      const { mode } = (await request.json()) as { mode: "chat" | "terminal" };
      this.onMode(mode);
      return Response.json({ mode, changed: true });
    }
    if (route.endsWith("/content"))
      return new Response(this.artifactContent, {
        headers: { "Content-Type": "text/markdown", "X-Artifact-Mtime": String(this.artifacts[0]?.mtimeMs ?? 1) },
      });
    if (route.endsWith("/artifacts")) return Response.json({ artifacts: id === "rounding" ? [] : this.artifacts });
    if (route.endsWith("/diff")) return Response.json(this.diff);
    if (route === "/linear/issues") return Response.json({ availability: "ready", issues: this.linearIssues });
    if (route === "/jira/issues") return Response.json({ availability: "ready", issues: this.jiraIssues });
    if (route.endsWith("branches")) return Response.json({ branches: [{ name: "main" }] });
    if (route.endsWith("/dismiss")) return Response.json({ ok: true });
    this.unhandled.add(`${request.method} ${path}`);
    return Response.json({ error: "not in the demo" }, { status: 404 });
  }

  async #file(path: string): Promise<Response> {
    const base = path.startsWith("/fonts/") ? join(ROOT, "node_modules/@fontsource-variable") : join(ROOT, ".app");
    if (path === "/") return new Response(await indexHtml(), { headers: { "Content-Type": "text/html" } });
    const name = path.replace(/^\/fonts/, "");
    const file = Bun.file(join(base, name));
    return (await file.exists()) ? new Response(file) : new Response("", { status: 404 });
  }

  #notificationStream(request: Request): Response {
    const encoder = new TextEncoder();
    const listeners = this.#notify;
    const stream = new ReadableStream({
      start(controller) {
        const send = (event: string, data: AppNotification): void =>
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        controller.enqueue(encoder.encode(": hi\n\n"));
        listeners.add(send);
        request.signal.addEventListener("abort", () => listeners.delete(send));
      },
    });
    return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
  }
}

/** The built page, started only once the fonts are in: the terminal measures its cells when it opens. */
async function indexHtml(): Promise<string> {
  const html = await Bun.file(join(ROOT, ".app/index.html")).text();
  return html.replace("</head>", `<style>${FONT_CSS}</style></head>`).replace(
    /<script type="module" crossorigin src="([^"]+)"><\/script>/,
    (_, src) => `<script type="module">
      await Promise.all(["400 12px 'JetBrains Mono'", "700 12px 'JetBrains Mono'", "400 12px 'Inter Demo'"].map((f) => document.fonts.load(f)));
      await import("${src}");
    </script>`,
  );
}

const FONT_CSS = `
@font-face { font-family: "Inter Demo"; src: url(/fonts/inter/files/inter-latin-wght-normal.woff2); font-weight: 100 900; }
@font-face { font-family: "JetBrains Mono"; src: url(/fonts/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2); font-weight: 100 800; }
:root { --font-mono: "JetBrains Mono", "DejaVu Sans Mono", monospace !important; }
body { font-family: "Inter Demo", sans-serif !important; }
.diff-container .d2h-diff-table, .diff-container .d2h-code-line { font-family: "JetBrains Mono", monospace !important; }`;

const PROJECTS = [
  { prefix: PROJECT, name: PROJECT, path: "/home/dev/acme-shop", active: true },
  { prefix: "acme-api", name: "acme-api", path: "/home/dev/acme-api", active: false },
];

const AGENTS = [
  ["claude", "Claude"],
  ["codex", "Codex"],
  ["opencode", "OpenCode"],
  ["pi", "Pi"],
] as const;

function config(name: string): AppConfig {
  return {
    name,
    profiles: [{ name: "default" }, { name: "sandbox" }],
    agents: AGENTS.map(([id, label]) => ({
      id,
      label,
      kind: "builtin" as const,
      capabilities: {
        terminal: true as const,
        inAppChat: true,
        conversationHistory: true,
        interrupt: true,
        resume: true,
      },
    })),
    defaultProfileName: "default",
    defaultAgentId: "claude",
    localDefaultAgentId: null,
    autoName: true,
    startupEnvs: {},
    linkedRepos: [],
    linearAutoCreateWorktrees: false,
    autoRemoveOnMerge: false,
    projectDir: `/home/dev/${name}`,
    mainBranch: "main",
    ide: "cursor",
  };
}

export function worktree(
  id: string,
  branch: string,
  over: Partial<ProjectWorktreeSnapshot> = {},
): ProjectWorktreeSnapshot {
  const agent = over.agentName ?? "claude";
  return {
    id,
    managed: true,
    branch,
    label: null,
    path: `/home/dev/worktrees/${branch}`,
    dir: `/home/dev/worktrees/${branch}`,
    archived: false,
    profile: "default",
    agentName: agent,
    agentLabel: AGENTS.find(([key]) => key === agent)?.[1] ?? agent,
    agentTerminalStale: false,
    mux: true,
    dirty: false,
    unpushed: false,
    paneCount: 1,
    status: "idle",
    elapsed: "12m",
    services: [],
    prs: [],
    linearIssue: null,
    jiraIssue: null,
    creation: null,
    tabs: [],
    activeTabId: null,
    agentMode: "terminal",
    agentWaiting: false,
    ...over,
  };
}

export function pr(number: number, branch: string, over: Partial<PrEntry> = {}): PrEntry {
  return {
    repo: "",
    number,
    branch,
    state: "open",
    isDraft: false,
    reviewDecision: "none",
    url: `https://github.com/acme/shop/pull/${number}`,
    updatedAt: "2026-01-15T10:00:00Z",
    ciStatus: "success",
    ciChecks: [],
    comments: [],
    ...over,
  };
}
