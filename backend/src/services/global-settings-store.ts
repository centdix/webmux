import type { AgentMode, GlobalSettings } from "@webmux/api-contract";
import { loadGlobalDefaultAgentMode, writeGlobalDefaultAgentMode } from "../adapters/global-config";
import { webmuxGlobalConfigPath } from "../adapters/webmux-paths";

export interface GlobalSettingsStoreDeps {
  path: string;
  defaultAgentMode: AgentMode;
  writeDefaultAgentMode: (path: string, mode: AgentMode) => Promise<void>;
}

/** The machine-wide settings, held once per process and shared by every project:
 *  a change is written to the global config file, then applies to every project. */
export class GlobalSettingsStore {
  private current: GlobalSettings;

  constructor(private readonly deps: GlobalSettingsStoreDeps) {
    this.current = { defaultAgentMode: deps.defaultAgentMode };
  }

  get(): GlobalSettings {
    return this.current;
  }

  async update(settings: GlobalSettings): Promise<GlobalSettings> {
    await this.deps.writeDefaultAgentMode(this.deps.path, settings.defaultAgentMode);
    this.current = { ...settings };
    return this.current;
  }
}

/** Load the global settings (`~/.config/webmux/config.yaml` by default). */
export function loadGlobalSettingsStore(path: string = webmuxGlobalConfigPath()): GlobalSettingsStore {
  return new GlobalSettingsStore({
    path,
    defaultAgentMode: loadGlobalDefaultAgentMode(path),
    writeDefaultAgentMode: writeGlobalDefaultAgentMode,
  });
}
