import type { ConnectionState } from "./connection";

/** What the user chose, in `chrome.storage.local`. The popup writes it and the worker follows. */
export interface Settings {
  /** Dashboard address. */
  origin?: string;
  enabled?: boolean;
  /** Set by Connect, until webmux accepts this browser. */
  requested?: boolean;
  installId?: string;
}

/** In `chrome.storage.session`, which Chrome empties when it restarts. */
export interface SessionData {
  /** Written by the worker for the popup. */
  state?: ConnectionState;
  /** Tab group of each worktree, by worktree ID. */
  groups?: Record<string, number>;
}
