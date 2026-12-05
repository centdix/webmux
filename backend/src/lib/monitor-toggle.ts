/** A runtime on/off option and the monitor it drives: the monitor runs only while the option is enabled. */
export interface MonitorToggle {
  isEnabled(): boolean;
  /** Enabling starts the monitor; disabling stops it. */
  setEnabled(enabled: boolean): void;
  /** Start the monitor if enabled. Safe to call while it runs: there is never more than one. */
  resume(): void;
  /** Stop the monitor, keeping the option as it is so a later `resume` restarts it. */
  stop(): void;
}

/** `startMonitor` starts the monitor and returns its stop function. */
export function createMonitorToggle(enabled: boolean, startMonitor: () => () => void): MonitorToggle {
  let stopMonitor: (() => void) | null = null;

  function resume(): void {
    if (!enabled || stopMonitor) return;
    stopMonitor = startMonitor();
  }

  function stop(): void {
    stopMonitor?.();
    stopMonitor = null;
  }

  return {
    isEnabled: () => enabled,
    setEnabled: (next) => {
      enabled = next;
      if (next) resume();
      else stop();
    },
    resume,
    stop,
  };
}
