import { describe, expect, it } from "bun:test";
import { dirname, join } from "node:path";
import { sanitizeFilename } from "../routes/upload-routes";

describe("sanitizeFilename", () => {
  it("keeps only the base name, after either separator", () => {
    expect(sanitizeFilename("../x")).toBe("x");
    expect(sanitizeFilename("a\\b")).toBe("b");
    expect(sanitizeFilename("../../etc/passwd")).toBe("passwd");
  });

  it("replaces characters outside [a-zA-Z0-9._-]", () => {
    expect(sanitizeFilename("my shot (1).png")).toBe("my_shot__1_.png");
  });

  it("falls back to `upload` for an empty name", () => {
    expect(sanitizeFilename("")).toBe("upload");
    expect(sanitizeFilename("dir/")).toBe("upload");
  });

  it("never yields a path that leaves the upload dir once timestamp-prefixed", () => {
    // `..` survives sanitizing; the `<timestamp>_` prefix is what keeps it a plain file name.
    expect(sanitizeFilename("..")).toBe("..");
    const uploadDir = "/tmp/webmux-uploads/wt";
    for (const name of ["..", "../x", "a\\b", "", "../..", "/", "x/.."]) {
      expect(dirname(join(uploadDir, `1_${sanitizeFilename(name)}`))).toBe(uploadDir);
    }
  });
});
