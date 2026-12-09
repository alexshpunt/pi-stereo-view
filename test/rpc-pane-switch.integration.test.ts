import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const fixture = join(root, "test/fixtures/rpc-pane-switch-pi.js");
let dir: string;
let pane: ChildProcess | undefined;

afterEach(async () => {
  if (pane && pane.exitCode === null && pane.signalCode === null) {
    const closed = once(pane, "exit");
    pane.kill("SIGKILL");
    await closed;
  }
  pane = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

type CoreRecord = { pid: number; parent?: number; terminal: string; state: string; labels: Record<string, string> };

function launch(failure: string, view = "tui") {
  // Keep the copied package inside the repository so it resolves the real dependencies.
  mkdirSync(join(root, ".tmp"), { recursive: true });
  dir = mkdtempSync(join(root, ".tmp", "rpc-switch-"));
  const runtime = join(dir, "src", "rpc-pane-runtime.ts");
  const file = join(dir, "core.json");
  const sessionFile = join(dir, "session with spaces.jsonl");
  const hc = join(dir, "hc.cjs");
  const marker = file + ".tui";
  const args = ["--session", sessionFile, "--no-tools", "--model", "offline/fixture", "--thinking", "off"];
  cpSync(join(root, "src"), join(dir, "src"), { recursive: true });
  cpSync(join(root, "scripts/serve-herdr-rpc-preview.ts"), join(dir, "scripts/serve-herdr-rpc-preview.ts"));
  cpSync(join(root, "herdr/mods/stereo-view"), join(dir, "herdr/mods/stereo-view"), { recursive: true });
  writeFileSync(sessionFile, JSON.stringify({ type: "session", id: "session-1" }) + "\n");
  writeFileSync(hc, `#!${process.execPath}
const fs = require("node:fs");
const path = process.env.CASE_FILE;
const record = JSON.parse(fs.readFileSync(path));
const [operation, terminal, , ...fields] = process.argv.slice(2);
if (terminal !== record.terminal) process.exit(2);
if (operation === "label") {
  for (const field of fields) {
    const i = field.indexOf("=");
    record.labels[field.slice(0, i)] = field.slice(i + 1);
  }
  fs.writeFileSync(path + ".next", JSON.stringify(record));
  fs.renameSync(path + ".next", path);
}
console.log(JSON.stringify(record));
`, { mode: 0o700 });
  const stage = `
import { rmSync, writeFileSync } from "node:fs";
import { stageRpcPane } from ${JSON.stringify(runtime)};
const { CASE_FILE, CASE_FAILURE, HC_TERMINAL_ID } = process.env;
writeFileSync(CASE_FILE, JSON.stringify({ pid: process.pid, terminal: HC_TERMINAL_ID,
  keep: true, state: "live", labels: {} }));
const staged = stageRpcPane(${JSON.stringify({ entry: fixture, args, sessionFile, sessionId: "session-1",
    leafId: null, model: "offline/fixture", thinking: "off" })}, process.cwd(), ${JSON.stringify(hc)}, ${JSON.stringify(view)}, "test-input-fence");
const broker = ${JSON.stringify(join(dir, "scripts/serve-herdr-rpc-preview.ts"))};
if (CASE_FAILURE === "import" || CASE_FAILURE === "legacy-import") rmSync(broker);
if (CASE_FAILURE === "import") {
  rmSync(${JSON.stringify(join(dir, "src/rpc-pane-supervisor.mjs"))}, { force: true });
  rmSync(${JSON.stringify(join(dir, "src/rpc-pane-writer-watchdog.mjs"))}, { force: true });
}
if (CASE_FAILURE === "broker-exit") writeFileSync(broker, "export function serveRpcPane() { process.exit(23); }");
process.once("exit", () => {
  if (CASE_FAILURE === "recovered-return-timeout") {
    return process.execve(process.execPath, staged.recover, process.env);
  }
  if (CASE_FAILURE !== "legacy-import") return staged.start();
  const [, runtime, , file, view] = staged.recover;
  process.execve(process.execPath, [process.execPath, runtime, "broker", file, view], process.env);
});
`;
  pane = spawn(process.execPath, ["--input-type=module", "--eval", stage], {
    cwd: dir, env: { ...process.env, CASE_FILE: file, CASE_FAILURE: failure, HC_TERMINAL_ID: "t9" },
    stdio: ["pipe", "ignore", "pipe"],
  });
  let stderr = "";
  pane.stderr?.on("data", data => { stderr += String(data); });
  const originalPid = pane.pid;
  const readCore = () => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as CoreRecord : undefined;
  async function until<T>(check: () => T | undefined): Promise<T> {
    const deadline = performance.now() + 38_000;
    do {
      if (pane?.exitCode !== null || pane?.signalCode !== null) throw new Error(`The pane exited: ${pane?.exitCode ?? pane?.signalCode}\n${stderr}`);
      const result = check();
      if (result !== undefined) return result;
      await sleep(50);
    } while (performance.now() < deadline);
    throw new Error(`The pane did not switch: ${JSON.stringify(readCore())}\n${stderr}`);
  }
  async function assertTui(expectedArgs = args, mode = "tui") {
    const result = await until(() => existsSync(marker) ? JSON.parse(readFileSync(marker, "utf8")) : undefined);
    expect(result).toEqual({ args: expectedArgs, cwd: dir, pid: originalPid,
      terminal: "t9", view: mode, fence: "test-input-fence" });
    expect(readCore()).toMatchObject({ pid: originalPid, terminal: "t9", state: "live",
      labels: { "herdr.rpc": "" } });
    return readCore()?.labels["herdr.rpc.error"];
  }
  return { args, until, readCore, assertTui };
}

describe.skipIf(process.platform !== "linux")("switching a kept pane between TUI and GUI v2", () => {
  it.each([
    ["import", /broker.*load/i],
    ["legacy-import", /broker.*load/i],
    ["broker-exit", /broker.*23/i],
    ["child", /Pi RPC exited during startup/i],
    ["history", /^Pi RPC could not load the saved session history\. Reopening the saved Pi session in the terminal\.$/],
    ["label", /timed out.*RPC controls/i],
  ] as const)("reopens the original TUI after a %s failure", async (failure, reason) => {
    const current = launch(failure, "gui");
    expect(await current.assertTui()).toMatch(reason);
  });

  it.each([
    ["normal", "tui", ""],
    ["return-crash", "gui", /RPC exited.*24/i],
    ["return-timeout", "tui", /timed out.*return/i],
    ["recovered-return-timeout", "tui", /timed out.*return/i],
  ] as const)(
    "reopens the same TUI with the selected model after %s", async (failure, mode, reason) => {
      const current = launch(failure);
      const route = await current.until(() => {
        const label = current.readCore()?.labels["herdr.rpc"];
        return label ? JSON.parse(label) as { owner: number; socket: string; session: string } : undefined;
      });
      expect(route.owner).toBe(pane?.pid);
      expect(current.readCore()).toMatchObject({
        parent: pane?.pid, recovered: failure === "recovered-return-timeout",
      });
      const socket = createConnection(route.socket);
      try {
        await once(socket, "connect");
        socket.write(JSON.stringify({ op: "subscribe", writable: true }) + "\n");
        socket.write(JSON.stringify({ op: "handoff", rq: 1, mode, draft: false,
          owner: route.owner, session: route.session }) + "\n");
        await expect(once(socket, "data").then(async ([first]) => {
          let output = String(first);
          for await (const chunk of socket) output += String(chunk);
          return output.split("\n").filter(Boolean).map(line => JSON.parse(line)).find(item => item.rq === 1)?.result;
        })).resolves.toEqual({ outcome: "switching" });
      } finally { socket.destroy(); }
      const note = await current.assertTui([...current.args.slice(0, -4), "--model", "offline/new", "--thinking", "low"]);
      if (reason) expect(note).toMatch(reason);
      else expect(note).toBe("");
    });
});
