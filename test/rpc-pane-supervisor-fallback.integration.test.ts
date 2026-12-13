import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";

test("supervisor fails closed when a teleport link was persisted before the broker failed", async () => {
  const work = await mkdtemp(join(tmpdir(), "rpc-fallback-"));
  const runtime = join(work, "worker.mjs");
  const planFile = join(work, "plan.json");
  const entry = join(work, "tui.mjs");
  const lock = join(work, "session.lock");
  const plan = { version: 2, terminal: "fixture", entry, cwd: work, sessionFile: join(work, "session"),
    hc: "/usr/bin/true", lock, args: [] };
  const supervisor = (await Promise.all([
    readFile(new URL("../src/rpc-pane-writer-watchdog.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/rpc-pane-supervisor.mjs", import.meta.url), "utf8"),
  ])).join("\n");
  await writeFile(planFile, JSON.stringify(plan), { mode: 0o600 });
  await writeFile(entry, `process.stdout.write('STALE REOPEN\\n');`);
  await writeFile(runtime, `
import { writeFileSync } from 'node:fs';
export function serveStagedPane(file, _view, _directory, port) {
  writeFileSync(file, JSON.stringify({ ...${JSON.stringify(plan)}, teleport: '/tmp/operation' }), { mode: 0o600 });
  port.postMessage({ type: 'failed', reason: 'Broker failed after persisting Teleport.' });
}
`);
  const root = spawn(process.execPath, ["--input-type=module", "--eval", supervisor, "--", JSON.stringify({
    runtime: pathToFileURL(runtime).href, file: planFile, ...plan, sessionId: "fixture",
  })], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  root.stdout.on("data", chunk => { out += String(chunk); });
  root.stderr.on("data", chunk => { err += String(chunk); });
  try {
    const [code] = await once(root, "close");
    expect(code).toBe(1);
    expect(out).not.toContain("STALE REOPEN");
    expect(err).toContain("Inspect the recovery plan");
  } finally {
    if (root.exitCode === null && root.signalCode === null) root.kill("SIGKILL");
    await rm(work, { recursive: true, force: true });
  }
}, 10_000);
test.each([
  { state: "committed", planSide: "target", marker: "active", expected: "target" },
  { state: "committed", planSide: "target", marker: "missing", expected: null },
  { state: "committed", planSide: "target", marker: "other-branch", expected: null },
  { state: "failed", planSide: "source", marker: "active", expected: "source" },
  { state: "failed", planSide: "source", marker: "missing", expected: null },
  { state: "failed", planSide: "source", marker: "other-branch", expected: null },
  { state: "failed", planSide: "source", marker: "other-operation", expected: null },
  { state: "prepared", planSide: "target", expected: null },
  { state: "committed", planSide: "source", expected: null },
  { state: "failed", planSide: "target", expected: null },
])("reconciles persisted $state operation with $planSide plan ($marker)", async ({ state, planSide, expected, marker }) => {
  const work = await mkdtemp(join(tmpdir(), "rpc-settled-"));
  const runtime = join(work, "worker.mjs");
  const planFile = join(work, "plan.json");
  const recordFile = join(work, "operation.json");
  const entry = join(work, "tui.mjs");
  const source = { cwd: work, session: join(work, "source.jsonl") };
  const target = { cwd: tmpdir(), session: join(work, "target.jsonl") };
  const location = planSide === "target" ? target : source;
  const launch = { version: 2, terminal: "fixture", entry, cwd: source.cwd, sessionFile: source.session,
    hc: "/usr/bin/true", lock: join(work, "session.lock"), fence: "fixture", sessionId: "fixture", args: ["--session", source.session] };
  const plan = { ...launch, cwd: location.cwd, sessionFile: location.session, args: ["--session", location.session], teleport: recordFile };
  const record = { version: 1, id: "10f0e2ba-b544-4ea9-bfb6-0d1b84a1608e", state, source, target };
  const supervisor = (await Promise.all([
    readFile(new URL("../src/rpc-pane-writer-watchdog.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/rpc-pane-supervisor.mjs", import.meta.url), "utf8"),
  ])).join("\n");
  await writeFile(planFile, JSON.stringify(launch), { mode: 0o600 });
  await writeFile(recordFile, JSON.stringify(record), { mode: 0o600 });
  const entries: object[] = [{ type: "session", id: "fixture", version: 3 },
    { type: "message", id: "root", parentId: null }];
  if (marker && marker !== "missing") {
    entries.push({ type: "custom_message", id: "failure", parentId: "root",
      customType: state === "committed" ? "pi-agent-teleport-continuation" : "pi-agent-teleport-failure",
      details: { brokerOperationId: marker === "other-operation" ? "another" : record.id } });
    entries.push({ type: "message", id: "leaf", parentId: marker === "other-branch" ? "root" : "failure" });
  }
  await writeFile(state === "committed" ? target.session : source.session,
    entries.map(entry => JSON.stringify(entry)).join("\n") + "\n", { mode: 0o600 });
  await writeFile(entry, `process.stdout.write(JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }));`);
  await writeFile(runtime, `
import { writeFileSync } from 'node:fs';
export function serveStagedPane(file, _view, _directory, port) {
  writeFileSync(file, JSON.stringify(${JSON.stringify(plan)}), { mode: 0o600 });
  port.postMessage({ type: 'failed', reason: 'Broker failed before the fallback notice.' });
}
`);
  const root = spawn(process.execPath, ["--input-type=module", "--eval", supervisor, "--", JSON.stringify({
    runtime: pathToFileURL(runtime).href, file: planFile, ...launch,
  })], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  root.stdout.on("data", chunk => { out += String(chunk); });
  root.stderr.resume();
  try {
    const [code] = await once(root, "close");
    if (expected) {
      const chosen = expected === "target" ? target : source;
      expect(code).toBe(0);
      expect(JSON.parse(out)).toEqual({ cwd: chosen.cwd, args: ["--session", chosen.session] });
    } else {
      expect(code).toBe(1);
      expect(out).toBe("");
    }
  } finally {
    if (root.exitCode === null && root.signalCode === null) root.kill("SIGKILL");
    await rm(work, { recursive: true, force: true });
  }
}, 10_000);
