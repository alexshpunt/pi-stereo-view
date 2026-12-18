import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Test-only ordering delay after the orchestration label starts, before Teleport validates its destination. */
export default function teleportStartupDelay(pi: ExtensionAPI): void {
  pi.on("session_start", async () => {
    const target = process.cwd() === join(process.env.HOME!, "target") && !!process.env.PI_HERDR_TELEPORT_RECORD;
    if (target && existsSync(join(process.env.HOME!, "abort-target"))) await new Promise(resolve => setTimeout(resolve, 2_000));
  });
}
