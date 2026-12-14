import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareVersions, findPiPackage, loadPi } from "../src/pi-sdk";
import { PI_CLI } from "./helpers";

/** A fake pi install: `<root>/dist/cli.js`, linked from a `bin/pi` the way package managers link it. */
function fakeInstall(version: string): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-acp-install-"));
  const root = join(dir, "lib", "node_modules", "@earendil-works", "pi-coding-agent");
  mkdirSync(join(root, "dist"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version }));
  writeFileSync(join(root, "dist", "cli.js"), "");
  mkdirSync(join(dir, "bin"));
  symlinkSync(join(root, "dist", "cli.js"), join(dir, "bin", "pi"));
  return join(dir, "bin", "pi");
}

describe("findPiPackage", () => {
  test("follows the binary's link to the package it belongs to", async () => {
    const cli = fakeInstall("1.10.3");
    expect(await findPiPackage(cli)).toEqual({
      root: join(cli, "..", "..", "lib", "node_modules", "@earendil-works", "pi-coding-agent"),
      version: "1.10.3",
    });
  });

  test("refuses a binary outside a pi install", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-acp-other-"));
    writeFileSync(join(dir, "pi"), "");
    expect(findPiPackage(join(dir, "pi"))).rejects.toThrow("is not part of an @earendil-works/pi-coding-agent install");
  });
});

describe("loadPi", () => {
  test("refuses a pi older than the adapter needs", async () => {
    expect(loadPi(fakeInstall("1.9.2"))).rejects.toThrow("pi 1.9.2 is too old for chat: 1.10.0 or newer is required");
  });

  test("loads the installed pi", async () => {
    expect((await loadPi(PI_CLI)).version).toBe("1.10.0");
  });
});

test("compareVersions compares numerically", () => {
  expect(compareVersions("1.10.0", "1.9.9")).toBe(1);
  expect(compareVersions("1.10.0", "1.10.0")).toBe(0);
  expect(compareVersions("0.99.0", "1.10.0")).toBe(-1);
});
