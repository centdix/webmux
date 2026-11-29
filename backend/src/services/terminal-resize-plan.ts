export interface TerminalSize {
  cols: number;
  rows: number;
}

export interface TerminalAttachState {
  attached: boolean;
  attachId: string | null;
}

export type TerminalResizePlan =
  | { kind: "attach" }
  | { kind: "defer" }
  | { kind: "resize"; attachId: string };

/** Route a terminal WS resize: the first one attaches at the client's size, one that
 *  arrives while that attach is still resolving is kept for when it finishes (dropping it
 *  would leave tmux at a stale size), and later ones resize the attached session. */
export function planTerminalResize(state: TerminalAttachState): TerminalResizePlan {
  if (!state.attached) return { kind: "attach" };
  if (state.attachId === null) return { kind: "defer" };
  return { kind: "resize", attachId: state.attachId };
}
