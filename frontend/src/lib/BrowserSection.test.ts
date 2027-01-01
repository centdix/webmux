import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import BrowserSection from "./BrowserSection.svelte";
import type { BrowserStatus } from "./types";

vi.mock("./api", () => ({ fetchBrowser: vi.fn(), disconnectBrowser: vi.fn() }));

import { disconnectBrowser, fetchBrowser } from "./api";

const CONNECTED: BrowserStatus = {
  state: "connected",
  browser: { name: "Chrome 159", extensionVersion: "1.2.0", origin: "http://devbox:5111" },
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});

it("shows a browser that connects while open, until it is disconnected", async () => {
  vi.mocked(fetchBrowser).mockResolvedValue({ state: "disconnected" });
  const { unmount } = render(BrowserSection);
  await vi.advanceTimersByTimeAsync(0);
  expect(screen.getByRole("link", { name: "Download extension" })).toBeInTheDocument();

  vi.mocked(fetchBrowser).mockResolvedValue(CONNECTED);
  await vi.advanceTimersByTimeAsync(5000);
  expect(screen.getByText(/Chrome 159.*1\.2\.0/)).toBeInTheDocument();
  expect(screen.getByText(/http:\/\/devbox:5111/)).toBeInTheDocument();

  vi.mocked(disconnectBrowser).mockRejectedValueOnce(new Error("server is down"));
  await fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
  await vi.advanceTimersByTimeAsync(0);
  expect(screen.getByRole("alert")).toHaveTextContent("server is down");

  vi.mocked(disconnectBrowser).mockResolvedValue();
  await fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
  await vi.advanceTimersByTimeAsync(0);
  expect(screen.getByRole("link", { name: "Download extension" })).toBeInTheDocument();

  unmount();
  vi.mocked(fetchBrowser).mockClear();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(fetchBrowser).not.toHaveBeenCalled();
});
