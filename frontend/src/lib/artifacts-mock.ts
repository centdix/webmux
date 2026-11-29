// TEMPORARY: in-memory stand-in for the artifact endpoints until the backend
// lands. Every worktree gets the same sample set; removals last until reload.
import type { ArtifactContent, WorktreeArtifact } from "./types";

const LIVE_INTERVAL_MS = 5_000;

const PLAN_MD = `# Plan : refonte du cache

## Objectif

Réduire la latence du **snapshot** en gardant les PRs en mémoire.

| Étape | Fichier | Statut |
|---|---|---|
| 1. Types | \`domain/cache.ts\` | ✅ |
| 2. Adapter | \`adapters/cache.ts\` | 🚧 |
| 3. UI | \`TopBar.svelte\` | ⏳ |

### Détails

- Invalidation sur webhook
- TTL de 30 s
  - configurable plus tard

\`\`\`ts
export function readCache(key: string): Entry | null {
  return store.get(key) ?? null;
}
\`\`\`

> Hors scope : la persistance disque.

<script>alert("this must not run")</script>
<img src="x" onerror="alert('nor this')">

[Lien externe](https://example.com)
`;

const MOCKUP_HTML = `<!doctype html>
<html>
<head>
<style>
  body { font-family: system-ui, sans-serif; background: #f6f7f9; color: #1d2330; padding: 32px; }
  .card { background: white; border-radius: 12px; padding: 24px; max-width: 420px; box-shadow: 0 2px 12px rgba(0,0,0,.08); }
  button { background: #4f6df5; color: white; border: none; border-radius: 8px; padding: 8px 14px; cursor: pointer; }
  pre { background: #eef0f4; padding: 8px; border-radius: 6px; white-space: pre-wrap; }
</style>
</head>
<body>
  <div class="card">
    <h2>Mockup interactif</h2>
    <p>Le JS tourne dans une iframe sandboxée, sans accès à l'origine webmux.</p>
    <button id="count">Clics : 0</button>
    <pre id="probe">probe…</pre>
  </div>
  <script>
    let n = 0;
    document.getElementById("count").onclick = (e) => { n++; e.target.textContent = "Clics : " + n; };
    const probe = document.getElementById("probe");
    try { probe.textContent = "cookie: " + JSON.stringify(document.cookie); }
    catch (err) { probe.textContent = "cookie blocked: " + err.name; }
    fetch("/api/projects").then(
      (r) => { probe.textContent += "\\nfetch /api/projects: HTTP " + r.status; },
      (err) => { probe.textContent += "\\nfetch /api/projects blocked: " + err.message; },
    );
  </script>
</body>
</html>
`;

const NOTES_TXT = `Session notes
=============
- reproduced the flaky test 3/10 runs
- root cause: timer not awaited in teardown
`;

function liveMtime(): number {
  return Math.floor(Date.now() / LIVE_INTERVAL_MS) * LIVE_INTERVAL_MS;
}

function liveLog(): string {
  const at = new Date(liveMtime()).toLocaleTimeString();
  return `# Journal en direct\n\nCe fichier « change » toutes les 5 s pour tester le rafraîchissement.\n\nDernière écriture : **${at}**\n`;
}

interface MockEntry {
  artifact: Omit<WorktreeArtifact, "mtimeMs">;
  content: (() => string) | null;
  mtime: () => number | null;
}

const BOOT = Date.now();

function seed(dir: string): MockEntry[] {
  const at = new Date(BOOT).toISOString();
  const base = { createdAt: at, updatedAt: at, exists: true };
  return [
    {
      artifact: { ...base, id: "plan", path: `${dir}/docs/plan.md`, title: "Plan : refonte du cache", kind: "markdown", size: PLAN_MD.length },
      content: () => PLAN_MD,
      mtime: () => BOOT,
    },
    {
      artifact: { ...base, id: "live-log", path: `${dir}/live-log.md`, title: "live-log.md", kind: "markdown", size: 120 },
      content: liveLog,
      mtime: liveMtime,
    },
    {
      artifact: { ...base, id: "mockup", path: `${dir}/mockups/settings.html`, title: "Mockup settings", kind: "html", size: MOCKUP_HTML.length },
      content: () => MOCKUP_HTML,
      mtime: () => BOOT,
    },
    {
      artifact: { ...base, id: "notes", path: "/tmp/session-notes.txt", title: "session-notes.txt", kind: "text", size: NOTES_TXT.length },
      content: () => NOTES_TXT,
      mtime: () => BOOT,
    },
    {
      artifact: { ...base, id: "old-report", path: `${dir}/report.md`, title: "Ancien rapport", kind: "markdown", exists: false, size: null },
      content: null,
      mtime: () => null,
    },
  ];
}

const stores = new Map<string, MockEntry[]>();

function store(project: string, worktreeId: string): MockEntry[] {
  const key = `${project}:${worktreeId}`;
  let entries = stores.get(key);
  if (!entries) {
    entries = seed(`/home/me/${worktreeId}`);
    stores.set(key, entries);
  }
  return entries;
}

function delay(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 80));
}

export async function mockListArtifacts(project: string, worktreeId: string): Promise<WorktreeArtifact[]> {
  await delay();
  return store(project, worktreeId).map((entry) => ({ ...entry.artifact, mtimeMs: entry.mtime() }));
}

export async function mockArtifactContent(project: string, worktreeId: string, artifactId: string): Promise<ArtifactContent> {
  await delay();
  const entry = store(project, worktreeId).find((candidate) => candidate.artifact.id === artifactId);
  const mtimeMs = entry?.mtime();
  if (!entry?.content || mtimeMs == null) throw new Error(`Artifact file not found: ${entry?.artifact.path ?? artifactId}`);
  return { content: entry.content(), mtimeMs };
}

export async function mockDeleteArtifact(project: string, worktreeId: string, artifactId: string): Promise<void> {
  await delay();
  const entries = store(project, worktreeId);
  const index = entries.findIndex((entry) => entry.artifact.id === artifactId);
  if (index >= 0) entries.splice(index, 1);
}
