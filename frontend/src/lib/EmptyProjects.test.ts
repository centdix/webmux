import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT_SETUP_PROMPT } from "@webmux/api-contract";

vi.mock("./clipboard", () => ({ copyToClipboard: vi.fn() }));

import EmptyProjects from "./EmptyProjects.svelte";
import { copyToClipboard } from "./clipboard";

describe("EmptyProjects", () => {
  afterEach(cleanup);

  it("shows the agent setup prompt and copies it", async () => {
    render(EmptyProjects, { props: { onProjectAdded: vi.fn() } });
    expect(screen.getByTestId("agent-setup-prompt")).toHaveTextContent(AGENT_SETUP_PROMPT);

    await fireEvent.click(screen.getByTitle("Copy prompt"));
    expect(copyToClipboard).toHaveBeenCalledWith(AGENT_SETUP_PROMPT);
    expect(screen.getByTitle("Copy prompt")).toHaveTextContent("Copied");
  });
});
