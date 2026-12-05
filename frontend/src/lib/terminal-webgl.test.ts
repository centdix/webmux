import type { Terminal } from "@xterm/xterm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadWebglRenderer } from "./terminal-webgl";

const { MockWebglAddon } = vi.hoisted(() => {
  class MockWebglAddon {
    static instances: MockWebglAddon[] = [];
    static failConstruct = false;

    contextLossHandler: (() => void) | undefined;
    dispose = vi.fn();

    constructor() {
      if (MockWebglAddon.failConstruct) throw new Error("WebGL2 not supported");
      MockWebglAddon.instances.push(this);
    }

    onContextLoss(handler: () => void): void {
      this.contextLossHandler = handler;
    }
  }
  return { MockWebglAddon };
});

vi.mock("@xterm/addon-webgl", () => ({ WebglAddon: MockWebglAddon }));

function fakeTerminal(loadAddon: (addon: unknown) => void): Terminal {
  return { loadAddon } as unknown as Terminal;
}

describe("loadWebglRenderer", () => {
  beforeEach(() => {
    MockWebglAddon.instances = [];
    MockWebglAddon.failConstruct = false;
  });

  it("loads the WebGL addon into the terminal", () => {
    const loadAddon = vi.fn();
    loadWebglRenderer(fakeTerminal(loadAddon));

    expect(loadAddon).toHaveBeenCalledWith(MockWebglAddon.instances[0]);
    expect(MockWebglAddon.instances[0].dispose).not.toHaveBeenCalled();
  });

  it("disposes the addon when activation fails so the DOM renderer stays", () => {
    loadWebglRenderer(
      fakeTerminal(() => {
        throw new Error("WebGL2 not supported");
      }),
    );

    expect(MockWebglAddon.instances[0].dispose).toHaveBeenCalledOnce();
  });

  it("does not throw when the addon cannot be constructed", () => {
    MockWebglAddon.failConstruct = true;
    const loadAddon = vi.fn();

    expect(() => loadWebglRenderer(fakeTerminal(loadAddon))).not.toThrow();
    expect(loadAddon).not.toHaveBeenCalled();
  });

  it("disposes the addon on WebGL context loss", () => {
    loadWebglRenderer(fakeTerminal(vi.fn()));
    const addon = MockWebglAddon.instances[0];

    addon.contextLossHandler?.();

    expect(addon.dispose).toHaveBeenCalledOnce();
  });
});
