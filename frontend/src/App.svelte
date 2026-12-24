<script lang="ts">
  import { onMount, untrack, type Component } from "svelte";
  import IconBtn from "./lib/IconBtn.svelte";
  import WorktreeList from "./lib/WorktreeList.svelte";
  import TopBar from "./lib/TopBar.svelte";
  import Terminal from "./lib/Terminal.svelte";
  import ConfirmDialog from "./lib/ConfirmDialog.svelte";
  import CreateWorktreeDialog from "./lib/CreateWorktreeDialog.svelte";
  import SettingsDialog from "./lib/SettingsDialog.svelte";
  import CiPanel from "./lib/CiPanel.svelte";
  import CommentReviewDialog from "./lib/CommentReviewDialog.svelte";
  import PaneBar from "./lib/PaneBar.svelte";
  import ToastStack from "./lib/ToastStack.svelte";
  import IssueDetailDialog from "./lib/IssueDetailDialog.svelte";
  import JiraPanel from "./lib/JiraPanel.svelte";
  import LinearPanel from "./lib/LinearPanel.svelte";
  import AgentChatWorkspace from "./lib/AgentChatWorkspace.svelte";
  import ResizeHandle from "./lib/ResizeHandle.svelte";
  import WorktreeLabelDialog from "./lib/WorktreeLabelDialog.svelte";
  import WorktreeProfileDialog from "./lib/WorktreeProfileDialog.svelte";
  import ProjectActionsMenu from "./lib/ProjectActionsMenu.svelte";
  import SidebarFooter from "./lib/SidebarFooter.svelte";
  import Btn from "./lib/Btn.svelte";
  import AddProjectForm from "./lib/AddProjectForm.svelte";
  import BaseDialog from "./lib/BaseDialog.svelte";
  import ViewerDialog from "./lib/ViewerDialog.svelte";
  import { lazyDefault } from "./lib/lazy";
  import type {
    AddProjectResponse,
    AgentId,
    AvailableBranch,
    AppConfig,
    AppNotification,
    CreateWorktreeRequest,
    ArtifactViewerProps,
    DiffViewerProps,
    SidePanel,
    WorktreeArtifact,
    PrEntry,
    JiraIssuesResponse,
    LinearIssuesResponse,
    ProjectSummary,
    ToastInput,
    TrackerIssue,
    WorktreeInfo,
    WorktreeRef,
  } from "./lib/types";
  import {
    SSH_STORAGE_KEY,
    makeIdeUrl,
    errorMessage,
    worktreeCreationPhaseLabel,
    loadSavedTheme,
    resolveSelectedId,
    randomUuid,
    applyTheme,
    loadSavedSidebarWidth,
    saveSidebarWidth,
    MIN_SIDEBAR_WIDTH,
    MAX_SIDEBAR_WIDTH,
    ARTIFACT_PANEL_WIDTH_STORAGE_KEY,
    DEFAULT_ARTIFACT_PANEL_WIDTH,
    DIFF_PANEL_WIDTH_STORAGE_KEY,
    DEFAULT_DIFF_PANEL_WIDTH,
    CI_PANEL_WIDTH_STORAGE_KEY,
    DEFAULT_CI_PANEL_WIDTH,
    MIN_SIDE_PANEL_WIDTH,
    MIN_MAIN_CONTENT_WIDTH,
    clampWidth,
    loadSavedWidth,
    saveWidth,
    loadFavoriteWorktreeKeys,
    saveFavoriteWorktreeKeys,
    loadCollapsedProjects,
    saveCollapsedProjects,
    loadManualOrder,
    saveManualOrder,
    MOVED_PROJECTS_STORAGE_KEY,
    MOVED_WORKTREES_STORAGE_KEY,
    toggled,
    projectRepos,
    DEFAULT_CONFIG_CREATED_TOAST,
  } from "./lib/utils";
  import { belongsInUnmanagedGroup, matchesWorktreeSearch } from "./lib/worktree-list";
  import { recordMove } from "./lib/reorder";
  import { buildProjectSections, navigationKeys, unfoldedRows } from "./lib/project-sections";
  import { supportsWorktreeChat, supportsWorktreeTabs } from "./lib/agent-capabilities";
  import { paneTabs, resolveWorktreeMainView } from "./lib/agent-chat-layout";
  import { getTheme } from "./lib/themes";
  import type { ThemeKey } from "./lib/themes";
  import { setToastController } from "./lib/toast-context";
  import { setArtifactLinkHandler } from "./lib/artifact-link-context";
  import { fetchJiraIssues, fetchWorktreeArtifacts, projectApi, subscribeNotifications } from "./lib/api";
  import { issueSource } from "./lib/issues";
  import { saveProjectDefaultAgent } from "./lib/project-default-agent";
  import TabBar from "./lib/TabBar.svelte";
  import { notificationWorktree, parseWorktreeKey, refOf, sameWorktree, worktreeKey } from "./lib/worktree-ref";
  import {
    ACTIVE_CREATE_POLL_INTERVAL_MS,
    DEFAULT_POLL_INTERVAL_MS,
    WorktreesStore,
  } from "./lib/worktrees-store.svelte";
  import { neighborKey, stepKey, type WorktreeSelection } from "./lib/worktree-selection.svelte";
  import {
    readLocationHash,
    resolveHashTarget,
    takeArtifactLinkFromLocation,
    type ArtifactLink,
  } from "./lib/project-location";
  import { WorktreeActions } from "./lib/worktree-actions.svelte";
  import { NotificationCenter } from "./lib/notifications.svelte";
  import { ProjectCache } from "./lib/project-cache.svelte";
  import { ProjectPull, ProjectRemoval } from "./lib/project-actions.svelte";

  let {
    selection,
    initialToast = null,
    onNoProjects,
  }: { selection: WorktreeSelection; initialToast?: ToastInput | null; onNoProjects: () => void } = $props();

  const DEFAULT_CONFIG: AppConfig = {
    name: "",
    profiles: [],
    agents: [],
    defaultProfileName: "",
    defaultAgentId: "claude",
    localDefaultAgentId: null,
    autoName: false,
    startupEnvs: {},
    linkedRepos: [],
    linearAutoCreateWorktrees: false,
    autoRemoveOnMerge: false,
    projectDir: "",
    mainBranch: "",
    ide: "cursor",
  };
  const LINEAR_THROTTLE_MS = 300_000;
  /** As long as the server keeps the tickets. */
  const JIRA_MAX_AGE_MS = 60_000;
  const CONFIG_MAX_AGE_MS = 60_000;
  const MIN_ISSUE_SECTION_HEIGHT = 120;
  const WORKTREE_LIST_HEIGHT_RESERVE = 96;

  const configs = new ProjectCache<AppConfig>((p) => projectApi(p).fetchConfig(), {
    maxAgeMs: CONFIG_MAX_AGE_MS,
    // A create dialog waiting on this config would otherwise never open.
    onError: (p, err) => {
      if (!showCreateDialog || p !== createProject || configs.get(p)) return;
      closeCreateDialog();
      showToast({ tone: "error", message: `Failed to load the ${store.nameOf(p) ?? p} config: ${errorMessage(err)}` });
    },
  });
  const linear = new ProjectCache<LinearIssuesResponse>((p) => projectApi(p).fetchLinearIssues(), {
    maxAgeMs: LINEAR_THROTTLE_MS,
    onError: (_project, err) => console.warn("[linear]", err),
  });
  const jira = new ProjectCache<JiraIssuesResponse>(fetchJiraIssues, {
    maxAgeMs: JIRA_MAX_AGE_MS,
    onError: (_project, err) => console.warn("[jira]", err),
  });
  // Polls also pick up config edits and retry a failed config load.
  const store = new WorktreesStore(
    () => {
      linear.ensure(activeProject);
      jira.ensure(activeProject);
      configs.ensure(activeProject);
    },
    () => activeProject,
  );
  const notifications = new NotificationCenter();
  const showToast = notifications.show.bind(notifications);
  const actions = new WorktreeActions({
    store,
    toast: showToast,
    leave: selectNeighborOf,
    onBranchesChanged: invalidateBranchCaches,
  });
  const pull = new ProjectPull(showToast);
  const removal = new ProjectRemoval(handleProjectRemoved);

  /** The selected worktree's project, or the one switched to when it has no
   *  worktree: the main panel, its dialogs, the config they read, the Linear
   *  and Jira panels, Cmd+K and the poll focus target it. */
  let activeProject = $derived(selection.project);
  let config = $derived(configs.get(activeProject) ?? DEFAULT_CONFIG);
  let linearData = $derived(linear.get(activeProject));
  let linearIssues = $derived(linearData?.issues ?? []);
  let linearAvailability = $derived(linearData?.availability ?? "disabled");
  let jiraResponse = $derived(jira.get(activeProject));
  let hasLoadedWorktrees = $derived(store.hasLoaded(activeProject));
  let favoriteKeys = $state(loadFavoriteWorktreeKeys());
  let collapsedProjects = $state.raw<ReadonlySet<string>>(loadCollapsedProjects());
  let movedProjects = $state.raw(loadManualOrder(MOVED_PROJECTS_STORAGE_KEY));
  let movedWorktrees = $state.raw(loadManualOrder(MOVED_WORKTREES_STORAGE_KEY));
  /** A long press opens a row's menu on touch screens, where it would also start a drag. */
  const canReorder = window.matchMedia("(pointer: fine)").matches;

  function worktreeSupportsChat(worktree: WorktreeInfo | undefined): boolean {
    return supportsWorktreeChat(config.agents, worktree);
  }

  function worktreeSupportsTabs(worktree: WorktreeInfo | undefined): boolean {
    return supportsWorktreeTabs(config.agents, worktree);
  }

  let removeRef = $state<WorktreeRef | null>(null);
  let labelRef = $state<WorktreeRef | null>(null);
  let labelLoading = $state(false);
  let labelError = $state("");
  let profileRef = $state<WorktreeRef | null>(null);
  let profileConfig = $derived((profileRef && configs.get(profileRef.project)) ?? DEFAULT_CONFIG);
  let profileLoading = $state(false);
  let profileError = $state("");
  let showCreateDialog = $state(false);
  /** Project the create dialog targets: the one it was opened for, or the
   *  parent's for a sub-worktree. */
  let createProject = $state("");
  let createConfig = $derived(configs.get(createProject) ?? DEFAULT_CONFIG);
  /** The dialog reads the profiles and startup envs once at mount, so it
   *  opens only once its project's config has loaded. */
  let createDialogOpen = $derived(showCreateDialog && configs.get(createProject) !== undefined);
  let showSettingsDialog = $state(false);
  let commentReviewPr = $state<PrEntry | null>(null);
  let DiffViewerComponent = $state<Component<DiffViewerProps> | null>(null);
  let ArtifactViewerComponent = $state<Component<ArtifactViewerProps> | null>(null);
  /** It closes when another worktree is selected. */
  let sidePanel = $state.raw<SidePanel | null>(null);
  let shownPanel = $derived(sidePanel && sameWorktree(sidePanel.worktree, selection.selected) ? sidePanel : null);
  const PANEL_WIDTH_STORAGE_KEYS = {
    diff: DIFF_PANEL_WIDTH_STORAGE_KEY,
    artifact: ARTIFACT_PANEL_WIDTH_STORAGE_KEY,
    ci: CI_PANEL_WIDTH_STORAGE_KEY,
  };
  const PANEL_LABELS = { diff: "Changes", artifact: "Artifact", ci: "CI checks" };
  let panelWidths = $state({
    diff: loadSavedWidth(DIFF_PANEL_WIDTH_STORAGE_KEY) ?? DEFAULT_DIFF_PANEL_WIDTH,
    artifact: loadSavedWidth(ARTIFACT_PANEL_WIDTH_STORAGE_KEY) ?? DEFAULT_ARTIFACT_PANEL_WIDTH,
    ci: loadSavedWidth(CI_PANEL_WIDTH_STORAGE_KEY) ?? DEFAULT_CI_PANEL_WIDTH,
  });
  let contentRowWidth = $state(0);
  let maxSidePanelWidth = $derived(Math.max(MIN_SIDE_PANEL_WIDTH, contentRowWidth - MIN_MAIN_CONTENT_WIDTH));
  /** Artifact to open once its worktree is selected: from the link the page
   *  was opened with, or one clicked in a terminal. */
  let pendingArtifactLink = $state<ArtifactLink | null>(takeArtifactLinkFromLocation());
  let showAddProjectDialog = $state(false);
  let pendingCreateCount = $state(0);
  let nextAvailableBranchFetchId = 0;
  let nextBaseBranchFetchId = 0;
  let sshHost = $state(localStorage.getItem(SSH_STORAGE_KEY) ?? "");
  let currentTheme = $state<ThemeKey>(loadSavedTheme());
  let terminalTheme = $derived(getTheme(currentTheme).terminal);
  /** Auto-select target of a create in flight: the id this client chose for its primary worktree. */
  let pendingCreate = $state<WorktreeRef | null>(null);
  let availableBranches = $state<AvailableBranch[]>([]);
  let availableBranchesLoading = $state(false);
  let availableBranchesError = $state<string | null>(null);
  let baseBranches = $state<AvailableBranch[]>([]);
  let baseBranchesLoading = $state(false);
  let baseBranchesError = $state<string | null>(null);
  let lockedBaseBranch = $state<string | null>(null);
  let includeRemoteBranches = $state(false);
  let searchQuery = $state("");
  let worktreeSearchInput = $state<HTMLInputElement | null>(null);
  /** Prefixes of the projects whose archived / unmanaged group is unfolded. */
  let archivedShown = $state.raw<ReadonlySet<string>>(new Set());
  let unmanagedShown = $state.raw<ReadonlySet<string>>(new Set());
  // Branch lists are per project: keyed `<project>:<local|remote>` / `<project>`.
  let availableBranchCache: Record<string, AvailableBranch[]> = {};
  let availableBranchRequests: Record<string, Promise<AvailableBranch[]>> = {};
  let baseBranchCache: Record<string, AvailableBranch[]> = {};
  let baseBranchRequests: Record<string, Promise<AvailableBranch[]>> = {};

  let assignIssue = $state<TrackerIssue | null>(null);
  /** The project is kept from when the details opened, so they create there even if the selection moves. */
  let detailIssue = $state<{ issue: TrackerIssue; project: string } | null>(null);

  function getAvailableBranchCacheKey(targetProject: string, includeRemote: boolean): string {
    return `${targetProject}:${includeRemote ? "remote" : "local"}`;
  }

  function fetchAvailableBranchesCached(targetProject: string, includeRemote: boolean): Promise<AvailableBranch[]> {
    const key = getAvailableBranchCacheKey(targetProject, includeRemote);
    const cached = availableBranchCache[key];
    if (cached) return Promise.resolve(cached);

    const inFlight = availableBranchRequests[key];
    if (inFlight) return inFlight;

    const request = projectApi(targetProject)
      .fetchAvailableBranches({ query: { includeRemote } })
      .then((data) => {
        availableBranchCache[key] = data.branches;
        return data.branches;
      })
      .finally(() => {
        delete availableBranchRequests[key];
      });

    availableBranchRequests[key] = request;
    return request;
  }

  function fetchBaseBranchesCached(targetProject: string): Promise<AvailableBranch[]> {
    const cached = baseBranchCache[targetProject];
    if (cached) return Promise.resolve(cached);
    const inFlight = baseBranchRequests[targetProject];
    if (inFlight) return inFlight;

    const request = projectApi(targetProject)
      .fetchBaseBranches()
      .then((data) => {
        baseBranchCache[targetProject] = data.branches;
        return data.branches;
      })
      .finally(() => {
        delete baseBranchRequests[targetProject];
      });

    baseBranchRequests[targetProject] = request;
    return request;
  }

  function invalidateBranchCaches(): void {
    availableBranchCache = {};
    availableBranchRequests = {};
    baseBranchCache = {};
    baseBranchRequests = {};
    availableBranches = [];
    availableBranchesError = null;
    availableBranchesLoading = false;
    baseBranches = [];
    baseBranchesError = null;
    baseBranchesLoading = false;
  }

  function handleNotification(n: AppNotification): void {
    // Only suppress the unread dot when the user is actually looking at this
    // worktree (selected and tab visible); otherwise a finished run should still surface.
    const viewing = sameWorktree(notificationWorktree(n), selection.selected) && !document.hidden;
    notifications.receive(n, viewing, () => selectNotification(n));
  }

  const loadDiffViewer = lazyDefault(() => import("./lib/DiffViewer.svelte"));
  const loadArtifactViewer = lazyDefault(() => import("./lib/ArtifactViewer.svelte"));

  async function toggleDiff(): Promise<void> {
    if (shownPanel?.view === "diff") {
      sidePanel = null;
      return;
    }
    try {
      DiffViewerComponent = await loadDiffViewer();
      if (selection.selected) sidePanel = { view: "diff", worktree: refOf(selection.selected) };
    } catch (err: unknown) {
      showToast({
        tone: "error",
        message: "Failed to load changes view.",
        detail: errorMessage(err),
      });
    }
  }

  function isSamePr(a: PrEntry, b: PrEntry): boolean {
    return a.url === b.url;
  }

  function toggleCi(pr: PrEntry): void {
    if (shownPanel?.view === "ci" && isSamePr(shownPanel.pr, pr)) sidePanel = null;
    else if (selection.selected) sidePanel = { view: "ci", pr, worktree: refOf(selection.selected) };
  }

  async function openArtifact(artifact: WorktreeArtifact): Promise<void> {
    try {
      ArtifactViewerComponent = await loadArtifactViewer();
      if (selection.selected) sidePanel = { view: "artifact", artifact, worktree: refOf(selection.selected) };
    } catch (err: unknown) {
      showToast({
        tone: "error",
        message: "Failed to load artifact viewer.",
        detail: errorMessage(err),
      });
    }
  }

  async function openArtifactLink(link: ArtifactLink, worktree: WorktreeRef): Promise<void> {
    const artifacts = await fetchWorktreeArtifacts(worktree.project, worktree.id).catch(() => null);
    // The viewer shows the selected worktree's artifacts: drop the link if the user moved on.
    if (!selection.selected || !sameWorktree(selection.selected, worktree)) return;
    const artifact = artifacts?.find((entry) => entry.id === link.artifactId);
    if (artifact) await openArtifact(artifact);
    else showToast({ tone: "error", message: `No artifact "${link.artifactId}" on ${link.branch}.` });
  }

  function handleArtifactLink(link: ArtifactLink): void {
    const worktree = store.findByBranch(link.project, link.branch);
    if (!worktree) {
      showToast({ tone: "error", message: `No worktree on ${link.branch} in ${link.project}.` });
      return;
    }
    pendingArtifactLink = link;
    selectWorktree(refOf(worktree));
  }

  $effect(() => {
    const link = pendingArtifactLink;
    const worktree = selectedWorktree;
    if (!link || worktree?.project !== link.project || worktree.branch !== link.branch) return;
    pendingArtifactLink = null;
    void openArtifactLink(link, refOf(worktree));
  });

  function handleSelectToast(id: string): void {
    const toast = notifications.findToast(id);
    if (!toast || toast.source !== "notification") return;

    notifications.dismissToast(id);
    selectNotification(toast.notification);
  }

  setArtifactLinkHandler(handleArtifactLink);

  setToastController({
    show: showToast,
    info: (message, detail) => showToast({ tone: "info", message, ...(detail ? { detail } : {}) }),
    success: (message, detail) => showToast({ tone: "success", message, ...(detail ? { detail } : {}) }),
    error: (message, detail) => showToast({ tone: "error", message, ...(detail ? { detail } : {}) }),
  });

  // A project added from the empty state mounts App; its notice shows here.
  untrack(() => {
    if (initialToast) showToast(initialToast);
  });

  let sidebarWidth = $state(loadSavedSidebarWidth());

  $effect(() => {
    if (sidePanel && !shownPanel) sidePanel = null;
  });

  // The saved widths stay the preference; a narrower window only caps them.
  $effect(() => {
    const max = maxSidePanelWidth;
    if (contentRowWidth === 0) return;
    untrack(() => {
      panelWidths.diff = clampWidth(panelWidths.diff, MIN_SIDE_PANEL_WIDTH, max);
      panelWidths.artifact = clampWidth(panelWidths.artifact, MIN_SIDE_PANEL_WIDTH, max);
      panelWidths.ci = clampWidth(panelWidths.ci, MIN_SIDE_PANEL_WIDTH, max);
    });
  });

  // Mobile state
  let isMobile = $state(false);
  let sidebarOpen = $state(false);
  let activePane = $state(0);
  let terminalRef:
    | {
        sendSelectPane: (pane: number) => void;
      }
    | undefined = $state();

  let trimmedWorktreeSearch = $derived(searchQuery.trim());
  let activeProjectName = $derived(store.nameOf(activeProject) ?? activeProject);
  let sections = $derived(
    buildProjectSections(store.projects, {
      query: trimmedWorktreeSearch,
      favorites: favoriteKeys,
      notified: notifications.unreadWorktrees,
      collapsed: collapsedProjects,
      unmanagedShown,
      archivedShown,
      movedProjects,
      movedWorktrees,
    }),
  );
  /** The current project's worktrees that can stay or become selected. It can
   *  be collapsed: folding it away must not change what the main panel shows. */
  let visibleWorktrees = $derived.by(() => {
    const section = sections.find((entry) => entry.prefix === activeProject);
    return section ? unfoldedRows(section).map((row) => row.worktree) : [];
  });
  let navigableKeys = $derived(
    navigationKeys(sections, selection.selected && worktreeKey(selection.selected)).filter(
      (key) => !store.removing.keys.has(key),
    ),
  );
  let selectableWorktrees = $derived(visibleWorktrees.filter((w) => !store.removing.has(w)));
  let selectedWorktree = $derived(
    selection.selected && !store.removing.has(selection.selected) ? store.find(selection.selected) : undefined,
  );
  let selectedVisibleWorktree = $derived(
    selectedWorktree && visibleWorktrees.some((w) => w.id === selectedWorktree.id) ? selectedWorktree : undefined,
  );
  let removeWorktree = $derived(removeRef ? store.find(removeRef) : undefined);
  let labelWorktree = $derived(labelRef ? store.find(labelRef) : undefined);
  let profileWorktree = $derived(profileRef ? store.find(profileRef) : undefined);
  let mainView = $derived(resolveWorktreeMainView(selectedWorktree));
  // Tabs are only meaningful for the built-in terminal agents that have a forkable session.
  let showTabBar = $derived(mainView === "terminal" && worktreeSupportsTabs(selectedWorktree));
  let isSelectedOpening = $derived(selection.selected ? store.opening.has(selection.selected) : false);
  let isSelectedArchiving = $derived(selection.selected ? store.archiving.has(selection.selected) : false);
  let isSelectedAgentTerminalRefreshing = $derived(
    selection.selected ? store.refreshingAgentTerminal.has(selection.selected) : false,
  );
  let selectedTerminalKey = $derived(selection.selected ? actions.terminalKey(selection.selected) : "");
  let pollIntervalMs = $derived(
    pendingCreateCount > 0 || store.hasCreating ? ACTIVE_CREATE_POLL_INTERVAL_MS : DEFAULT_POLL_INTERVAL_MS,
  );
  let showLinearPanel = $derived(linearAvailability !== "disabled");
  let linearCollapsed = $state(true);
  let jiraCollapsed = $state(true);
  let sidebarHeight = $state(0);
  let sidebarHeaderHeight = $state(0);
  let issueSectionHeight = $state(0);
  let resizedIssueSectionHeight = $state<number>();
  let maxIssueSectionHeight = $derived(Math.max(0, sidebarHeight - sidebarHeaderHeight - WORKTREE_LIST_HEIGHT_RESERVE));
  let minIssueSectionHeight = $derived(Math.min(MIN_ISSUE_SECTION_HEIGHT, maxIssueSectionHeight));
  let shownIssueSectionHeight = $derived(
    resizedIssueSectionHeight === undefined
      ? issueSectionHeight
      : clampWidth(resizedIssueSectionHeight, minIssueSectionHeight, maxIssueSectionHeight),
  );
  let canResizeIssueSection = $derived(
    maxIssueSectionHeight > minIssueSectionHeight &&
      ((!linearCollapsed && linearAvailability === "ready" && linearIssues.length > 0) ||
        (!jiraCollapsed && jiraResponse?.availability === "ready" && jiraResponse.issues.length > 0)),
  );

  $effect(() => {
    if (hasLoadedWorktrees && selection.pending) {
      selection.resolvePending(store.worktreesOf(activeProject));
      return;
    }
    const nextSelectedId = resolveSelectedId(
      selection.id,
      trimmedWorktreeSearch ? selectedWorktree : selectedVisibleWorktree,
      selectableWorktrees,
      hasLoadedWorktrees,
    );
    if (nextSelectedId !== selection.id) {
      selection.selectId(nextSelectedId);
    }
  });

  // Every path that selects a worktree (row, project switch, removal, hash) marks it read.
  $effect(() => {
    if (selection.selected) notifications.markRead(selection.selected);
  });

  $effect(() => {
    const present = new Set(store.projects.flatMap((entry) => entry.worktrees.map(worktreeKey)));
    actions.pruneTerminalRevisions(present);
  });

  $effect(() => {
    if (!pendingCreate) return;
    const target = store.find(pendingCreate);
    if (target) selectWorktree(target);
  });

  $effect(() => {
    store.setPollInterval(pollIntervalMs);
  });

  $effect(() => {
    selection.persist(selectedWorktree, hasLoadedWorktrees, selectableWorktrees.length > 0);
  });

  $effect(() => {
    // Entering a project reloads its config; the cached one shows meanwhile.
    configs.invalidate(activeProject);
    configs.ensure(activeProject);
  });

  $effect(() => {
    if (profileRef) configs.ensure(profileRef.project);
  });

  $effect(() => {
    if (showCreateDialog) configs.ensure(createProject);
  });

  $effect(() => {
    linear.ensure(activeProject);
    jira.ensure(activeProject);
  });

  $effect(() => {
    if (!showCreateDialog) return;

    const targetProject = createProject;
    const cached = availableBranchCache[getAvailableBranchCacheKey(targetProject, includeRemoteBranches)];
    if (cached) {
      availableBranches = cached;
      availableBranchesLoading = false;
      availableBranchesError = null;
      return;
    }

    const fetchId = ++nextAvailableBranchFetchId;
    availableBranchesLoading = true;
    availableBranchesError = null;

    fetchAvailableBranchesCached(targetProject, includeRemoteBranches)
      .then((branches) => {
        if (fetchId !== nextAvailableBranchFetchId) return;
        availableBranches = branches;
      })
      .catch((err: unknown) => {
        if (fetchId !== nextAvailableBranchFetchId) return;
        availableBranchesError = errorMessage(err);
      })
      .finally(() => {
        if (fetchId !== nextAvailableBranchFetchId) return;
        availableBranchesLoading = false;
      });
  });

  $effect(() => {
    if (!showCreateDialog) return;

    const targetProject = createProject;
    const cached = baseBranchCache[targetProject];
    if (cached) {
      baseBranches = cached;
      baseBranchesLoading = false;
      baseBranchesError = null;
      return;
    }

    const fetchId = ++nextBaseBranchFetchId;
    baseBranches = [];
    baseBranchesLoading = true;
    baseBranchesError = null;

    fetchBaseBranchesCached(targetProject)
      .then((branches) => {
        if (fetchId !== nextBaseBranchFetchId) return;
        baseBranches = branches;
      })
      .catch((err: unknown) => {
        if (fetchId !== nextBaseBranchFetchId) return;
        baseBranchesError = errorMessage(err);
      })
      .finally(() => {
        if (fetchId !== nextBaseBranchFetchId) return;
        baseBranchesLoading = false;
      });
  });

  $effect(() => {
    document.title = config.name ? `${config.name} - Dashboard` : "Dev Dashboard";
  });

  let paneBarPanes = $derived.by(() => {
    const count = selectedWorktree?.paneCount ?? 0;
    return count < 2 ? [] : paneTabs(count);
  });
  let showPaneBar = $derived(isMobile && mainView === "terminal" && paneBarPanes.length > 0);

  function openCreateDialog(targetProject: string, issue: TrackerIssue | null = null): void {
    // The dialog waits on the config: retry a failed load now, not after the throttle.
    if (!configs.get(targetProject)) configs.invalidate(targetProject);
    createProject = targetProject;
    includeRemoteBranches = false;
    assignIssue = issue;
    lockedBaseBranch = null;
    showCreateDialog = true;
  }

  function openSubworktreeDialog(parent: WorktreeRef): void {
    openCreateDialog(parent.project);
    lockedBaseBranch = store.find(parent)?.branch ?? null;
  }

  function closeCreateDialog(): void {
    showCreateDialog = false;
    assignIssue = null;
    lockedBaseBranch = null;
  }

  function handleSelectIssue(issue: TrackerIssue): void {
    detailIssue = { issue, project: activeProject };
  }

  function handleAssignDetailIssue(issue: TrackerIssue): void {
    if (!detailIssue) return;
    const targetProject = detailIssue.project;
    detailIssue = null;
    openCreateDialog(targetProject, issue);
  }

  async function handleCreate(request: CreateWorktreeRequest, projectDefaultAgent?: AgentId): Promise<void> {
    const targetProject = createProject;
    const issue = assignIssue;
    const shouldAutoSelectCreatedWorktree = selectedWorktree == null;
    const expectedCreatedCount = request.agents?.length || 1;
    pendingCreateCount += expectedCreatedCount;
    const created: WorktreeRef = { project: targetProject, id: randomUuid() };
    if (shouldAutoSelectCreatedWorktree) {
      pendingCreate = created;
    }
    // When the dialog was opened from an issue, name it in the request so the
    // backend injects its header as context.
    const finalRequest: CreateWorktreeRequest = {
      ...request,
      ...(issue ? issueSource(issue) : {}),
      worktreeId: created.id,
    };
    showCreateDialog = false;
    assignIssue = null;
    lockedBaseBranch = null;

    try {
      const createPromise = projectApi(targetProject).createWorktree({ body: finalRequest });
      void store.refresh();
      await createPromise;
      if (projectDefaultAgent !== undefined) {
        await saveProjectDefaultAgent(configs, targetProject, projectDefaultAgent).catch((err: unknown) => {
          showToast({
            tone: "error",
            message: `Worktree created, but could not save the project default agent: ${errorMessage(err)}`,
          });
        });
      }
      invalidateBranchCaches();
      await store.refresh();
      if (sameWorktree(pendingCreate, created) && store.find(created)) {
        selectWorktree(created);
      }
    } catch (err) {
      showToast({ tone: "error", message: `Failed to create: ${errorMessage(err)}` });
      // The toast goes away; the panel keeps showing what to do about an expired login.
      if (issue?.provider === "jira") jira.reload(targetProject);
    } finally {
      pendingCreateCount = Math.max(0, pendingCreateCount - expectedCreatedCount);
      if (sameWorktree(pendingCreate, created)) pendingCreate = null;
    }
  }

  /** The user moved elsewhere: a create in flight no longer steals the selection. */
  function cancelCreateAutoSelect(): void {
    pendingCreate = null;
  }

  function selectNeighborOf(ref: WorktreeRef): void {
    if (!sameWorktree(ref, selection.selected)) return;
    const neighbor = neighborKey(visibleWorktrees.map(worktreeKey), worktreeKey(ref), store.removing.keys);
    selection.select(neighbor ? parseWorktreeKey(neighbor) : null);
  }

  function revealWorktreeInFilters(ref: WorktreeRef): void {
    const worktree = store.find(ref);
    if (!worktree) return;
    expandProject(ref.project);
    if (worktree.archived) {
      archivedShown = new Set([...archivedShown, ref.project]);
    } else if (belongsInUnmanagedGroup(worktree)) {
      unmanagedShown = new Set([...unmanagedShown, ref.project]);
    }
    if (trimmedWorktreeSearch && !matchesWorktreeSearch(worktree, trimmedWorktreeSearch)) {
      searchQuery = "";
    }
  }

  function toggleFavoriteWorktree(ref: WorktreeRef): void {
    favoriteKeys = toggled(favoriteKeys, worktreeKey(ref));
    saveFavoriteWorktreeKeys(favoriteKeys);
  }

  function moveProject(order: string[], prefix: string): void {
    movedProjects = recordMove(movedProjects, order, prefix);
    saveManualOrder(MOVED_PROJECTS_STORAGE_KEY, movedProjects);
  }

  function moveWorktree(order: string[], key: string): void {
    movedWorktrees = recordMove(movedWorktrees, order, key);
    saveManualOrder(MOVED_WORKTREES_STORAGE_KEY, movedWorktrees);
  }

  function toggleProjectCollapsed(prefix: string): void {
    collapsedProjects = toggled(collapsedProjects, prefix);
    saveCollapsedProjects(collapsedProjects);
  }

  function expandProject(prefix: string): void {
    if (collapsedProjects.has(prefix)) toggleProjectCollapsed(prefix);
  }

  /** A project without worktrees has no row to select it by: its header makes
   *  it current, which shows its Linear and Jira tickets. */
  function handleProjectHeaderClick(prefix: string): void {
    if (prefix !== activeProject && store.worktreesOf(prefix).length === 0) switchToProject(prefix);
    // A search keeps every project open.
    else if (!trimmedWorktreeSearch) toggleProjectCollapsed(prefix);
  }

  /** Make a project current (hash, its header when empty)
   *  and reselect its last selected worktree, without remounting anything. */
  function switchToProject(prefix: string): void {
    expandProject(prefix);
    if (pendingCreate && pendingCreate.project !== prefix) cancelCreateAutoSelect();
    selection.switchProject(prefix);
  }

  /** Select a worktree of any project (sidebar row, toast, bell): its project
   *  becomes current, without remounting anything. */
  function selectWorktree(ref: WorktreeRef): void {
    const target = refOf(ref);
    if (pendingCreate && pendingCreate.project !== target.project) cancelCreateAutoSelect();
    revealWorktreeInFilters(target);
    selection.select(target);
    if (isMobile) sidebarOpen = false;
  }

  function selectNotification(n: AppNotification): void {
    selectWorktree(notificationWorktree(n));
  }

  function handleProjectAdded(result: AddProjectResponse): void {
    showAddProjectDialog = false;
    if (result.createdConfig) showToast(DEFAULT_CONFIG_CREATED_TOAST);
    void store.refresh();
  }

  function handleProjectRemoved(prefix: string, remaining: ProjectSummary[]): void {
    const next = remaining[0]?.prefix;
    if (!next) {
      onNoProjects();
      return;
    }
    if (pendingCreate?.project === prefix) cancelCreateAutoSelect();
    // The selection can't stay on a removed project.
    if (activeProject === prefix) selection.switchProject(next);
    store.drop(prefix);
    configs.delete(prefix);
    linear.delete(prefix);
    jira.delete(prefix);
    void store.refresh();
  }

  async function handleRemove(): Promise<void> {
    const ref = removeRef;
    if (!ref) return;
    removeRef = null;
    await actions.remove(ref);
  }

  function openLabelDialog(ref: WorktreeRef): void {
    labelRef = refOf(ref);
    labelError = "";
  }

  async function handleLabelChange(label: string | null): Promise<void> {
    const ref = labelRef;
    if (!ref) return;

    labelLoading = true;
    labelError = "";
    try {
      await actions.setLabel(ref, label);
      labelRef = null;
    } catch (err) {
      labelError = errorMessage(err);
    } finally {
      labelLoading = false;
    }
  }

  function openProfileDialog(ref: WorktreeRef): void {
    profileRef = ref;
    profileError = "";
  }

  async function handleProfileChange(profile: string): Promise<void> {
    const ref = profileRef;
    if (!ref) return;

    profileLoading = true;
    profileError = "";
    try {
      await actions.setProfile(ref, profile);
      profileRef = null;
    } catch (err) {
      profileError = errorMessage(err);
    } finally {
      profileLoading = false;
    }
  }

  function openSelectedWorktree(): void {
    if (selection.selected) void actions.open(selection.selected);
  }

  function handleKeydown(e: KeyboardEvent) {
    // Ignore shortcuts when a dialog is open (let dialog handle its own keys)
    if (
      createDialogOpen ||
      removeWorktree ||
      pull.target ||
      removal.target ||
      showAddProjectDialog ||
      detailIssue ||
      showSettingsDialog
    )
      return;

    const mod = e.metaKey || e.ctrlKey;
    if (!mod) return;

    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && e.shiftKey) {
      // Text fields included: the chat's message box usually has the focus.
      e.preventDefault();
      const current = selection.selected ? worktreeKey(selection.selected) : null;
      const next = stepKey(navigableKeys, current, e.key === "ArrowUp" ? -1 : 1);
      const ref = next && next !== current ? parseWorktreeKey(next) : null;
      if (ref) selectWorktree(ref);
    } else if (e.key === "k" || e.key === "K") {
      e.preventDefault();
      openCreateDialog(activeProject);
    }
  }

  function handlePaneSelect(pane: number) {
    activePane = pane;
    terminalRef?.sendSelectPane(pane);
  }

  /** The app writes the hash with `replaceState`, which fires no
   *  `hashchange`, so this only sees the user's edits and same-tab links. */
  function handleHashChange(): void {
    const target = resolveHashTarget(
      readLocationHash(),
      (prefix) => store.projects.some((entry) => entry.prefix === prefix),
      (project, branch) => store.findByBranch(project, branch),
    );
    if (target?.kind === "worktree") selectWorktree(target.ref);
    else if (target?.kind === "project") switchToProject(target.project);
    // An unknown target keeps the selection; the hash goes back to naming it.
    selection.writeHash(selectedWorktree);
  }

  onMount(() => {
    applyTheme(currentTheme);
    const stopPolling = store.startPolling();
    window.addEventListener("keydown", handleKeydown);
    window.addEventListener("hashchange", handleHashChange);
    const unsubNotifications = subscribeNotifications(
      handleNotification,
      (dismissal) => notifications.removeDismissed(dismissal),
      (n) => notifications.receiveInitial(n),
    );
    // Request notification permission (no-op if already granted/denied)
    void notifications.requestPermission();

    const mq = window.matchMedia("(max-width: 768px)");
    isMobile = mq.matches;
    function onMqChange(e: MediaQueryListEvent): void {
      isMobile = e.matches;
    }
    mq.addEventListener("change", onMqChange);

    return () => {
      stopPolling();
      window.removeEventListener("keydown", handleKeydown);
      window.removeEventListener("hashchange", handleHashChange);
      mq.removeEventListener("change", onMqChange);
      unsubNotifications();
    };
  });
</script>

<div class="flex h-dvh bg-surface text-primary">
  <!-- Sidebar: fixed overlay on mobile, static on desktop -->
  {#if !isMobile || sidebarOpen}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    {#if isMobile}
      <div
        class="fixed inset-0 bg-black/50 z-40"
        onclick={() => (sidebarOpen = false)}
        onkeydown={(e) => {
          if (e.key === "Escape") sidebarOpen = false;
        }}
      ></div>
    {/if}
    <aside
      class="{isMobile
        ? 'fixed inset-0 z-50 w-full'
        : ''} bg-sidebar border-r border-edge flex flex-col overflow-hidden shrink-0"
      style={isMobile ? "" : `width: ${sidebarWidth}px`}
    >
      <div class="flex min-h-0 flex-1 flex-col" bind:clientHeight={sidebarHeight}>
        <div class="flex items-center gap-1 px-2 pt-2.5 pb-2" bind:offsetHeight={sidebarHeaderHeight}>
          <div class="relative min-w-0 flex-1">
            <svg
              class="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-muted"
              width="12"
              height="12"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              aria-hidden="true"><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5L14 14" /></svg
            >
            <input
              type="search"
              bind:this={worktreeSearchInput}
              bind:value={searchQuery}
              class="w-full h-7 pointer-coarse:h-10 rounded-md border border-edge bg-surface pl-7 pr-6 text-xs text-primary placeholder:text-muted focus:outline-none focus:border-accent"
              placeholder="Search worktrees"
              aria-label="Search worktrees"
            />
            {#if trimmedWorktreeSearch}
              <button
                type="button"
                class="absolute top-1/2 right-1 -translate-y-1/2 h-4 w-4 flex items-center justify-center rounded text-muted hover:text-primary"
                onclick={() => {
                  searchQuery = "";
                  worktreeSearchInput?.focus();
                }}
                aria-label="Clear worktree search">&times;</button
              >
            {/if}
          </div>
          {#if isMobile}
            <IconBtn icon="close" label="Close sidebar" onclick={() => (sidebarOpen = false)} />
          {/if}
        </div>
        <WorktreeList
          {sections}
          current={activeProject}
          query={trimmedWorktreeSearch}
          selected={selection.selected}
          removing={store.removing.keys}
          initializing={store.opening.keys}
          archiving={store.archiving.keys}
          notified={notifications.unreadWorktrees}
          favorites={favoriteKeys}
          {canReorder}
          onselect={selectWorktree}
          ontoggleproject={handleProjectHeaderClick}
          ontoggleunmanaged={(prefix) => (unmanagedShown = toggled(unmanagedShown, prefix))}
          ontogglearchived={(prefix) => (archivedShown = toggled(archivedShown, prefix))}
          onretry={() => void store.refresh()}
          oncreate={openCreateDialog}
          onopen={(ref) => void actions.open(ref)}
          onclose={(ref) => void actions.close(ref)}
          onarchive={(ref) => void actions.toggleArchived(ref)}
          onremove={(ref) => (removeRef = ref)}
          oneditlabel={openLabelDialog}
          oneditprofile={openProfileDialog}
          oncreatesubworktree={openSubworktreeDialog}
          ontogglefavorite={toggleFavoriteWorktree}
          onmoveproject={moveProject}
          onmoveworktree={moveWorktree}
        >
          {#snippet projectActions({ prefix, name })}
            <ProjectActionsMenu
              {name}
              repos={projectRepos(configs.get(prefix), sshHost)}
              showShortcuts={!isMobile && prefix === activeProject}
              onopen={() => configs.ensure(prefix)}
              oncreate={() => openCreateDialog(prefix)}
              onpull={(repo) => pull.start({ project: prefix, repo })}
              onremove={() => removal.start({ prefix, name })}
            />
          {/snippet}
        </WorktreeList>
        {#if canResizeIssueSection}
          <ResizeHandle
            bind:size={() => shownIssueSectionHeight, (size) => (resizedIssueSectionHeight = size)}
            axis="y"
            min={minIssueSectionHeight}
            max={maxIssueSectionHeight}
            direction={-1}
            label="Resize Linear and Jira section"
          />
        {/if}
        <div
          class="min-h-0 overflow-y-auto"
          bind:offsetHeight={issueSectionHeight}
          style:height={canResizeIssueSection && resizedIssueSectionHeight !== undefined
            ? `${shownIssueSectionHeight}px`
            : undefined}
          style:--issue-list-max-height={canResizeIssueSection && resizedIssueSectionHeight !== undefined
            ? "none"
            : undefined}
        >
          {#if showLinearPanel}
            <LinearPanel
              projectName={activeProjectName}
              issues={linearIssues}
              availability={linearAvailability}
              onselect={handleSelectIssue}
              bind:collapsed={linearCollapsed}
            />
          {/if}
          {#if jiraResponse?.availability !== "disabled"}
            <JiraPanel
              projectName={activeProjectName}
              response={jiraResponse}
              error={jira.errorOf(activeProject)}
              loading={jira.isLoading(activeProject)}
              onretry={() => jira.reload(activeProject)}
              onselect={handleSelectIssue}
              bind:collapsed={jiraCollapsed}
            />
          {/if}
        </div>
      </div>
      <SidebarFooter
        showShortcuts={!isMobile}
        onaddproject={() => (showAddProjectDialog = true)}
        onsettings={() => (showSettingsDialog = true)}
      />
    </aside>
    {#if !isMobile}
      <ResizeHandle
        bind:size={sidebarWidth}
        min={MIN_SIDEBAR_WIDTH}
        max={MAX_SIDEBAR_WIDTH}
        direction={1}
        label="Resize sidebar"
        oncommit={saveSidebarWidth}
      />
    {/if}
  {/if}

  <main class="flex-1 min-w-0 flex flex-col overflow-hidden">
    <TopBar
      name={selectedWorktree?.branch ?? null}
      worktree={selectedWorktree}
      {sshHost}
      ide={config.ide}
      linkedRepos={config.linkedRepos ?? []}
      {isMobile}
      notificationHistory={notifications.history}
      unreadCount={notifications.unreadCount}
      ontogglesidebar={() => (sidebarOpen = !sidebarOpen)}
      onclose={() => {
        if (selection.selected) void actions.close(selection.selected);
      }}
      onarchive={() => {
        if (selection.selected) void actions.toggleArchived(selection.selected);
      }}
      onremove={() => {
        if (selection.selected) removeRef = selection.selected;
      }}
      oneditlabel={() => {
        if (selectedWorktree) openLabelDialog(selectedWorktree);
      }}
      onsettings={() => (showSettingsDialog = true)}
      ondirtyclick={() => void toggleDiff()}
      onartifactselect={(artifact) => void openArtifact(artifact)}
      onCiClick={toggleCi}
      onReviewsClick={(pr) => (commentReviewPr = pr)}
      onbellopen={() => notifications.markAllSeen()}
      onnotificationselect={selectNotification}
      onagentmodeswitched={() => void store.refresh()}
      archiving={isSelectedArchiving}
    />

    <div class="flex-1 min-h-0 flex" bind:clientWidth={contentRowWidth}>
      <div class="flex-1 min-w-0 flex flex-col">
        {#snippet terminalView(initialPane: number | undefined)}
          {#key selectedTerminalKey}
            <Terminal
              project={activeProject}
              worktreeId={selectedWorktree!.id}
              {isMobile}
              {initialPane}
              {terminalTheme}
              agentTerminalStale={mainView === "terminal" && (selectedWorktree?.agentTerminalStale ?? false)}
              refreshingAgentTerminal={isSelectedAgentTerminalRefreshing}
              onrefreshagentterminal={() => {
                if (selection.selected) void actions.refreshAgentTerminal(selection.selected);
              }}
              onartifactlink={handleArtifactLink}
              autofocus={mainView !== "acp-chat"}
              bind:this={terminalRef}
            />
          {/key}
        {/snippet}

        {#if mainView === "acp-chat" && selectedWorktree}
          {#key worktreeKey(selectedWorktree)}
            <AgentChatWorkspace
              project={activeProject}
              worktree={selectedWorktree}
              {isMobile}
              terminal={terminalView}
              onselectpane={handlePaneSelect}
            />
          {/key}
        {:else if mainView === "terminal"}
          {#if showTabBar && selectedWorktree}
            <TabBar
              tabs={selectedWorktree.tabs}
              activeTabId={selectedWorktree.activeTabId}
              busy={actions.tabBusy}
              oncreate={() => {
                if (selection.selected) void actions.createTab(selection.selected);
              }}
              onselect={(tabId) => {
                if (selection.selected) void actions.selectTab(selection.selected, tabId);
              }}
              ondelete={(tabId) => {
                if (selection.selected) void actions.deleteTab(selection.selected, tabId);
              }}
            />
          {/if}
          {@render terminalView(isMobile ? activePane : undefined)}
        {:else if mainView === "creating" && selectedWorktree}
          <div class="flex-1 flex items-center justify-center px-6">
            <div class="flex flex-col items-center gap-3 text-center">
              <span class="spinner" style="width: 24px; height: 24px; border-width: 2px;"></span>
              <div>
                <p class="text-sm text-primary font-medium">{selectedWorktree.label ?? selectedWorktree.branch}</p>
                {#if selectedWorktree.label}
                  <p class="text-[10px] text-muted">{selectedWorktree.branch}</p>
                {/if}
              </div>
              <p class="text-xs text-muted">{worktreeCreationPhaseLabel(selectedWorktree.creationPhase)}</p>
            </div>
          </div>
        {:else if mainView === "closed" && selectedWorktree}
          <div class="flex-1 flex items-center justify-center px-6">
            <div class="flex flex-col items-center gap-4 text-center">
              <div>
                <p class="text-sm text-primary font-medium">{selectedWorktree.label ?? selectedWorktree.branch}</p>
                {#if selectedWorktree.label}
                  <p class="text-[10px] text-muted">{selectedWorktree.branch}</p>
                {/if}
              </div>
              <div class="flex flex-col items-center gap-1">
                {#if selectedWorktree.profile}
                  <span class="text-xs text-muted">Profile: {selectedWorktree.profile}</span>
                {/if}
                {#if selectedWorktree.agentLabel ?? selectedWorktree.agentName}
                  <span class="text-xs text-muted"
                    >Agent: {selectedWorktree.agentLabel ?? selectedWorktree.agentName}</span
                  >
                {/if}
                {#if selectedWorktree.agentName && !worktreeSupportsChat(selectedWorktree)}
                  <span class="text-xs text-muted">This agent runs in the terminal only.</span>
                {/if}
              </div>
              <button
                class="mt-2 px-5 py-2 rounded-md bg-accent text-white text-sm font-medium cursor-pointer border-none hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
                onclick={openSelectedWorktree}
                disabled={isSelectedOpening}
              >
                {#if isSelectedOpening}
                  <span class="spinner" style="width: 14px; height: 14px; border-width: 1.5px;"></span>
                  Opening...
                {:else}
                  Open Session
                {/if}
              </button>
            </div>
          </div>
        {:else}
          <div class="flex-1 flex flex-col items-center justify-center gap-3 text-muted text-sm">
            {#if hasLoadedWorktrees && store.worktreesOf(activeProject).length === 0 && store.pendingCreationsOf(activeProject).length === 0 && store.errorOf(activeProject) === null}
              <p>No worktrees in {activeProjectName} yet</p>
              <Btn variant="accent-outline" onclick={() => openCreateDialog(activeProject)}>New worktree</Btn>
            {:else if hasLoadedWorktrees || store.errorOf(activeProject) !== null}
              <p>Select a worktree from the sidebar to connect</p>
            {/if}
          </div>
        {/if}
      </div>
      {#if !isMobile && shownPanel}
        {@const view = shownPanel.view}
        <ResizeHandle
          bind:size={panelWidths[view]}
          min={MIN_SIDE_PANEL_WIDTH}
          max={maxSidePanelWidth}
          direction={-1}
          label="Resize {view} panel"
          oncommit={(width) => saveWidth(PANEL_WIDTH_STORAGE_KEYS[view], width)}
        />
        <aside
          class="shrink-0 min-h-0 flex flex-col bg-sidebar border-l border-edge p-3"
          style:width="{panelWidths[view]}px"
          aria-label={PANEL_LABELS[view]}
        >
          {@render sidePanelContent(shownPanel)}
        </aside>
      {/if}
    </div>

    {#if showPaneBar}
      <PaneBar {activePane} panes={paneBarPanes} onselect={handlePaneSelect} />
    {/if}
  </main>
</div>

{#if createDialogOpen}
  <CreateWorktreeDialog
    profiles={createConfig.profiles}
    agents={createConfig.agents}
    defaultProfileName={createConfig.defaultProfileName}
    defaultAgentId={createConfig.defaultAgentId}
    autoNameEnabled={createConfig.autoName}
    issue={assignIssue}
    bind:includeRemoteBranches
    {availableBranches}
    {availableBranchesLoading}
    {availableBranchesError}
    {baseBranches}
    {baseBranchesLoading}
    {baseBranchesError}
    mainBranch={createConfig.mainBranch}
    {lockedBaseBranch}
    startupEnvs={createConfig.startupEnvs ?? {}}
    oncreate={handleCreate}
    oncancel={closeCreateDialog}
  />
{/if}

{#if labelRef && labelWorktree}
  <WorktreeLabelDialog
    branch={labelWorktree.branch}
    initialLabel={labelWorktree.label}
    loading={labelLoading}
    error={labelError}
    onconfirm={(label) => {
      void handleLabelChange(label);
    }}
    onclear={() => {
      void handleLabelChange(null);
    }}
    oncancel={() => {
      labelRef = null;
      labelError = "";
    }}
  />
{/if}

{#if profileRef && profileWorktree}
  <WorktreeProfileDialog
    branch={profileWorktree.branch}
    profiles={profileConfig.profiles}
    currentProfile={profileWorktree.profile}
    isOpen={profileWorktree.mux === "✓"}
    loading={profileLoading}
    error={profileError}
    onconfirm={(profile) => {
      void handleProfileChange(profile);
    }}
    oncancel={() => {
      profileRef = null;
      profileError = "";
    }}
  />
{/if}

{#if removeRef && removeWorktree}
  <ConfirmDialog
    message={`Remove worktree "${removeWorktree.branch}" from ${store.nameOf(removeRef.project) ?? removeRef.project}? This action cannot be undone.`}
    onconfirm={handleRemove}
    oncancel={() => (removeRef = null)}
  />
{/if}

{#if pull.target}
  {@const label = pull.target.repo.label}
  <ConfirmDialog
    message={pull.force
      ? `Force pull "${label}"? This will discard any local commits on it.`
      : `Pull latest "${label}" from remote?`}
    confirmLabel={pull.force ? "Force Pull" : "Pull"}
    variant={pull.force ? "danger" : "accent"}
    loading={pull.loading}
    error={pull.error}
    onconfirm={() => void pull.confirm()}
    oncancel={() => pull.cancel()}
  />
{/if}

{#if removal.target}
  <ConfirmDialog
    message={`Remove project "${removal.target.name}" from webmux? Its repo and worktrees stay on disk.`}
    loading={removal.loading}
    error={removal.error}
    onconfirm={() => void removal.confirm()}
    oncancel={() => removal.cancel()}
  />
{/if}

{#if showAddProjectDialog}
  <BaseDialog onclose={() => (showAddProjectDialog = false)}>
    <h2 class="text-base mb-4">Add project</h2>
    <AddProjectForm onadded={handleProjectAdded} />
  </BaseDialog>
{/if}

{#if showSettingsDialog}
  <SettingsDialog
    projects={store.projects}
    {activeProject}
    {configs}
    {currentTheme}
    ide={config.ide}
    onthemechange={(key) => (currentTheme = key)}
    onsave={(host) => {
      sshHost = host;
      showSettingsDialog = false;
    }}
    onclose={() => (showSettingsDialog = false)}
  />
{/if}

{#if commentReviewPr && selectedWorktree}
  <CommentReviewDialog
    project={activeProject}
    pr={commentReviewPr}
    worktreeId={selectedWorktree.id}
    onclose={() => (commentReviewPr = null)}
    onsendsuccess={() => {
      commentReviewPr = null;
    }}
  />
{/if}

{#snippet sidePanelContent(panel: SidePanel)}
  {#if panel.view === "artifact" && ArtifactViewerComponent}
    {#key panel.artifact.id}
      <ArtifactViewerComponent
        project={panel.worktree.project}
        worktreeId={panel.worktree.id}
        artifact={panel.artifact}
        {sshHost}
        ide={config.ide}
        onclose={() => (sidePanel = null)}
      />
    {/key}
  {:else if panel.view === "diff" && DiffViewerComponent && selectedWorktree}
    <DiffViewerComponent
      project={panel.worktree.project}
      worktreeId={panel.worktree.id}
      branch={selectedWorktree.branch}
      ideUrl={makeIdeUrl(selectedWorktree.dir, sshHost, config.ide)}
      onclose={() => (sidePanel = null)}
    />
  {:else if panel.view === "ci"}
    {#key panel.pr.url}
      <CiPanel
        project={panel.worktree.project}
        pr={selectedWorktree?.prs.find((pr) => isSamePr(pr, panel.pr)) ?? panel.pr}
        worktreeId={panel.worktree.id}
        onclose={() => (sidePanel = null)}
      />
    {/key}
  {/if}
{/snippet}

{#if isMobile && shownPanel}
  <ViewerDialog onclose={() => (sidePanel = null)}>
    {@render sidePanelContent(shownPanel)}
  </ViewerDialog>
{/if}

{#if detailIssue}
  <IssueDetailDialog
    issue={detailIssue.issue}
    onassign={handleAssignDetailIssue}
    onclose={() => (detailIssue = null)}
  />
{/if}

<ToastStack
  toasts={notifications.toasts}
  ondismiss={(id) => notifications.dismissToast(id)}
  onselect={handleSelectToast}
/>
