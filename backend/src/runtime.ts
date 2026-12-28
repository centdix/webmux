import { projectApiBasePath } from "@webmux/api-contract";
import { loadConfig, loadProjectDefaultAgents, projectRoot, type ProjectConfig } from "./adapters/config";
import { loadControlToken } from "./adapters/control-token";
import { BunDockerGateway } from "./adapters/docker";
import { BunGitGateway } from "./adapters/git";
import { BunLifecycleHookRunner } from "./adapters/hooks";
import { BunPortProbe, canBind } from "./adapters/port-probe";
import { createPortRegistry } from "./adapters/port-registry";
import { BunTmuxGateway } from "./adapters/tmux";
import { FileSessionDiscovery } from "./adapters/session-discovery";
import type { CustomAgentsStore } from "./services/custom-agents-store";
import type { GlobalSettingsStore } from "./services/global-settings-store";
import { AutoNameService } from "./services/auto-name-service";
import { hasMergedBranchPr } from "./domain/policies";
import { ArchiveStateService } from "./services/archive-state-service";
import { LifecycleService } from "./services/lifecycle-service";
import { NotificationService as RuntimeNotificationService } from "./services/notification-service";
import { PortRegistrationService } from "./services/port-registration-service";
import { ProjectRuntime } from "./services/project-runtime";
import { ReconciliationService } from "./services/reconciliation-service";
import { WorktreeCreationTracker } from "./services/worktree-creation-service";
import { terminatePaneJob } from "./lib/process";

export interface WebmuxRuntimeOptions {
  projectDir: string;
  port: number;
  /** URL-path prefix the server mounts this project's routes under. Agent hooks
   *  POST status events to the control URL, which must carry the same prefix or
   *  the events fall through to the SPA and Claude's status never updates. */
  prefix: string;
  /** The server's single, process-wide port registrations. */
  portRegistrations: PortRegistrationService;
  /** The server's single, process-wide custom agents store. */
  customAgents: CustomAgentsStore;
  /** The server's single, process-wide settings. */
  globalSettings: GlobalSettingsStore;
}

export function createPortRegistrationService(): PortRegistrationService {
  return new PortRegistrationService({ registry: createPortRegistry(), portProbe: new BunPortProbe(), canBind });
}

/** Base URL agent hooks POST runtime events to: the project's mount point
 *  (see server.ts buildServeRoutes); the lifecycle appends the runtime-events
 *  route to it. */
export function buildControlBaseUrl(port: number, prefix: string): string {
  return `http://127.0.0.1:${port}${projectApiBasePath(prefix)}`;
}

export interface WebmuxRuntime {
  port: number;
  projectDir: string;
  config: ProjectConfig;
  customAgents: CustomAgentsStore;
  archiveStateService: ArchiveStateService;
  git: BunGitGateway;
  portProbe: BunPortProbe;
  tmux: BunTmuxGateway;
  docker: BunDockerGateway;
  hooks: BunLifecycleHookRunner;
  autoName: AutoNameService;
  projectRuntime: ProjectRuntime;
  worktreeCreationTracker: WorktreeCreationTracker;
  runtimeNotifications: RuntimeNotificationService;
  reconciliationService: ReconciliationService;
  lifecycleService: LifecycleService;
}

export function createWebmuxRuntime(options: WebmuxRuntimeOptions): WebmuxRuntime {
  const port = options.port;
  const projectDir = projectRoot(options.projectDir);
  const config = loadConfig(projectDir, { resolvedRoot: true });
  const git = new BunGitGateway();
  const archiveStateService = new ArchiveStateService(git.resolveWorktreeGitDir(projectDir));
  const portProbe = new BunPortProbe();
  const portRegistrations = options.portRegistrations;
  const tmux = new BunTmuxGateway();
  const docker = new BunDockerGateway();
  const hooks = new BunLifecycleHookRunner();
  const autoName = new AutoNameService();
  const projectRuntime = new ProjectRuntime();
  const worktreeCreationTracker = new WorktreeCreationTracker();
  const runtimeNotifications = new RuntimeNotificationService(options.prefix);
  const reconciliationService = new ReconciliationService({
    git,
    tmux,
    portProbe,
    runtime: projectRuntime,
    portRegistrations,
    onChanged: () => runtimeNotifications.worktreesChanged(),
  });
  const lifecycleService = new LifecycleService({
    projectRoot: projectDir,
    controlBaseUrl: buildControlBaseUrl(port, options.prefix),
    getControlToken: loadControlToken,
    config,
    readDefaultAgents: () => loadProjectDefaultAgents(projectDir),
    customAgents: options.customAgents,
    globalSettings: options.globalSettings,
    archiveState: archiveStateService,
    git,
    tmux,
    sessionDiscovery: new FileSessionDiscovery(),
    docker,
    reconciliation: reconciliationService,
    portRegistrations,
    hasMergedPr: (worktreeId) => {
      const worktree = projectRuntime.getWorktree(worktreeId);
      return worktree !== null && hasMergedBranchPr(worktree.prs, worktree.branch);
    },
    resetAgentLifecycle: (worktreeId) => projectRuntime.resetAgentLifecycle(worktreeId),
    hooks,
    autoName,
    agentPanes: tmux,
    isAgentRunning: (worktreeId) => projectRuntime.getWorktree(worktreeId)?.agent.lifecycle === "running",
    terminatePaneJob,
    onCreateProgress: (progress) => {
      worktreeCreationTracker.set(progress);
      runtimeNotifications.worktreesChanged();
    },
    onCreateFinished: (worktreeId) => {
      worktreeCreationTracker.clear(worktreeId);
      runtimeNotifications.worktreesChanged();
    },
  });

  return {
    port,
    projectDir,
    config,
    customAgents: options.customAgents,
    archiveStateService,
    git,
    portProbe,
    tmux,
    docker,
    hooks,
    autoName,
    projectRuntime,
    worktreeCreationTracker,
    runtimeNotifications,
    reconciliationService,
    lifecycleService,
  };
}
