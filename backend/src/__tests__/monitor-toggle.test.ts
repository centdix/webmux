import { describe, expect, it } from "bun:test";
import { createMonitorToggle, type MonitorToggle } from "../lib/monitor-toggle";

function createToggle(enabled: boolean): { toggle: MonitorToggle; monitors: { started: number; running: number } } {
  const monitors = { started: 0, running: 0 };
  const toggle = createMonitorToggle(enabled, () => {
    monitors.started += 1;
    monitors.running += 1;
    return () => {
      monitors.running -= 1;
    };
  });
  return { toggle, monitors };
}

describe("createMonitorToggle", () => {
  it("starts the monitor when enabled and stops it when disabled", () => {
    const { toggle, monitors } = createToggle(false);

    toggle.setEnabled(true);
    expect(toggle.isEnabled()).toBe(true);
    expect(monitors).toEqual({ started: 1, running: 1 });

    toggle.setEnabled(false);
    expect(toggle.isEnabled()).toBe(false);
    expect(monitors).toEqual({ started: 1, running: 0 });
  });

  it("runs a single monitor however often it is enabled or resumed", () => {
    const { toggle, monitors } = createToggle(false);

    toggle.setEnabled(true);
    toggle.setEnabled(true);
    toggle.resume();

    expect(monitors).toEqual({ started: 1, running: 1 });
  });

  it("resumes only while enabled", () => {
    const disabled = createToggle(false);
    disabled.toggle.resume();
    expect(disabled.monitors.started).toBe(0);

    const enabled = createToggle(true);
    expect(enabled.monitors.started).toBe(0);
    enabled.toggle.resume();
    expect(enabled.monitors).toEqual({ started: 1, running: 1 });
  });

  it("stops the monitor but keeps the option, so a later resume restarts it", () => {
    const { toggle, monitors } = createToggle(true);
    toggle.resume();

    toggle.stop();
    expect(toggle.isEnabled()).toBe(true);
    expect(monitors).toEqual({ started: 1, running: 0 });

    toggle.resume();
    expect(monitors).toEqual({ started: 2, running: 1 });
  });
});
