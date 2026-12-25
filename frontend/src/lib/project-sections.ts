import { applyManualOrder } from "./reorder";
import type { ManualOrder, ProjectHeader, ProjectSection, ProjectWorktreeList, WorktreeListRow } from "./types";
import { buildProjectListRows, overflowStatusOf, worktreeRowsOf } from "./worktree-list";
import { worktreeKey } from "./worktree-ref";
import { attentionOf } from "./worktree-status";

export function projectInitials(name: string): string {
  const parts = name.split(/[-_\s/.]+/).filter(Boolean);
  const initials = parts.length > 1 ? parts[0][0] + parts[1][0] : (parts[0] ?? name).slice(0, 2);
  return initials.toUpperCase();
}

/** Initials unique among `names` (registered order): the first project keeps
 *  its plain initials and later ones sharing them get a number ("WA", "WA2").
 *  A suffixed value never equals another project's plain initials, so adding a
 *  project with different initials leaves the others unchanged; removing one
 *  can renumber the later projects that shared its initials. */
export function uniqueProjectInitials(names: readonly string[]): string[] {
  const bases = names.map(projectInitials);
  const taken = new Set(bases);
  const seen = new Set<string>();
  return bases.map((base) => {
    if (!seen.has(base)) {
      seen.add(base);
      return base;
    }
    let n = 2;
    while (taken.has(`${base}${n}`)) n++;
    taken.add(`${base}${n}`);
    return `${base}${n}`;
  });
}

/** Theme-token tints for project avatars, picked by registered order: every
 *  hue filled, then every hue outlined. */
/** Theme-following hues only: `merged` is fixed across themes and would match
 *  a purple accent (Dracula). */
const PROJECT_TINTS = [
  "bg-accent/20 text-accent",
  "bg-success/20 text-success",
  "bg-warning/20 text-warning",
  "bg-primary/15 text-primary",
  "inset-ring inset-ring-accent/60 text-accent",
  "inset-ring inset-ring-success/60 text-success",
  "inset-ring inset-ring-warning/60 text-warning",
  "inset-ring inset-ring-primary/50 text-primary",
];

export function projectTint(index: number): string {
  return PROJECT_TINTS[index % PROJECT_TINTS.length];
}

/** One header per project, in the given (registered) order: how many of
 *  its active worktrees need you (waiting, error, unread), whether an agent
 *  runs or a worktree is being created, and its load error. */
export function buildProjectHeaders(projects: ProjectWorktreeList[], notified: ReadonlySet<string>): ProjectHeader[] {
  const initials = uniqueProjectInitials(projects.map((project) => project.name));
  return projects.map((project, index) => {
    const active = project.worktrees.filter((worktree) => !worktree.archived);
    return {
      prefix: project.prefix,
      name: project.name,
      initials: initials[index],
      tint: projectTint(index),
      needsYou: active.filter((worktree) => overflowStatusOf(worktree, notified) !== null).length,
      running:
        project.pendingCreations.length > 0 ||
        active.some((worktree) => {
          const attention = attentionOf(worktree, notified);
          return attention === "working" || attention === "creating";
        }),
      error: project.error,
    };
  });
}

export function projectHeaderTitle(item: ProjectHeader): string {
  return [
    item.name,
    item.needsYou > 0 ? `${item.needsYou} need${item.needsYou === 1 ? "s" : ""} you` : null,
    item.running ? "agents running" : null,
    item.error !== null ? "failed to load" : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");
}

export interface ProjectSectionsOptions {
  query: string;
  /** `worktreeKey`s. */
  favorites: ReadonlySet<string>;
  notified: ReadonlySet<string>;
  /** Project prefixes. */
  collapsed: ReadonlySet<string>;
  unmanagedShown: ReadonlySet<string>;
  archivedShown: ReadonlySet<string>;
  /** By project prefix. */
  movedProjects: ManualOrder;
  /** By `worktreeKey`. */
  movedWorktrees: ManualOrder;
}

/** The sidebar: every project in the given (registered) order, but for those
 *  moved by hand, with its rows. Moving one keeps every project's tint and initials.
 *  A search opens every project and leaves out those without a match, unless
 *  their load failed. */
export function buildProjectSections(
  projects: ProjectWorktreeList[],
  options: ProjectSectionsOptions,
): ProjectSection[] {
  const searching = options.query.trim() !== "";
  const headers = buildProjectHeaders(projects, options.notified);
  const sections = projects.map((project, index) => ({
    ...headers[index],
    rows: buildProjectListRows(project.worktrees, project.pendingCreations, options),
    open: searching || !options.collapsed.has(project.prefix),
    showUnmanaged: options.unmanagedShown.has(project.prefix),
    showArchived: options.archivedShown.has(project.prefix),
  }));
  return applyManualOrder(sections, (section) => section.prefix, options.movedProjects).filter(
    ({ rows, error }) =>
      !searching || error !== null || rows.active.length + rows.unmanaged.length + rows.archived.length > 0,
  );
}

/** A section's worktree rows outside its folded groups, top to bottom, were the project open. */
export function unfoldedRows(section: ProjectSection): WorktreeListRow[] {
  return [
    ...worktreeRowsOf(section.rows.active),
    ...(section.showUnmanaged ? section.rows.unmanaged : []),
    ...(section.showArchived ? section.rows.archived : []),
  ];
}

/** Worktree rows on screen across projects, top to bottom. */
export function shownRows(sections: ProjectSection[]): WorktreeListRow[] {
  return sections.flatMap((section) => (section.open ? unfoldedRows(section) : []));
}

/** The keys Cmd+Shift+Up/Down moves through: the rows on screen, plus the selected
 *  one when its project is collapsed, so stepping starts from its place. */
export function navigationKeys(sections: ProjectSection[], selectedKey: string | null): string[] {
  return sections.flatMap((section) => {
    const keys = unfoldedRows(section).map((row) => worktreeKey(row.worktree));
    return section.open ? keys : keys.filter((key) => key === selectedKey);
  });
}
