import { describe, expect, it } from "bun:test";
import {
  CreateWorktreeRequestSchema,
  NotificationIdParamsSchema,
  CiLogsParamsSchema,
  WorktreeIdParamsSchema,
} from "@webmux/api-contract";
import { z } from "zod";
import { parseParams } from "../api-validation";

describe("parseParams", () => {
  it("validates params as given, since Bun has already decoded them", () => {
    expect(parseParams({ id: "wt:1/a" }, WorktreeIdParamsSchema)).toEqual({ ok: true, data: { id: "wt:1/a" } });
    expect(parseParams({ id: "a%25b" }, WorktreeIdParamsSchema)).toEqual({ ok: true, data: { id: "a%25b" } });
    expect(parseParams({ id: "100%" }, WorktreeIdParamsSchema)).toEqual({ ok: true, data: { id: "100%" } });
  });

  it("parses numeric route params through the shared contract schemas", () => {
    const notification = parseParams({ id: "42" }, NotificationIdParamsSchema);
    const job = parseParams({ jobId: "317" }, CiLogsParamsSchema);

    expect(notification).toEqual({
      ok: true,
      data: { id: 42 },
    });
    expect(job).toEqual({
      ok: true,
      data: { jobId: 317 },
    });
  });

  it("mentions additional validation errors after the first one", async () => {
    const schema = z.object({
      first: z.string(),
      second: z.string(),
    });

    const parsed = parseParams({}, schema);

    expect(parsed.ok).toBe(false);
    if (parsed.ok) throw new Error("Expected validation to fail");

    expect(await parsed.response.json()).toEqual({
      error: "Invalid path parameters: first: Required (and 1 more error)",
    });
  });
});

describe("CreateWorktreeRequestSchema worktreeId", () => {
  it("accepts a UUID and rejects anything else", () => {
    expect(CreateWorktreeRequestSchema.safeParse({ worktreeId: "0c8f7e2a-1b3d-4c5e-9f60-7a8b9c0d1e2f" }).success).toBe(
      true,
    );
    expect(CreateWorktreeRequestSchema.safeParse({ worktreeId: "u-0123456789abcdef" }).success).toBe(false);
    expect(CreateWorktreeRequestSchema.safeParse({ worktreeId: "../escape" }).success).toBe(false);
  });
});
