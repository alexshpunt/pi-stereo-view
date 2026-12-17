import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createConnection } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { stagedSupervisorSource } from "../src/rpc-pane-runtime.ts";
import { serveRpcPane, type LivePane } from "../scripts/serve-herdr-rpc-preview.ts";

test("the kept pane records broker stderr and uncaught errors", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pane-diagnostic-integration-"));
  const worker = join(dir, "worker.mjs");
  const log = join(dir, "t42.diagnostic.log");
  await writeFile(worker, `
export function serveStagedPane(_file, _view, _directory, port) {
  console.error('fixture-broker-stderr');
  port.postMessage({ type: 'diagnostic', source: 'renderer-row-paint', message: 'fixture-renderer-error', rowId: 'p:fixture' });
  port.on('message', message => {
    if (message.type === 'pi-closed') throw new Error('fixture-uncaught');
  });
  port.postMessage({ type: 'pi-launch', childId: 'fixture', program: process.execPath,
    args: ['-e', "console.error('fixture-pi-stderr')"], env: process.env, cwd: ${JSON.stringify(dir)} });
}
`);
  const root = spawn(process.execPath, ["--input-type=module", "--eval", stagedSupervisorSource(), "--", JSON.stringify({
    runtime: pathToFileURL(worker).href, file: join(dir, "plan.json"), terminal: "t42", view: "tui", cwd: dir,
    args: [], headless: true, hc: join(dir, "no-core"), lock: join(dir, "session.lock"),
  })], { stdio: ["ignore", "ignore", "pipe"] });
  root.stderr.resume();
  const exited = once(root, "exit");
  try {
    await viWaitForRecords(log);
    const records = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(records).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: "broker-stderr", message: "fixture-broker-stderr" }),
      expect.objectContaining({ source: "pi-stderr", message: "fixture-pi-stderr" }),
      expect.objectContaining({ source: "renderer-row-paint", message: "fixture-renderer-error", rowId: "p:fixture" }),
      expect.objectContaining({ source: "broker-uncaught", message: expect.stringContaining("fixture-uncaught") }),
    ]));
  } finally {
    if (root.exitCode === null && root.signalCode === null) root.kill("SIGTERM");
    await exited;
    await rm(dir, { recursive: true, force: true });
  }
});

test("the live broker accepts bounded diagnostic events without recording unrelated fields", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pane-diagnostic-route-"));
  const events: { context: string; message: string; rowId?: string }[] = [];
  const live: LivePane = {
    directory: dir,
    identity: { sessionId: "fixture", sessionFile: join(dir, "session"), leafId: null, model: "fixture", thinking: "off" },
    sessionBoundary: { dev: 0, ino: 0, size: 0 },
    launch: { program: process.execPath, args: ["-e", "setTimeout(() => process.exit(17), 1000)"], env: process.env },
    startupPhase() {}, startupProgress() {},
    diagnostic(context, message, rowId) { events.push({ context, message, rowId }); },
    async start(socket) {
      const client = createConnection(socket);
      await once(client, "connect");
      const requests = [
        { op: "diagnostic", context: "invalid", message: "not logged" },
        { op: "diagnostic", context: "relay-ready", message: "private-content", rowId: "private-content" },
        ...Array.from({ length: 12 }, () => ({ op: "diagnostic", context: "row-paint", message: "fixture-error",
          rowId: "p:fixture", text: "prompt-must-not-be-logged" })),
      ];
      client.end(requests.map(request => JSON.stringify(request)).join("\n") + "\n");
    },
    async ready() {}, status() {}, exit() {}, stop() {},
  };
  try {
    await expect(serveRpcPane([], live)).rejects.toThrow();
    expect(events).toHaveLength(10);
    expect(events.filter(event => event.context === "row-paint")).toHaveLength(9);
    expect(events).toContainEqual({ context: "relay-ready", message: "ready received", rowId: undefined });
    expect(JSON.stringify(events)).not.toContain("private-content");
    expect(JSON.stringify(events)).not.toContain("prompt-must-not-be-logged");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
async function viWaitForRecords(log: string) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const text = await readFile(log, "utf8").catch(() => "");
    if (text.includes("fixture-uncaught")) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error("Diagnostic records did not arrive");
}
