import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findPiPackageRoot, loadPi } from "../src/pi-sdk";
import { PI_CLI } from "./helpers";

describe("findPiPackageRoot", () => {
  test("follows the binary's link to the package it belongs to", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-acp-install-"));
    const root = join(dir, "lib", "node_modules", "@earendil-works", "pi-coding-agent");
    mkdirSync(join(root, "dist"), { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent" }));
    writeFileSync(join(root, "dist", "cli.js"), "");
    mkdirSync(join(dir, "bin"));
    symlinkSync(join(root, "dist", "cli.js"), join(dir, "bin", "pi"));
    expect(await findPiPackageRoot(join(dir, "bin", "pi"))).toBe(root);
  });

  test("refuses a binary outside a pi install", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-acp-other-"));
    writeFileSync(join(dir, "pi"), "");
    await expect(findPiPackageRoot(join(dir, "pi"))).rejects.toThrow(
      "is not part of an @earendil-works/pi-coding-agent install",
    );
  });
});

test("loadPi loads the installed pi", async () => {
  expect(typeof (await loadPi(PI_CLI)).openSession).toBe("function");
});
