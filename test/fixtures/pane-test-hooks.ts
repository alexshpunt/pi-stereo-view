import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Real-Pi test hooks for fault injection and observation; Pi, Core, and the model stream stay real. */
export default function paneTestHooks(pi: ExtensionAPI): void {
  if (process.env.PI_CODING_AGENT_DIR) {
    const directory = join(process.env.PI_CODING_AGENT_DIR, "pane-test-argv");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(join(directory, `argv-${process.pid}.json`), JSON.stringify(process.argv));
  }
  const delay = Number(process.env.PANE_TEST_STARTUP_DELAY_MS ?? 0);
  if (delay > 0) pi.on("session_start", async () => { await sleep(delay); });
  const exitAtStartup = process.env.PANE_TEST_EXIT_AT_STARTUP;
  if (exitAtStartup) pi.on("session_start", () => { process.exit(Number(exitAtStartup)); });
  const exitOnShutdown = process.env.PANE_TEST_EXIT_ON_SHUTDOWN;
  if (exitOnShutdown) pi.on("session_shutdown", () => { process.exit(Number(exitOnShutdown)); });
  if (process.env.PANE_TEST_HANG_ON_SHUTDOWN === "1") {
    pi.on("session_shutdown", () => new Promise<void>(() => {}));
  }
  if (process.env.PI_CODING_AGENT_DIR) {
    pi.on("model_select", event => {
      appendFileSync(join(process.env.PI_CODING_AGENT_DIR!, "pane-model-select.log"),
        JSON.stringify({ provider: event.model?.provider, id: event.model?.id, source: event.source }) + "\n");
    });
  }
  pi.on("input", async event => {
    if (event.text === "reject-me") {
      delete process.env.PANE_TEST_ABSENT_API_KEY;
      try { pi.unregisterProvider("authless"); } catch { /* Only this fault prompt needs it. */ }
      await sleep(500);
    }
  });
  const observer = process.env.PANE_TEST_OBSERVER_FILE
    ?? (process.env.PANE_TEST_OBSERVE === "1" && process.env.PI_CODING_AGENT_DIR
      ? join(process.env.PI_CODING_AGENT_DIR, "pane-input-observer.jsonl") : undefined);
  if (observer) {
    pi.on("input", event => {
      appendFileSync(observer, JSON.stringify({ text: event.text, source: event.source,
        streamingBehavior: event.streamingBehavior }) + "\n");
    });
  }
}
