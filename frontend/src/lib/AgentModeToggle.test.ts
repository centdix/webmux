import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { ApiError } from "@webmux/api-contract";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./api", () => ({ setWorktreeAgentMode: vi.fn() }));

import AgentModeToggle from "./AgentModeToggle.svelte";
import { setWorktreeAgentMode } from "./api";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function renderToggle(onswitched = vi.fn(), compact = false) {
  render(AgentModeToggle, { props: { project: "webmux", worktreeId: "wt-1", mode: "chat", compact, onswitched } });
  return onswitched;
}

describe("AgentModeToggle", () => {
  it("marks the current mode and ignores a click on it", async () => {
    renderToggle();
    expect(screen.getByRole("button", { name: "Chat" })).toHaveAttribute("aria-pressed", "true");
    await fireEvent.click(screen.getByRole("button", { name: "Chat" }));
    expect(setWorktreeAgentMode).not.toHaveBeenCalled();
  });

  it("switches right away when nothing is running", async () => {
    vi.mocked(setWorktreeAgentMode).mockResolvedValue({ mode: "terminal", changed: true });
    const onswitched = renderToggle();
    await fireEvent.click(screen.getByRole("button", { name: "Terminal" }));
    await waitFor(() => expect(onswitched).toHaveBeenCalledWith("terminal"));
    expect(setWorktreeAgentMode).toHaveBeenCalledWith("webmux", "wt-1", { mode: "terminal" });
    expect(screen.queryByText(/Interrupt it and switch/)).not.toBeInTheDocument();
  });

  it("asks to interrupt and switch when the server answers 409", async () => {
    vi.mocked(setWorktreeAgentMode)
      .mockRejectedValueOnce(new ApiError("A turn is running", 409))
      .mockResolvedValueOnce({ mode: "terminal", changed: true });
    const onswitched = renderToggle();

    await fireEvent.click(screen.getByRole("button", { name: "Terminal" }));
    expect(await screen.findByText(/Interrupt it and switch to terminal mode/)).toBeInTheDocument();
    expect(onswitched).not.toHaveBeenCalled();

    await fireEvent.click(screen.getByRole("button", { name: /Interrupt and switch/ }));
    await waitFor(() => expect(onswitched).toHaveBeenCalledWith("terminal"));
    expect(setWorktreeAgentMode).toHaveBeenLastCalledWith("webmux", "wt-1", { mode: "terminal", interrupt: true });
  });

  it("is a single switch-to button when compact", async () => {
    vi.mocked(setWorktreeAgentMode).mockResolvedValue({ mode: "terminal", changed: true });
    const onswitched = renderToggle(vi.fn(), true);
    expect(screen.queryByRole("group", { name: "Agent mode" })).not.toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Switch to terminal" }));
    await waitFor(() => expect(onswitched).toHaveBeenCalledWith("terminal"));
  });

  it("does nothing more when the user keeps the agent running", async () => {
    vi.mocked(setWorktreeAgentMode).mockRejectedValueOnce(new ApiError("A turn is running", 409));
    const onswitched = renderToggle();
    await fireEvent.click(screen.getByRole("button", { name: "Terminal" }));
    await screen.findByText(/Interrupt it and switch/);
    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText(/Interrupt it and switch/)).not.toBeInTheDocument();
    expect(setWorktreeAgentMode).toHaveBeenCalledTimes(1);
    expect(onswitched).not.toHaveBeenCalled();
  });
});
