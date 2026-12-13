import type { Variant } from "./types";
import Baseline from "./variants/Baseline.svelte";
import SurfaceTabs from "./variants/tabs/SurfaceTabs.svelte";
import C1 from "./variants/c1/C1.svelte";
import C2 from "./variants/c2/C2.svelte";
import C3 from "./variants/c3/C3.svelte";
import C4 from "./variants/c4/C4.svelte";
import C5 from "./variants/c5/C5.svelte";

export const VARIANTS: Variant[] = [
  {
    id: "0",
    name: "Current top bar",
    concept: "The real TopBar.svelte, for reference.",
    mobile:
      "The worktree name collapses to nothing, actions become C / A / R, settings overflows at 360px, PRs hide behind ⋮.",
    pros: "Everything visible on desktop.",
    cons: "Phones lose the title; PRs/services stack into a column on desktop; destructive actions always one click away; global icons mixed with worktree ones.",
    component: Baseline,
  },
  {
    id: "c",
    name: "Surface tabs",
    concept:
      "The header becomes the worktree's navigation: a quiet identity line (status orb, title, branch, agent state, bell, ⋯) over a tab row with one tab per place the worktree has — Chat, Terminal (replacing the mode toggle), Changes, each PR with CI mark and comment count, each running service, Artifacts — with a sliding active indicator.",
    mobile:
      "Identity line is menu, title (never collapses), bell and ⋯ with 40px targets; the tabs become a swipeable, snap-scrolling row of icon + short label with fading edges, and the active tab scrolls into view.",
    pros: "Every PR, service and the diff becomes a place you can go instead of a badge to decipher, Chat/Terminal stops being a separate toggle, and Close/Archive/Remove are tucked away in ⋯.",
    cons: "Needs the main area to actually render PR, diff and preview views behind those tabs (real follow-up work), and on phones the PR and service tabs are off-screen until you swipe.",
    component: SurfaceTabs,
  },
  {
    id: "c1",
    name: "C1 · Action row",
    concept:
      "C's identity line with a compact two-icon Chat/Terminal switch on the right, over a row of plain buttons that act directly: Changes opens the diff, each PR is a split button (number opens GitHub, CI dot opens checks, comment count opens comments), running services open their preview, Artifacts opens a small list.",
    mobile:
      "Identity line is menu, title, two-icon switch (36px targets), bell and ⋯; the button row scrolls sideways with faded edges while Artifacts stays pinned at the right end.",
    pros: "Keeps C's calm look but every item is one click to its real destination, and the mode switch shrinks to two icons out of the way.",
    cons: "Still two rows tall, and on phones a PR's CI/comment segments or later PRs are off-screen until you scroll.",
    component: C1,
  },
  {
    id: "c2",
    name: "C2 · One line",
    concept:
      "C on a single row: identity block on the left, then C-styled plain buttons that act directly (a PR button opens the PR and carries its CI dot and comment count; Changes; running services; icon-only Artifacts), overflow behind +N, and a 44px iOS-style Chat/Terminal icon switch on the right before bell and ⋯.",
    mobile:
      "Row 1 is menu, title, icon switch, bell and ⋯ (fits 360px); row 2 is a sideways-scrolling strip of the same buttons, shown only when there is a PR, a change or a service; Artifacts moves into ⋯.",
    pros: "Shortest version of C (one 56px row on desktop), every button does exactly what it says, PRs open in one click, and Chat/Terminal shrinks to a small switch.",
    cons: "On narrow desktops or long titles PRs spill into +N, and CI checks / PR comments move into ⋯ (two clicks).",
    component: C2,
  },
  {
    id: "c3",
    name: "C3 · Status chips",
    concept:
      "C's identity line with a tiny one-button Chat/Terminal flip on the right, over a row of soft tinted chip-buttons whose colour is the status — each PR chip reads #204 · CI failed / #198 · Approved / api#77 · Changes requested and opens the PR directly, with small CI and comment buttons beside it only when relevant, then Changes, live services and Artifacts.",
    mobile:
      "Menu, orb, title, mode flip, bell and ⋯ on one line; the chips become a swipeable row with fading edges and shortened words (#204 · CI ✕), fitting 360px.",
    pros: "PR state is readable without decoding icons, every chip is one click to its real destination, and the mode switch takes a single small icon.",
    cons: "Several PRs make the row colourful and busy, and on phones the later chips sit off-screen until you swipe.",
    component: C3,
  },
  {
    id: "c4",
    name: "C4 · Inline links",
    concept:
      "C without the tabs: one ~56px header where the subline under the title is a row of light inline link-buttons (branch, agent state, each PR opening directly with its own CI dot and comment count, Changes, services, Artifacts), and Chat/Terminal is a tiny two-icon switch on the right next to bell and ⋯.",
    mobile:
      "Row 1 is menu, status dot and title (never collapses), icon switch, bell and ⋯; the links move to a thin full-width strip below it, PRs first, scrolling sideways with a faded edge.",
    pros: "The most compact and calm option: no borders or chips, every item is a one-click action, and the mode switch takes about 50px.",
    cons: "Small text targets are easy to miss on desktop and tight on touch, and with many PRs and services the line scrolls sideways so later items can go unseen.",
    component: C4,
  },
  {
    id: "c5",
    name: "C5 · C1 on one line",
    concept:
      'C1 collapsed into a single row on desktop: title (+ branch when labelled, no agent text — the status dot says it; Linear moves into ⋯) on the left, truncating first, then Changes, one split button per PR (number opens GitHub, CI dot → checks, count → comments), a Services ▾ dropdown grouping every service with its port and running state, an icon-only Artifacts ▾, then a mini "VS Code" button, the two-icon Chat/Terminal switch, bell and ⋯.',
    mobile:
      "Row 1 is menu, title, mode icons, bell, ⋯ (Open in VS Code moves into ⋯ since it can't work on a phone); row 2 is C1's scrolling strip with Services ▾ and Files pinned at the right end.",
    pros: "One ~52px row on desktop, PRs one click away, services no longer eat the row, and the editor is a visible one-click button.",
    cons: "With a long title and three PRs the title gets short on ~1000px screens.",
    component: C5,
  },
];
