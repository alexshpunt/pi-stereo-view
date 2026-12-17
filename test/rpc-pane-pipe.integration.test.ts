import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, copyFile, readFile, rm, stat, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { stagedSupervisorSource } from "../src/rpc-pane-runtime.ts";

const pi = process.env.PI_RPC_PIPE_TEST_PI;
const original = process.env.PI_RPC_PIPE_TEST_SESSION;

async function stateAt(path: string, owner: number, session: string) {
  const socket = connect(path);
  const lines = createInterface({ input: socket });
  try {
    await once(socket, "connect");
    socket.write(JSON.stringify({ op: "return-tui", owner, session }) + "\n");
    const line = await lines[Symbol.asyncIterator]().next();
    return line.done ? null : JSON.parse(line.value);
  } finally {
    lines.close();
    socket.destroy();
  }
}

test.skipIf(!pi || !original || process.platform !== "linux")("a real Pi keeps writing when the GUI broker loses its read end", async () => {
  const work = await mkdtemp(join(tmpdir(), "stereo-pipe-contract-"));
  const file = join(work, "copy.jsonl");
  const env = { PATH: process.env.PATH, HOME: work, PI_CODING_AGENT_DIR: join(work, "agent"), PI_OFFLINE: "1" };
  let root: ReturnType<typeof spawn> | undefined;
  let raw: ReturnType<typeof spawn> | undefined;
  try {
    expect(execFileSync(pi!, ["--version"], { env, encoding: "utf8" }).trim()).toBe("1.8.0");
    await copyFile(original!, file);
    expect((await stat(file)).size).toBeGreaterThan(60_000_000);
    const session = JSON.parse((await readFile(file)).subarray(0, 4096).toString().split("\n")[0]).id;
    const cliArgs = ["--mode", "rpc", "--offline", "--no-extensions", "--no-skills", "--no-tools", "--session", file];

    // Positive control: an actual closed read end crashes stock Pi 1.8.0.
    raw = spawn(pi!, cliArgs, { cwd: work, env, stdio: ["pipe", "pipe", "pipe"] });
    const rawEnd = once(raw, "close");
    let stderr = "";
    raw.stderr!.on("data", chunk => { stderr += String(chunk); });
    raw.stdout!.destroy();
    raw.stdin!.write('{"type":"get_state","id":"control"}\n');
    expect((await rawEnd)[0]).toBe(1);
    expect(stderr).toContain("EPIPE");

    // Replace the broker worker, not the supervisor or the Pi process. Start a
    // real full-history RPC write, then exit without acknowledging its first chunk.
    const fault = join(work, "fault.mjs");
    await writeFile(fault, `
export function serveStagedPane(_file, _view, directory, port) {
  port.on("message", message => {
    if (message.type === "pi-spawned") {
      process.stdout.write(JSON.stringify({ child: message.pid, escape: directory + "/e" }) + "\\n");
      port.postMessage({ type: "ready" });
      port.postMessage({ type: "pi-input", chunk: Buffer.from('{"type":"get_entries","id":"large"}\\n') });
    }
    if (message.type === "pi-output") {
      process.stdout.write("worker received the first chunk\\n", () => process.exit(42));
    }
  });
  port.postMessage({ type: "pi-launch", program: ${JSON.stringify(pi)}, args: ${JSON.stringify(cliArgs)}, env: process.env });
}
`);
    const supervisor = stagedSupervisorSource();
    const tui = join(work, "tui.mjs");
    await writeFile(tui, `process.stdout.write("returned to TUI\\n");`);
    root = spawn(process.execPath, ["--input-type=module", "--eval", supervisor, "--", JSON.stringify({
      runtime: pathToFileURL(fault).href, view: "tui", cwd: work, lock: join(work, "session.lock"),
      entry: tui, args: [], hc: "/usr/bin/true", terminal: "isolated", fence: "", sessionId: session,
    })], { cwd: work, env, stdio: ["ignore", "pipe", "pipe"] });
    root.stderr!.resume();
    const rootEnd = once(root, "exit");
    const records = createInterface({ input: root.stdout! })[Symbol.asyncIterator]();
    const record = await records.next();
    if (record.done) throw new Error("The kept pane did not start its Pi");
    const child = JSON.parse(record.value) as { child: number; escape: string };
    expect((await records.next()).value).toBe("worker received the first chunk");
    await sleep(1000);
    expect(() => process.kill(child.child, 0)).not.toThrow();
    expect(await stateAt(child.escape, root.pid!, "wrong-session")).toHaveProperty("error");
    expect(() => process.kill(child.child, 0)).not.toThrow();
    expect(await stateAt(child.escape, root.pid!, session)).toEqual({ outcome: "switching" });
    expect((await records.next()).value).toBe("returned to TUI");
    expect((await rootEnd)[0]).toBe(0);
    expect(() => process.kill(child.child, 0)).toThrow();
  } finally {
    for (const child of [raw, root]) {
      if (child && child.exitCode === null && child.signalCode === null) {
        const stopped = once(child, "exit");
        child.kill("SIGTERM");
        await stopped;
      }
    }
    await rm(work, { recursive: true, force: true });
  }
}, 30_000);
