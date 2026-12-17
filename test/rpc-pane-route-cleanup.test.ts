import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "vitest";
import { serveRpcPane, type LivePane } from "../scripts/serve-herdr-rpc-preview.ts";

// White-box cleanup test: the Pi process is real; the route publication failure is injected.
test("an injected route publication failure interrupts a real Pi still starting", async () => {
  const directory = mkdtempSync(join(tmpdir(), "rpc-route-failure-"));
  const marker = join(directory, "started");
  const extension = join(directory, "slow.ts");
  writeFileSync(extension, `import { writeFileSync } from 'node:fs'; export default pi => pi.on('session_start', async () => { writeFileSync(${JSON.stringify(marker)}, 'started'); await new Promise(resolve => setTimeout(resolve, 70000)); });`);
  let child: ChildProcess | undefined;
  let markerSeen = false;
  const live: LivePane = {
    directory,
    identity: { sessionId: "fixture", sessionFile: join(directory, "session"), leafId: null, model: "fixture", thinking: "off" },
    sessionBoundary: { dev: 0, ino: 0, size: 0 },
    launch: { program: resolve("node_modules/.bin/pi"), args: ["--mode", "rpc", "--offline", "-ne", "-ns", "-np", "-e", extension],
      env: { ...process.env, HOME: directory, PI_CODING_AGENT_DIR: directory } },
    spawn: (program, args, env) => {
      child = spawn(program, args, { env, stdio: ["pipe", "pipe", "ignore"] });
      return child as never;
    },
    startupPhase() {}, startupProgress() {},
    async start() {
      const deadline = Date.now() + 10_000;
      while (!existsSync(marker) && Date.now() < deadline) await sleep(20);
      markerSeen = existsSync(marker);
      if (!markerSeen) throw new Error("Pi did not reach the slow hook");
      throw new Error("Core rejected the route label");
    },
    async ready() {}, status() {}, exit() {}, stop() {},
  };
  const operation = serveRpcPane([], live);
  try {
    const result = await Promise.race([operation.then(() => "success", error => error.message as string), sleep(15_000, undefined, { ref: false }).then(() => "timeout")]);
    expect(markerSeen).toBe(true);
    expect(result).not.toBe("timeout");
    expect(result).toMatch(/connect.*Herdr|route/i);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await operation.catch(() => {});
    rmSync(directory, { recursive: true, force: true });
  }
}, 25_000);
