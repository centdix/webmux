import { describe, expect, it } from "bun:test";
import { dirname } from "node:path";
import { sanitizeFilename, uploadDestPath } from "../routes/upload-routes";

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
});

describe("uploadDestPath", () => {
  const uploadDir = "/tmp/webmux-uploads/wt";

  it("never yields a path that leaves the upload dir", () => {
    // `..` survives sanitizing; the `<prefix>_` is what keeps it a plain file name.
    expect(sanitizeFilename("..")).toBe("..");
    for (const name of ["..", "../x", "a\\b", "", "../..", "/", "x/.."]) {
      expect(dirname(uploadDestPath(uploadDir, name))).toBe(uploadDir);
    }
  });

  it("keeps the sanitized name at the end of the file name", () => {
    expect(uploadDestPath(uploadDir, "my shot.png").endsWith("_my_shot.png")).toBe(true);
  });

  it("gives every upload of the same name its own path", () => {
    const paths = Array.from({ length: 100 }, () => uploadDestPath(uploadDir, "shot.png"));

    expect(new Set(paths).size).toBe(paths.length);
  });
});
