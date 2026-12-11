import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function startupModeProbe(pi: ExtensionAPI): void {
  pi.on("session_start", async (_event, ctx) => {
    await writeFile(path.join(ctx.cwd, "startup-mode.json"), JSON.stringify({ mode: ctx.mode }));
  });
}
