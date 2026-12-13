import type { LinkedRepoInfo, PrEntry, WorktreeInfo } from "../../../lib/types";
import type { IconName } from "../../Icon.svelte";

export type Tone = "accent" | "success" | "danger" | "warning" | "muted" | "merged";

export type SurfaceGroup = "agent" | "work" | "preview" | "files";

export interface Surface {
  id: string;
  group: SurfaceGroup;
  label: string;
  /** Mobile label. */
  short: string;
  /** Muted suffix after the label on desktop (a service port). */
  meta?: string;
  icon: IconName;
  iconTone?: Tone;
  /** Tiny status mark next to the label (CI state, live service). */
  mark?: { tone: Tone; pulse?: boolean; title: string } | null;
  badge?: { text: string; tone: Tone; title: string } | null;
  title: string;
}

export const TONE_TEXT: Record<Tone, string> = {
  accent: "text-accent",
  success: "text-success",
  danger: "text-danger",
  warning: "text-warning",
  muted: "text-muted",
  merged: "text-merged",
};

export const TONE_BG: Record<Tone, string> = {
  accent: "bg-accent",
  success: "bg-success",
  danger: "bg-danger",
  warning: "bg-warning",
  muted: "bg-muted",
  merged: "bg-merged",
};

export const TONE_TINT: Record<Tone, string> = {
  accent: "bg-accent/15 text-accent",
  success: "bg-success/15 text-success",
  danger: "bg-danger/15 text-danger",
  warning: "bg-warning/15 text-warning",
  muted: "bg-muted/15 text-muted",
  merged: "bg-merged/15 text-merged",
};

function prIcon(pr: PrEntry): IconName {
  if (pr.state === "merged") return "pr-merged";
  if (pr.isDraft) return "pr-draft";
  return "pr";
}

function prTone(pr: PrEntry): Tone {
  if (pr.state === "merged") return "merged";
  if (pr.state === "closed") return "danger";
  if (pr.isDraft) return "muted";
  return "success";
}

function ciMark(pr: PrEntry): Surface["mark"] {
  if (pr.state !== "open") return null;
  if (pr.ciStatus === "failed") return { tone: "danger", title: "CI failed" };
  if (pr.ciStatus === "pending") return { tone: "warning", pulse: true, title: "CI running" };
  if (pr.ciStatus === "success") return { tone: "success", title: "CI passed" };
  return null;
}

function reviewNote(pr: PrEntry): string {
  if (pr.reviewDecision === "approved") return " · approved";
  if (pr.reviewDecision === "changes_requested") return " · changes requested";
  return "";
}

/** Every place this worktree can show in the main area, in tab order. */
export function surfacesOf(wt: WorktreeInfo, linkedRepos: LinkedRepoInfo[]): Surface[] {
  const out: Surface[] = [];
  if (wt.agentMode !== null) {
    out.push({
      id: "chat",
      group: "agent",
      label: "Chat",
      short: "Chat",
      icon: "chat",
      title: "Drive the agent from the web chat",
    });
  }
  out.push({
    id: "terminal",
    group: "agent",
    label: "Terminal",
    short: "Term",
    icon: "terminal",
    title: "Agent terminal",
  });

  if (wt.dirty || wt.unpushed) {
    out.push({
      id: "changes",
      group: "work",
      label: "Changes",
      short: "Changes",
      icon: "code",
      badge: wt.dirty
        ? { text: "±", tone: "warning", title: "Uncommitted changes" }
        : { text: "↑", tone: "accent", title: "Unpushed commits" },
      title: wt.dirty ? "Uncommitted changes" : "Unpushed commits",
    });
  }

  const linked = new Set(linkedRepos.map((r) => r.alias));
  const prs = [...wt.prs].sort((a, b) => Number(linked.has(a.repo)) - Number(linked.has(b.repo)));
  for (const pr of prs) {
    const ref = pr.repo ? `${pr.repo}#${pr.number}` : `#${pr.number}`;
    const changes = pr.reviewDecision === "changes_requested";
    out.push({
      id: `pr:${ref}`,
      group: "work",
      label: ref,
      short: ref,
      icon: prIcon(pr),
      iconTone: prTone(pr),
      mark: ciMark(pr),
      badge:
        pr.comments.length > 0
          ? {
              text: String(pr.comments.length),
              tone: changes ? "danger" : "accent",
              title: `${pr.comments.length} comments`,
            }
          : null,
      title: `PR ${ref} · ${pr.isDraft ? "draft" : pr.state}${reviewNote(pr)}`,
    });
  }

  for (const svc of wt.services) {
    if (!svc.running || !svc.port) continue;
    out.push({
      id: `svc:${svc.name}`,
      group: "preview",
      label: svc.name,
      meta: `:${svc.port}`,
      short: svc.name,
      icon: "server",
      mark: { tone: "success", pulse: true, title: "Running" },
      title: `Preview ${svc.name} on port ${svc.port}`,
    });
  }

  out.push({
    id: "artifacts",
    group: "files",
    label: "Artifacts",
    short: "Files",
    icon: "files",
    title: "Plans and reports the agent wrote",
  });
  return out;
}
