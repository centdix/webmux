/** Relaunches pi the way `agents.ts` starts a subagent (`process.execPath process.argv[1] ...`), and writes what
 *  that child printed to `PI_ACP_RELAUNCH_FILE`. */
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI): void {
  pi.on("session_start", () => {
    const file = process.env.PI_ACP_RELAUNCH_FILE;
    if (!file) return;
    const child = spawnSync(process.execPath, [process.argv[1] ?? "", "--version"], {
      encoding: "utf8",
      timeout: 20_000,
    });
    writeFileSync(file, `${child.stdout}${child.stderr}`);
  });
}
