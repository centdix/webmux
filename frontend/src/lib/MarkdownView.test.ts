// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";

import MarkdownView from "./MarkdownView.svelte";
import { ARTIFACT_LINK_HANDLER, type ArtifactLinkHandler } from "./artifact-link-context";

const ARTIFACT_URL = `${window.location.origin}/?artifact=a1#proj/feature`;

function renderView(source: string, handler?: ArtifactLinkHandler): void {
  render(MarkdownView, {
    props: { source },
    context: new Map<symbol, ArtifactLinkHandler>(handler ? [[ARTIFACT_LINK_HANDLER, handler]] : []),
  });
}

function click(name: string, init: MouseEventInit = {}): MouseEvent {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init });
  screen.getByRole("link", { name }).dispatchEvent(event);
  return event;
}

describe("MarkdownView links", () => {
  afterEach(cleanup);

  it("opens an artifact link in the viewer instead of a new window", () => {
    const handler = vi.fn();
    renderView(`See [the plan](${ARTIFACT_URL})`, handler);

    const event = click("the plan");

    expect(event.defaultPrevented).toBe(true);
    expect(handler).toHaveBeenCalledWith({ project: "proj", branch: "feature", artifactId: "a1" });
  });

  it("handles a bare artifact URL autolinked from the agent's reply", () => {
    const handler = vi.fn();
    renderView(`Plan: ${ARTIFACT_URL}`, handler);

    const event = click(ARTIFACT_URL);

    expect(event.defaultPrevented).toBe(true);
    expect(handler).toHaveBeenCalledOnce();
  });

  it("leaves external links to open in a new tab", () => {
    const handler = vi.fn();
    renderView("[docs](https://example.com/docs)", handler);

    const event = click("docs");

    expect(event.defaultPrevented).toBe(false);
    expect(handler).not.toHaveBeenCalled();
    expect(screen.getByRole("link", { name: "docs" }).getAttribute("target")).toBe("_blank");
  });

  it("lets a modified click open the artifact link in a new tab", () => {
    const handler = vi.fn();
    renderView(`[the plan](${ARTIFACT_URL})`, handler);

    const event = click("the plan", { ctrlKey: true });

    expect(event.defaultPrevented).toBe(false);
    expect(handler).not.toHaveBeenCalled();
  });

  it("keeps the default behavior without a handler", () => {
    renderView(`[the plan](${ARTIFACT_URL})`);

    expect(click("the plan").defaultPrevented).toBe(false);
  });
});
