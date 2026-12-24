import { DEFAULT_CONFIG_CREATED_NOTICE } from "@webmux/api-contract";
import type {
  AppConfig,
  IdeKind,
  ManualOrder,
  PrEntry,
  ProjectRepo,
  ToastInput,
  WorktreeCreationPhase,
  WorktreeInfo,
} from "./types";
import { THEME_KEYS, getTheme } from "./themes";
import type { ThemeKey } from "./themes";

export const SSH_STORAGE_KEY = "wt-ssh-host";
export const THEME_STORAGE_KEY = "wt-theme";
export const LAST_SELECTED_WORKTREE_STORAGE_KEY = "wt-last-selected-worktree";
/** The key dates from the project rail, since removed: the width still spans the
 *  whole sidebar. The legacy key saved the list's width alone. */
export const SIDEBAR_WIDTH_STORAGE_KEY = "wt-sidebar-width-with-rail";
export const LEGACY_SIDEBAR_WIDTH_STORAGE_KEY = "wt-sidebar-width";
export const FAVORITE_WORKTREE_KEYS_STORAGE_KEY = "wt-favorite-worktree-keys";
export const LAST_PROJECT_STORAGE_KEY = "wt-last-project";
export const COLLAPSED_PROJECTS_STORAGE_KEY = "wt-collapsed-projects";
export const MOVED_WORKTREES_STORAGE_KEY = "wt-moved-worktrees";
export const MOVED_PROJECTS_STORAGE_KEY = "wt-moved-projects";
const LEGACY_SIDEBAR_WIDTH_OFFSET = 48;
const DEFAULT_SIDEBAR_WIDTH = 268;
export const MIN_SIDEBAR_WIDTH = 188;
export const MAX_SIDEBAR_WIDTH = 500;
export const DIFF_PANEL_WIDTH_STORAGE_KEY = "wt-diff-panel-width";
export const DEFAULT_DIFF_PANEL_WIDTH = 700;
export const ARTIFACT_PANEL_WIDTH_STORAGE_KEY = "wt-artifact-panel-width";
export const DEFAULT_ARTIFACT_PANEL_WIDTH = 480;
export const CI_PANEL_WIDTH_STORAGE_KEY = "wt-ci-panel-width";
export const DEFAULT_CI_PANEL_WIDTH = 500;
export const MIN_SIDE_PANEL_WIDTH = 320;
/** The terminal or chat keeps at least this much beside the side panel. */
export const MIN_MAIN_CONTENT_WIDTH = 360;

export function prLabel(pr: Pick<PrEntry, "repo" | "number">): string {
  return pr.repo ? `${pr.repo} #${pr.number}` : `PR #${pr.number}`;
}

export function isDraftPr(pr: Pick<PrEntry, "state" | "isDraft">): boolean {
  return pr.state === "open" && pr.isDraft;
}

export function isApprovedPr(pr: Pick<PrEntry, "state" | "reviewDecision">): boolean {
  return pr.state === "open" && pr.reviewDecision === "approved";
}

export function isChangesRequestedPr(pr: Pick<PrEntry, "state" | "reviewDecision">): boolean {
  return pr.state === "open" && pr.reviewDecision === "changes_requested";
}

export function prBadgeClass(pr: Pick<PrEntry, "state" | "isDraft">): string {
  if (pr.state === "merged") return "bg-merged/20 text-merged";
  if (pr.state === "closed") return "bg-danger/20 text-danger";
  if (isDraftPr(pr)) return "bg-muted/20 text-muted";
  if (pr.state === "open") return "bg-success/20 text-success";
  return "bg-muted/20 text-muted";
}

export function ciStatusDotClass(ciStatus: PrEntry["ciStatus"]): string {
  if (ciStatus === "failed") return "bg-danger";
  if (ciStatus === "success") return "bg-success";
  if (ciStatus === "pending") return "bg-warning animate-pulse";
  return "bg-muted";
}

const IDES: Record<IdeKind, { scheme: string; label: string }> = {
  cursor: { scheme: "cursor", label: "Cursor" },
  vscode: { scheme: "vscode", label: "VS Code" },
};

export function ideLabel(ide: IdeKind): string {
  return IDES[ide].label;
}

export function makeIdeFileUrl(path: string | null | undefined, sshHost: string | null, ide: IdeKind): string | null {
  if (!path) return null;
  const scheme = IDES[ide].scheme;
  if (sshHost) return `${scheme}://vscode-remote/ssh-remote+${sshHost}${path}`;
  return `${scheme}://file${path}`;
}

/** A folder opens in a window of its own, so it doesn't replace the one in use. */
export function makeIdeUrl(dir: string | null | undefined, sshHost: string | null, ide: IdeKind): string | null {
  const url = makeIdeFileUrl(dir, sshHost, ide);
  return url && `${url}?windowId=_blank`;
}

/** Repos a project header acts on: the project's own first, then each linked
 *  repo with a directory. Until its config loads, only pulling main is known. */
export function projectRepos(config: AppConfig | undefined, sshHost: string): ProjectRepo[] {
  if (!config) return [{ repo: null, label: "main", ideUrl: null }];
  return [
    { repo: null, label: config.mainBranch || "main", ideUrl: makeIdeUrl(config.projectDir, sshHost, config.ide) },
    ...config.linkedRepos.flatMap((linked) =>
      linked.dir
        ? [{ repo: linked.alias, label: linked.alias, ideUrl: makeIdeUrl(linked.dir, sshHost, config.ide) }]
        : [],
    ),
  ];
}

export function ideLabelForUrl(url: string): string {
  const scheme = url.split(":", 1)[0];
  const entry = Object.values(IDES).find((ide) => ide.scheme === scheme);
  return entry ? entry.label : IDES.cursor.label;
}

/** A random v4 UUID. `crypto.randomUUID` only exists in secure contexts, and
 *  the dashboard is often served over plain http (e.g. a tailnet address). */
export function randomUuid(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** How long ago an ISO time was, compactly: "just now", "5m ago", "3h ago", "2d ago", then the date. */
export function timeAgo(iso: string, now: number = Date.now()): string {
  const minutes = Math.floor((now - Date.parse(iso)) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(iso).toLocaleDateString();
}

export function searchMatch(needle: string, haystack: string): boolean {
  return haystack.toLowerCase().includes(needle.toLowerCase());
}

export function loadSavedTheme(): ThemeKey {
  const stored = localStorage.getItem(THEME_STORAGE_KEY);
  if (stored && (THEME_KEYS as readonly string[]).includes(stored)) return stored as ThemeKey;
  return "github-dark";
}

function projectStorageKey(baseKey: string, projectPrefix: string): string {
  return projectPrefix ? `${baseKey}:${projectPrefix}` : baseKey;
}

function loadStoredString(key: string): string | null {
  const stored = localStorage.getItem(key)?.trim();
  return stored ? stored : null;
}

function saveStoredString(key: string, value: string | null): void {
  if (value) {
    localStorage.setItem(key, value);
    return;
  }
  localStorage.removeItem(key);
}

export function loadLastProject(): string | null {
  return loadStoredString(LAST_PROJECT_STORAGE_KEY);
}

export function saveLastProject(projectPrefix: string | null): void {
  saveStoredString(LAST_PROJECT_STORAGE_KEY, projectPrefix);
}

/** The id of the worktree last selected in a project. */
export function loadSavedSelectedWorktree(projectPrefix: string): string | null {
  return loadStoredString(projectStorageKey(LAST_SELECTED_WORKTREE_STORAGE_KEY, projectPrefix));
}

export function saveSelectedWorktree(projectPrefix: string, worktreeId: string | null): void {
  saveStoredString(projectStorageKey(LAST_SELECTED_WORKTREE_STORAGE_KEY, projectPrefix), worktreeId);
}

function parseArray(stored: string | null): unknown[] {
  if (!stored) return [];
  try {
    const parsed: unknown = JSON.parse(stored);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function stringsIn(values: unknown[]): string[] {
  return values.filter((item): item is string => typeof item === "string");
}

function parseStringArray(stored: string | null): string[] {
  return stringsIn(parseArray(stored));
}

/** Favorites of every project, as `worktreeKey`s. */
export function loadFavoriteWorktreeKeys(): Set<string> {
  return new Set(parseStringArray(localStorage.getItem(FAVORITE_WORKTREE_KEYS_STORAGE_KEY)));
}

function saveStringSet(key: string, values: ReadonlySet<string>): void {
  if (values.size === 0) {
    localStorage.removeItem(key);
    return;
  }
  localStorage.setItem(key, JSON.stringify([...values]));
}

export function saveFavoriteWorktreeKeys(keys: ReadonlySet<string>): void {
  saveStringSet(FAVORITE_WORKTREE_KEYS_STORAGE_KEY, keys);
}

/** Prefixes of the projects collapsed in the sidebar. */
export function loadCollapsedProjects(): Set<string> {
  return new Set(parseStringArray(localStorage.getItem(COLLAPSED_PROJECTS_STORAGE_KEY)));
}

export function saveCollapsedProjects(prefixes: ReadonlySet<string>): void {
  saveStringSet(COLLAPSED_PROJECTS_STORAGE_KEY, prefixes);
}

/** The sidebar items moved by hand, saved under `key`. */
export function loadManualOrder(key: string): ManualOrder {
  return new Map(
    parseArray(localStorage.getItem(key)).flatMap((entry): [string, string[]][] =>
      Array.isArray(entry) && typeof entry[0] === "string" && Array.isArray(entry[1])
        ? [[entry[0], stringsIn(entry[1])]]
        : [],
    ),
  );
}

export function saveManualOrder(key: string, moved: ManualOrder): void {
  localStorage.setItem(key, JSON.stringify([...moved]));
}

/** A copy of `values` with `value` added, or removed when it was there. */
export function toggled(values: ReadonlySet<string>, value: string): Set<string> {
  const next = new Set(values);
  if (!next.delete(value)) next.add(value);
  return next;
}

export function applyTheme(key: ThemeKey): void {
  const theme = getTheme(key);
  const root = document.documentElement;
  for (const [name, value] of Object.entries(theme.colors)) {
    root.style.setProperty(`--color-${name}`, value);
  }
  localStorage.setItem(THEME_STORAGE_KEY, key);
}

export const IS_MAC = typeof navigator !== "undefined" && /^Mac/.test(navigator.platform);

/** A text field keeping its own editing keys: inputs, textareas and
 *  contenteditable, except the terminal's hidden input. */
export function isTextEntryTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    !target.classList.contains("xterm-helper-textarea") &&
    (target.isContentEditable || target.matches("input, textarea"))
  );
}

/** Ctrl+Enter, or Cmd+Enter: saves or sends what is being written. */
export function isSubmitShortcut(event: KeyboardEvent): boolean {
  return event.key === "Enter" && (event.metaKey || event.ctrlKey);
}

export function clampWidth(width: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, width));
}

export function clampSidebarWidth(width: number): number {
  return clampWidth(width, MIN_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH);
}

/** A width saved under `key`, or null when missing or invalid. */
export function loadSavedWidth(key: string): number | null {
  const stored = localStorage.getItem(key);
  const n = stored ? parseInt(stored, 10) : NaN;
  return !Number.isNaN(n) && n > 0 ? n : null;
}

export function saveWidth(key: string, width: number): void {
  localStorage.setItem(key, String(Math.round(width)));
}

/** The saved width, or a legacy one widened (moved to the new key once). */
export function loadSavedSidebarWidth(): number {
  const saved = loadSavedWidth(SIDEBAR_WIDTH_STORAGE_KEY);
  if (saved !== null) return clampSidebarWidth(saved);
  const legacy = loadSavedWidth(LEGACY_SIDEBAR_WIDTH_STORAGE_KEY);
  if (legacy === null) return DEFAULT_SIDEBAR_WIDTH;
  const migrated = clampSidebarWidth(legacy + LEGACY_SIDEBAR_WIDTH_OFFSET);
  saveSidebarWidth(migrated);
  localStorage.removeItem(LEGACY_SIDEBAR_WIDTH_STORAGE_KEY);
  return migrated;
}

export function saveSidebarWidth(width: number): void {
  saveWidth(SIDEBAR_WIDTH_STORAGE_KEY, width);
}

export function worktreeCreationPhaseLabel(phase: WorktreeCreationPhase | null): string {
  switch (phase) {
    case "naming_branch":
      return "Naming branch";
    case "creating_worktree":
      return "Creating worktree";
    case "preparing_runtime":
      return "Preparing runtime";
    case "running_post_create_hook":
      return "Running post-create hook";
    case "starting_session":
      return "Starting session";
    case "reconciling":
      return "Reconciling";
    default:
      return "Creating";
  }
}

/** Toast for a project add that wrote the default `.webmux.yaml`. */
export const DEFAULT_CONFIG_CREATED_TOAST: ToastInput = {
  tone: "success",
  message: DEFAULT_CONFIG_CREATED_NOTICE[0],
  detail: DEFAULT_CONFIG_CREATED_NOTICE[1],
};

export function resolveSelectedId(
  selectedId: string | null,
  selectedWorktree: Pick<WorktreeInfo, "id"> | undefined,
  selectableWorktrees: Array<Pick<WorktreeInfo, "id" | "mux">>,
  hasLoadedWorktrees: boolean,
): string | null {
  if (selectedId && selectedWorktree) return selectedId;
  if (!hasLoadedWorktrees) return selectedId;
  if (selectableWorktrees.length === 0) return null;

  const open = selectableWorktrees.find((worktree) => worktree.mux === "✓");
  return (open ?? selectableWorktrees[0]).id;
}
