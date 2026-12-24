import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { createRawSnippet } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentMessage,
  chatSession,
  chatSnapshot,
  colourQuestion,
  editPermission,
  editToolCall,
  unknownToolCall,
  userMessage,
} from "../test-fixtures/agent-chat";
import type { AgentChatEvent, WorktreeInfo } from "./types";

vi.mock("./api", () => ({
  answerAgentChatElicitation: vi.fn(),
  answerAgentChatPermission: vi.fn(),
  cancelAgentChatQueuedMessage: vi.fn(),
  cancelAgentChatTurn: vi.fn(),
  connectAgentChatStream: vi.fn(),
  editAgentChatQueuedMessage: vi.fn(),
  fetchAgentChatHistory: vi.fn(),
  fetchAgentChatSessions: vi.fn(),
  newAgentChatSession: vi.fn(),
  resumeAgentChatSession: vi.fn(),
  sendAgentChatMessage: vi.fn(),
  sendAgentChatQueuedMessage: vi.fn(),
  setAgentChatConfigOption: vi.fn(),
}));

import AgentChatWorkspace from "./AgentChatWorkspace.svelte";
import {
  answerAgentChatElicitation,
  answerAgentChatPermission,
  cancelAgentChatQueuedMessage,
  cancelAgentChatTurn,
  connectAgentChatStream,
  editAgentChatQueuedMessage,
  fetchAgentChatSessions,
  newAgentChatSession,
  resumeAgentChatSession,
  sendAgentChatMessage,
  sendAgentChatQueuedMessage,
  setAgentChatConfigOption,
} from "./api";

let emit: (event: AgentChatEvent) => void = () => {};

beforeEach(() => {
  vi.mocked(connectAgentChatStream).mockImplementation((_project, _id, callbacks) => {
    emit = callbacks.onEvent;
    return () => {};
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function worktree(overrides: Partial<WorktreeInfo> = {}): WorktreeInfo {
  return {
    project: "webmux",
    id: "wt-1",
    branch: "feature",
    label: null,
    managed: true,
    archived: false,
    agent: "waiting",
    mux: "",
    path: "/repo/feature",
    dir: "/repo/feature",
    dirty: false,
    unpushed: false,
    status: "idle",
    elapsed: "1m",
    profile: null,
    agentName: "claude",
    agentLabel: "Claude",
    agentTerminalStale: false,
    agentMode: "chat",
    agentWaiting: false,
    services: [],
    paneCount: 0,
    prs: [],
    linearIssue: null,
    jiraIssue: null,
    creating: false,
    creationPhase: null,
    tabs: [],
    activeTabId: null,
    ...overrides,
  };
}

const terminal = createRawSnippet((pane: () => number | undefined) => ({
  render: () => `<div data-testid="terminal">pane ${pane() ?? "-"}</div>`,
}));

function renderWorkspace(
  props: { worktree?: WorktreeInfo; isMobile?: boolean; onselectpane?: (pane: number) => void } = {},
) {
  return render(AgentChatWorkspace, {
    props: {
      project: "webmux",
      worktree: props.worktree ?? worktree(),
      isMobile: props.isMobile ?? false,
      terminal,
      onselectpane: props.onselectpane ?? vi.fn(),
    },
  });
}

describe("AgentChatWorkspace", () => {
  it("keeps each worktree's unsent message across a switch to another worktree", async () => {
    const first = renderWorkspace({ worktree: worktree({ id: "wt-draft-a" }) });
    await fireEvent.input(screen.getByLabelText("Message"), { target: { value: "half-written" } });
    first.unmount();

    const second = renderWorkspace({ worktree: worktree({ id: "wt-draft-b" }) });
    expect(screen.getByLabelText("Message")).toHaveValue("");
    second.unmount();

    renderWorkspace({ worktree: worktree({ id: "wt-draft-a" }) });
    expect(screen.getByLabelText("Message")).toHaveValue("half-written");
  });

  it("focuses the message input when a worktree opens on desktop", () => {
    renderWorkspace();
    expect(screen.getByLabelText("Message")).toHaveFocus();
  });

  it("leaves the focus alone on mobile, where it would pop the keyboard", () => {
    renderWorkspace({ isMobile: true });
    expect(screen.getByLabelText("Message")).not.toHaveFocus();
  });

  it("renders every item type of the stream", async () => {
    renderWorkspace();
    expect(screen.getByText(/Connecting to the Claude session/)).toBeInTheDocument();
    emit({
      type: "snapshot",
      snapshot: chatSnapshot({
        items: [
          userMessage(0, "Add mul"),
          { id: "thought:1", seq: 1, turnId: "turn-1", type: "thought", text: "Let me look" },
          editToolCall(2),
          unknownToolCall(3),
          {
            id: "plan:4",
            seq: 4,
            turnId: "turn-1",
            type: "plan",
            entries: [{ content: "Write mul", priority: "high", status: "in_progress" }],
            markdown: null,
          },
          agentMessage(5, "Done **now**."),
          { id: "interrupted:6", seq: 6, turnId: "turn-1", type: "turn_interrupted" },
          { id: "notice:7", seq: 7, turnId: null, type: "notice", severity: "error", text: "The adapter crashed" },
        ],
      }),
    });
    expect(await screen.findByText("Add mul")).toBeInTheDocument();
    expect(screen.queryByText("Let me look")).not.toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: /Worked · 3 steps/ }));
    expect(screen.getByText("Let me look")).toBeInTheDocument();
    expect(screen.getByText("Edit math.ts")).toBeInTheDocument();
    expect(screen.getByText("Write mul")).toBeInTheDocument();
    expect(screen.getByText("now")).toBeInTheDocument();
    expect(screen.getByText("Turn interrupted")).toBeInTheDocument();
    expect(screen.getByText("The adapter crashed")).toBeInTheDocument();
  });

  it("shows the running turn's work live, then folds it once the turn ends", async () => {
    renderWorkspace();
    const items = [userMessage(0, "Add mul", "turn-1"), editToolCall(1, { status: "in_progress" })];
    emit({
      type: "snapshot",
      snapshot: chatSnapshot({ items, session: chatSession({ running: true, activeTurnId: "turn-1" }) }),
    });
    expect(await screen.findByRole("button", { name: "Edit math.ts" })).toBeInTheDocument();
    expect(screen.getByTestId("agent-chat-working")).toHaveTextContent(/Working for 0:0\d · Edit math.ts/);

    emit({ type: "item", item: editToolCall(1) });
    emit({ type: "item", item: agentMessage(2, "Added.") });
    emit({ type: "session", session: chatSession({ running: false }) });
    expect(await screen.findByRole("button", { name: /Worked · 1 step/ })).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: "Edit math.ts" })).not.toBeInTheDocument();
    expect(screen.getByText("Added.")).toBeInTheDocument();
    expect(screen.queryByTestId("agent-chat-working")).not.toBeInTheDocument();
  });

  it("times the running turn from its start, not from when the chat was opened", async () => {
    renderWorkspace();
    const activeTurnStartedAt = new Date(Date.now() - 5 * 60_000).toISOString();
    emit({
      type: "snapshot",
      snapshot: chatSnapshot({
        items: [userMessage(0, "Add mul", "turn-1")],
        session: chatSession({ running: true, activeTurnId: "turn-1", activeTurnStartedAt }),
      }),
    });
    expect(await screen.findByTestId("agent-chat-working")).toHaveTextContent(/Working for 5:0\d/);
  });

  it("copies a whole reply, its text around the tool calls", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    renderWorkspace();
    emit({
      type: "snapshot",
      snapshot: chatSnapshot({
        items: [
          userMessage(0, "Add mul", "turn-1"),
          agentMessage(1, "Sure."),
          editToolCall(2),
          agentMessage(3, "Done."),
        ],
      }),
    });
    const copies = await screen.findAllByRole("button", { name: "Copy reply" });
    expect(copies).toHaveLength(1);
    await fireEvent.click(copies[0]!);
    expect(writeText).toHaveBeenCalledWith("Sure.\n\nDone.");
    expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
  });

  it("continues an interrupted turn with a normal send", async () => {
    vi.mocked(sendAgentChatMessage).mockResolvedValue({ delivery: "started", sessionId: "s", turnId: "t" });
    renderWorkspace();
    emit({
      type: "snapshot",
      snapshot: chatSnapshot({ items: [{ id: "interrupted:0", seq: 0, turnId: "t0", type: "turn_interrupted" }] }),
    });
    await fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
    expect(sendAgentChatMessage).toHaveBeenCalledWith("webmux", "wt-1", "Continue", undefined);
  });

  it("offers Continue only on an interruption nothing was sent after", async () => {
    renderWorkspace();
    emit({
      type: "snapshot",
      snapshot: chatSnapshot({
        items: [
          { id: "interrupted:0", seq: 0, turnId: "t0", type: "turn_interrupted" },
          userMessage(1, "Continue", "t1"),
        ],
      }),
    });
    expect(await screen.findByRole("button", { name: "Continue" })).toBeDisabled();
  });

  it("answers a pending question pinned from before the loaded page", async () => {
    vi.mocked(answerAgentChatElicitation).mockResolvedValue();
    renderWorkspace();
    emit({
      type: "snapshot",
      snapshot: chatSnapshot({ items: [agentMessage(80, "recent")], hasMore: true, pending: [colourQuestion(3)] }),
    });
    await fireEvent.click(await screen.findByRole("button", { name: "Decline" }));
    expect(answerAgentChatElicitation).toHaveBeenCalledWith("webmux", "wt-1", "elicit:0", { action: "decline" });
  });

  it("sends from the composer, then offers Stop while the turn runs", async () => {
    vi.mocked(sendAgentChatMessage).mockResolvedValue({ delivery: "started", sessionId: "s", turnId: "t" });
    vi.mocked(cancelAgentChatTurn).mockResolvedValue(true);
    renderWorkspace();
    emit({ type: "snapshot", snapshot: chatSnapshot() });
    const composer = await screen.findByLabelText("Message");
    await fireEvent.input(composer, { target: { value: "hello" } });
    await fireEvent.keyDown(composer, { key: "Enter" });
    expect(sendAgentChatMessage).toHaveBeenCalledWith("webmux", "wt-1", "hello", undefined);

    emit({ type: "session", session: chatSession({ running: true }) });
    await fireEvent.click(await screen.findByRole("button", { name: "Stop" }));
    expect(cancelAgentChatTurn).toHaveBeenCalledWith("webmux", "wt-1");
  });

  it("steers while a turn runs, queues with mod+Enter, and keeps Stop", async () => {
    vi.mocked(sendAgentChatMessage).mockResolvedValue({ delivery: "steered", sessionId: "s", turnId: "t" });
    renderWorkspace();
    emit({ type: "snapshot", snapshot: chatSnapshot({ session: chatSession({ running: true, canSteer: true }) }) });
    const composer = await screen.findByLabelText("Message");
    expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Steer" })).toBeDisabled();

    await fireEvent.input(composer, { target: { value: "also the tests" } });
    expect(screen.getByRole("button", { name: "Steer" })).toBeEnabled();
    await fireEvent.keyDown(composer, { key: "Enter" });
    expect(sendAgentChatMessage).toHaveBeenLastCalledWith("webmux", "wt-1", "also the tests", "steer");
    await waitFor(() => expect(composer).toHaveValue(""));

    await fireEvent.input(composer, { target: { value: "then docs" } });
    await fireEvent.keyDown(composer, { key: "Enter", ctrlKey: true });
    expect(sendAgentChatMessage).toHaveBeenLastCalledWith("webmux", "wt-1", "then docs", "queue");
  });

  it("only queues for an agent that cannot steer", async () => {
    vi.mocked(sendAgentChatMessage).mockResolvedValue({ delivery: "queued", queuedId: "q1" });
    renderWorkspace();
    emit({ type: "snapshot", snapshot: chatSnapshot({ session: chatSession({ running: true, canSteer: false }) }) });
    const composer = await screen.findByLabelText("Message");
    await fireEvent.input(composer, { target: { value: "later" } });
    await fireEvent.click(screen.getByRole("button", { name: "Queue" }));
    expect(sendAgentChatMessage).toHaveBeenLastCalledWith("webmux", "wt-1", "later", "queue");
  });

  it("lists queued messages to send now, edit in the composer, or remove", async () => {
    vi.mocked(editAgentChatQueuedMessage).mockResolvedValue();
    vi.mocked(cancelAgentChatQueuedMessage).mockResolvedValue();
    vi.mocked(sendAgentChatQueuedMessage).mockResolvedValue({ delivery: "steered", sessionId: "s", turnId: "t" });
    renderWorkspace();
    const queued = [
      { id: "q1", text: "first queued" },
      { id: "q2", text: "second queued" },
    ];
    emit({
      type: "snapshot",
      snapshot: chatSnapshot({ session: chatSession({ running: true, canSteer: true, queued }) }),
    });
    const list = await screen.findByRole("list", { name: "Queued messages" });
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((row) => row.textContent?.trim()),
    ).toEqual(["first queued", "second queued"]);

    await fireEvent.click(within(list).getAllByRole("button", { name: "Send now" })[0]!);
    expect(sendAgentChatQueuedMessage).toHaveBeenCalledWith("webmux", "wt-1", "q1");
    await fireEvent.click(within(list).getAllByRole("button", { name: "Remove from queue" })[1]!);
    expect(cancelAgentChatQueuedMessage).toHaveBeenCalledWith("webmux", "wt-1", "q2");

    // Alt+Up loads the last queued message; the draft comes back once the edit is saved.
    const composer = screen.getByLabelText("Message");
    await fireEvent.input(composer, { target: { value: "my draft" } });
    await fireEvent.keyDown(composer, { key: "ArrowUp", altKey: true });
    expect(composer).toHaveValue("second queued");
    expect(screen.getByRole("button", { name: "Update queued message" })).toBeEnabled();
    await fireEvent.input(composer, { target: { value: "second, edited" } });
    await fireEvent.keyDown(composer, { key: "Enter" });
    expect(editAgentChatQueuedMessage).toHaveBeenCalledWith("webmux", "wt-1", "q2", "second, edited");
    await waitFor(() => expect(composer).toHaveValue("my draft"));
    expect(sendAgentChatMessage).not.toHaveBeenCalled();

    // Escape drops an edit.
    await fireEvent.click(within(list).getAllByRole("button", { name: "Edit" })[0]!);
    expect(composer).toHaveValue("first queued");
    await fireEvent.keyDown(composer, { key: "Escape" });
    expect(composer).toHaveValue("my draft");
  });

  it("shows why a message was not sent, and sends it again on Retry", async () => {
    vi.mocked(sendAgentChatQueuedMessage).mockResolvedValue({ delivery: "started", sessionId: "s", turnId: "t" });
    renderWorkspace();
    const queued = [{ id: "q1", text: "fix it", sendError: "claude is not installed" }];
    emit({ type: "snapshot", snapshot: chatSnapshot({ session: chatSession({ queued, queuePaused: true }) }) });

    expect(await screen.findByText("Not sent: claude is not installed")).toBeInTheDocument();
    expect(screen.queryByText(/Queue paused/)).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(sendAgentChatQueuedMessage).toHaveBeenCalledWith("webmux", "wt-1", "q1");
  });

  it("drops an edit whose message left the queue, back to the draft, without stopping the turn", async () => {
    vi.mocked(cancelAgentChatTurn).mockResolvedValue(true);
    renderWorkspace();
    const session = chatSession({ running: true, canSteer: true, queued: [{ id: "q1", text: "queued" }] });
    emit({ type: "snapshot", snapshot: chatSnapshot({ session }) });
    const composer = await screen.findByLabelText("Message");
    await fireEvent.input(composer, { target: { value: "my draft" } });
    await fireEvent.keyDown(composer, { key: "ArrowUp", altKey: true });
    expect(composer).toHaveValue("queued");

    emit({ type: "session", session: { ...session, queued: [] } });
    await waitFor(() => expect(composer).toHaveValue("my draft"));
    expect(screen.getByRole("status")).toHaveTextContent(/your edit was dropped/);
    await fireEvent.keyDown(composer, { key: "Escape" });
    expect(cancelAgentChatTurn).not.toHaveBeenCalled();
    expect(composer).toHaveValue("my draft");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    await fireEvent.keyDown(composer, { key: "Enter" });
    expect(editAgentChatQueuedMessage).not.toHaveBeenCalled();
  });

  it("says when the queue is paused, and offers no Send now mid-turn to an agent that cannot steer", async () => {
    renderWorkspace();
    emit({
      type: "snapshot",
      snapshot: chatSnapshot({
        session: chatSession({ running: true, canSteer: false, queued: [{ id: "q1", text: "a" }], queuePaused: true }),
      }),
    });
    expect(await screen.findByText(/Queue paused/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Send now" })).not.toBeInTheDocument();
  });

  it("completes slash commands and sets advertised options", async () => {
    vi.mocked(setAgentChatConfigOption).mockResolvedValue(chatSession());
    renderWorkspace();
    emit({ type: "snapshot", snapshot: chatSnapshot() });
    const composer = await screen.findByLabelText("Message");
    await fireEvent.input(composer, { target: { value: "/re" } });
    expect(screen.getByRole("listbox", { name: "Slash commands" })).toBeInTheDocument();
    await fireEvent.keyDown(composer, { key: "Enter" });
    expect(composer).toHaveValue("/review ");
    expect(sendAgentChatMessage).not.toHaveBeenCalled();
  });

  it("starts a new session on /new instead of sending it, even mid-turn", async () => {
    vi.mocked(newAgentChatSession).mockResolvedValue(chatSnapshot({ epoch: "epoch-2", items: [] }));
    renderWorkspace();
    emit({ type: "snapshot", snapshot: chatSnapshot({ session: chatSession({ running: true }) }) });
    const composer = await screen.findByLabelText("Message");
    await fireEvent.input(composer, { target: { value: "/new " } });
    await fireEvent.keyDown(composer, { key: "Enter" });
    await waitFor(() => expect(composer).toHaveValue(""));
    expect(newAgentChatSession).toHaveBeenCalledWith("webmux", "wt-1");
    expect(sendAgentChatMessage).not.toHaveBeenCalled();
  });

  it("runs /clear picked from the slash menu right away", async () => {
    vi.mocked(newAgentChatSession).mockResolvedValue(chatSnapshot({ epoch: "epoch-2", items: [] }));
    renderWorkspace();
    emit({ type: "snapshot", snapshot: chatSnapshot() });
    const composer = await screen.findByLabelText("Message");
    await fireEvent.input(composer, { target: { value: "/cl" } });
    await fireEvent.keyDown(composer, { key: "Enter" });
    expect(newAgentChatSession).toHaveBeenCalledTimes(1);
    expect(sendAgentChatMessage).not.toHaveBeenCalled();
  });

  it("lists past sessions on /resume and resumes the one picked", async () => {
    vi.mocked(fetchAgentChatSessions).mockResolvedValue({
      supported: true,
      sessions: [
        { sessionId: "s-now", title: "Current work", updatedAt: new Date().toISOString(), current: true },
        { sessionId: "abcdef1234567", title: null, updatedAt: null, current: false },
      ],
    });
    vi.mocked(resumeAgentChatSession).mockResolvedValue(chatSnapshot({ epoch: "epoch-2" }));
    renderWorkspace();
    emit({ type: "snapshot", snapshot: chatSnapshot() });
    const composer = await screen.findByLabelText("Message");
    await fireEvent.input(composer, { target: { value: "/resume" } });
    await fireEvent.click(screen.getByRole("button", { name: "Send" }));
    const menu = await screen.findByRole("menu", { name: "Resume a session" });
    const current = await within(menu).findByRole("menuitemradio", { name: /Current work/ });
    expect(current).toBeDisabled();
    expect(current).toHaveAttribute("aria-checked", "true");
    const past = within(menu).getByRole("menuitemradio", { name: /abcdef12/ });
    expect(past).toHaveFocus();
    await fireEvent.click(past);
    expect(resumeAgentChatSession).toHaveBeenCalledWith("webmux", "wt-1", "abcdef1234567");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(composer).toHaveValue("");
    expect(sendAgentChatMessage).not.toHaveBeenCalled();
  });

  it("says when the agent cannot list past sessions", async () => {
    vi.mocked(fetchAgentChatSessions).mockResolvedValue({ supported: false, sessions: [] });
    renderWorkspace();
    emit({ type: "snapshot", snapshot: chatSnapshot() });
    const composer = await screen.findByLabelText("Message");
    await fireEvent.input(composer, { target: { value: "/resume" } });
    await fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText("This agent can't list past sessions")).toBeInTheDocument();
  });

  it("sets an advertised option from its chip's menu", async () => {
    vi.mocked(setAgentChatConfigOption).mockResolvedValue(chatSession());
    renderWorkspace();
    emit({ type: "snapshot", snapshot: chatSnapshot() });
    await fireEvent.click(await screen.findByRole("button", { name: "Model: Opus 5.5" }));
    const menu = screen.getByRole("menu", { name: "Model" });
    expect(within(menu).getByRole("menuitemradio", { name: /Opus 5.5/ })).toHaveAttribute("aria-checked", "true");
    expect(within(menu).getByRole("menuitemradio", { name: /Sonnet 5.5/ })).toHaveAttribute("aria-checked", "false");
    await fireEvent.click(within(menu).getByRole("menuitemradio", { name: /Sonnet 5.5/ }));
    expect(setAgentChatConfigOption).toHaveBeenCalledWith("webmux", "wt-1", "model", "sonnet");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("hides the mode and puts the other toggles under More options", async () => {
    vi.mocked(setAgentChatConfigOption).mockResolvedValue(chatSession());
    renderWorkspace();
    const session = chatSession();
    session.configOptions.push({
      type: "boolean",
      id: "fast",
      name: "Fast mode",
      description: null,
      category: "speed",
      currentValue: false,
    });
    emit({ type: "snapshot", snapshot: chatSnapshot({ session }) });
    await fireEvent.click(await screen.findByRole("button", { name: "More options" }));
    expect(screen.queryByRole("button", { name: /^Mode:/ })).not.toBeInTheDocument();
    const menu = screen.getByRole("menu", { name: "More options" });
    const fast = within(menu).getByRole("menuitemradio", { name: /Fast mode/ });
    expect(fast).toHaveAttribute("aria-checked", "false");
    await fireEvent.click(fast);
    expect(setAgentChatConfigOption).toHaveBeenCalledWith("webmux", "wt-1", "fast", true);
  });

  it("stops a running turn with Esc, from the composer or anywhere in the panel", async () => {
    vi.mocked(cancelAgentChatTurn).mockResolvedValue(true);
    renderWorkspace();
    emit({ type: "snapshot", snapshot: chatSnapshot({ session: chatSession({ running: true }) }) });
    await fireEvent.keyDown(await screen.findByLabelText("Message"), { key: "Escape" });
    expect(cancelAgentChatTurn).toHaveBeenCalledTimes(1);
    await fireEvent.keyDown(screen.getByTestId("agent-chat-transcript"), { key: "Escape" });
    expect(cancelAgentChatTurn).toHaveBeenCalledTimes(2);
  });

  it("ignores Esc while no turn runs", async () => {
    renderWorkspace();
    emit({ type: "snapshot", snapshot: chatSnapshot() });
    await fireEvent.keyDown(await screen.findByLabelText("Message"), { key: "Escape" });
    await fireEvent.keyDown(screen.getByTestId("agent-chat-transcript"), { key: "Escape" });
    expect(cancelAgentChatTurn).not.toHaveBeenCalled();
  });

  it("closes an open chip menu with Esc without stopping the turn", async () => {
    renderWorkspace();
    emit({ type: "snapshot", snapshot: chatSnapshot({ session: chatSession({ running: true }) }) });
    await fireEvent.click(await screen.findByRole("button", { name: "Model: Opus 5.5" }));
    const menu = screen.getByRole("menu", { name: "Model" });
    await fireEvent.keyDown(within(menu).getByRole("menuitemradio", { name: /Opus 5.5/ }), { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(cancelAgentChatTurn).not.toHaveBeenCalled();
  });

  it("keeps Esc in the request dock from stopping the turn", async () => {
    renderWorkspace();
    const question = colourQuestion(2);
    emit({
      type: "snapshot",
      snapshot: chatSnapshot({ session: chatSession({ running: true }), items: [question], pending: [question] }),
    });
    const dock = await screen.findByTestId("agent-chat-request-dock");
    await fireEvent.keyDown(within(dock).getByPlaceholderText("Answer (optional)"), { key: "Escape" });
    await fireEvent.keyDown(within(dock).getByRole("radio", { name: /Red/ }), { key: "Escape" });
    await fireEvent.keyDown(within(dock).getByRole("button", { name: "Decline" }), { key: "Escape" });
    expect(cancelAgentChatTurn).not.toHaveBeenCalled();
  });

  it("picks a docked question's options with Ctrl+digit only from inside the chat", async () => {
    renderWorkspace();
    const question = colourQuestion(2);
    emit({ type: "snapshot", snapshot: chatSnapshot({ items: [question], pending: [question] }) });
    const dock = await screen.findByTestId("agent-chat-request-dock");
    const red = within(dock).getByRole("radio", { name: /Red/ });
    await fireEvent.keyDown(document.body, { key: "1", ctrlKey: true });
    expect(red).toHaveAttribute("aria-checked", "false");
    await fireEvent.keyDown(screen.getByLabelText("Message"), { key: "1", ctrlKey: true });
    expect(red).toHaveAttribute("aria-checked", "true");
  });

  it("docks a pending request on the composer, then records it in the transcript once answered", async () => {
    vi.mocked(answerAgentChatPermission).mockResolvedValue();
    renderWorkspace();
    const permission = editPermission(2);
    emit({
      type: "snapshot",
      snapshot: chatSnapshot({
        items: [userMessage(0, "Add mul"), agentMessage(1, "Editing."), permission],
        pending: [permission],
      }),
    });
    const dock = await screen.findByTestId("agent-chat-request-dock");
    expect(within(dock).getByText("Edit math.ts")).toBeInTheDocument();
    expect(within(screen.getByTestId("agent-chat-transcript")).queryByText("Edit math.ts")).not.toBeInTheDocument();
    await fireEvent.click(within(dock).getByRole("button", { name: "Allow" }));
    expect(answerAgentChatPermission).toHaveBeenCalledWith("webmux", "wt-1", "perm:2", "allow");

    emit({ type: "item", item: { ...permission, status: "selected", selectedOptionId: "allow" } });
    await waitFor(() => expect(screen.queryByTestId("agent-chat-request-dock")).not.toBeInTheDocument());
    const transcript = screen.getByTestId("agent-chat-transcript");
    expect(within(transcript).getByText("Allowed")).toBeInTheDocument();
    expect(within(transcript).getByText("Edit math.ts")).toBeInTheDocument();
  });

  it("has no terminal panel without a tmux window, and opens it when panes appear", async () => {
    const { rerender } = renderWorkspace();
    expect(screen.queryByTestId("terminal")).not.toBeInTheDocument();

    await rerender({ worktree: worktree({ mux: "✓", paneCount: 1 }) });
    expect(screen.getByTestId("chat-terminal-panel")).toBeInTheDocument();
    expect(screen.getByTestId("terminal")).toBeInTheDocument();

    await fireEvent.click(screen.getByRole("button", { name: "Hide the terminal" }));
    expect(screen.queryByTestId("terminal")).not.toBeInTheDocument();
    await rerender({ worktree: worktree({ mux: "✓", paneCount: 2 }) });
    expect(screen.queryByTestId("terminal")).not.toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Show the terminal" }));
    expect(screen.getByTestId("terminal")).toBeInTheDocument();

    await rerender({ worktree: worktree({ mux: "", paneCount: 0 }) });
    expect(screen.queryByRole("button", { name: "Show the terminal" })).not.toBeInTheDocument();
    await rerender({ worktree: worktree({ mux: "✓", paneCount: 1 }) });
    await waitFor(() => expect(screen.getByTestId("terminal")).toBeInTheDocument());
  });

  it("puts a Chat tab before the panes on mobile", async () => {
    const onselectpane = vi.fn();
    renderWorkspace({ worktree: worktree({ mux: "✓", paneCount: 2 }), isMobile: true, onselectpane });
    expect(screen.getByRole("button", { name: "Chat" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByTestId("terminal")).not.toBeInTheDocument();

    await fireEvent.click(screen.getByRole("button", { name: "2" }));
    expect(onselectpane).toHaveBeenCalledWith(1);
    expect(screen.getByTestId("terminal")).toHaveTextContent("pane 1");

    await fireEvent.click(screen.getByRole("button", { name: "Chat" }));
    expect(screen.queryByTestId("terminal")).not.toBeInTheDocument();
  });

  it("shows no pane bar on mobile without a tmux window", () => {
    renderWorkspace({ isMobile: true });
    expect(screen.queryByRole("button", { name: "Chat" })).not.toBeInTheDocument();
  });
});
