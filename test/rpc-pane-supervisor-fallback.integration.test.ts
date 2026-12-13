import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { stagedSupervisorSource } from "../src/rpc-pane-runtime.ts";

// PI_STEREO_TEST_PI points at the registry Pi under test; resolve the symlink because the
// supervisor executes its entry with Node rather than invoking a shell command.
async function piEntry(): Promise<string> {
  const command = process.env.PI_STEREO_TEST_PI ?? "pi";
  const candidates = command.includes("/") ? [resolve(command)] : (process.env.PATH ?? "").split(delimiter).map(dir => join(dir, command));
  for (const candidate of candidates) {
    try { await access(candidate, constants.X_OK); return await realpath(candidate); } catch { /* Try the next PATH entry. */ }
  }
  throw new Error(`Pi executable not found: ${command}`);
}

async function waitForResponses(root: ChildProcessWithoutNullStreams, output: () => string, errors: () => string) {
  root.stdin.write('{"id":"state","type":"get_state"}\n{"id":"commands","type":"get_commands"}\n');
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    const lines = output().split("\n");
    lines.pop(); // The last line may still be arriving on the pipe.
    const messages = lines.filter(Boolean).map(line => JSON.parse(line));
    const state = messages.find(message => message.id === "state");
    const commands = messages.find(message => message.id === "commands");
    if (state && commands) return { state, commands };
    if (root.exitCode !== null || root.signalCode !== null) throw new Error(`Pi exited before RPC became ready: ${errors()}\n${output()}`);
    await sleep(50);
  }
  throw new Error(`Pi RPC did not become ready: ${errors()}\n${output()}`);
}

async function waitForExit(root: ChildProcessWithoutNullStreams) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25_000);
  try { return await once(root, "close", { signal: controller.signal }); }
  finally { clearTimeout(timer); }
}

async function stop(root: ChildProcessWithoutNullStreams) {
  if (root.exitCode === null && root.signalCode === null) {
    const closed = once(root, "close");
    root.kill("SIGKILL");
    await closed;
  }
}

test.skipIf(process.platform !== "linux")("supervisor fails closed when a teleport link was persisted before the broker failed", async () => {
  const work = await mkdtemp(join(tmpdir(), "rpc-fallback-"));
  const runtime = join(work, "worker.mjs");
  const planFile = join(work, "plan.json");
  const entry = await piEntry();
  const lock = join(work, "session.lock");
  const plan = { version: 2, terminal: "fixture", entry, cwd: work, sessionFile: join(work, "session"),
    hc: "/usr/bin/true", lock, args: [] };
  await writeFile(planFile, JSON.stringify(plan), { mode: 0o600 });
  await writeFile(runtime, `
import { writeFileSync } from 'node:fs';
export function serveStagedPane(file, _view, _directory, port) {
  writeFileSync(file, JSON.stringify({ ...${JSON.stringify(plan)}, teleport: '/tmp/operation' }), { mode: 0o600 });
  port.postMessage({ type: 'failed', reason: 'Broker failed after persisting Teleport.' });
}
`);
  const root = spawn(process.execPath, ["--input-type=module", "--eval", stagedSupervisorSource(), "--", JSON.stringify({
    runtime: pathToFileURL(runtime).href, file: planFile, ...plan, sessionId: "fixture",
  })], { stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  let err = "";
  root.stdout.on("data", chunk => { out += String(chunk); });
  root.stderr.on("data", chunk => { err += String(chunk); });
  try {
    const [code] = await waitForExit(root);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err).not.toBe("");
  } finally {
    await stop(root);
    await rm(work, { recursive: true, force: true });
  }
}, 35_000);

test.skipIf(process.platform !== "linux").each([
  { state: "committed", planSide: "target", marker: "active", expected: "target" },
  { state: "committed", planSide: "target", marker: "active", expected: "target", returnThinking: "high" },
  { state: "committed", planSide: "target", marker: "missing", expected: null },
  { state: "committed", planSide: "target", marker: "other-branch", expected: null },
  { state: "failed", planSide: "source", marker: "active", expected: "source" },
  { state: "failed", planSide: "source", marker: "missing", expected: null },
  { state: "failed", planSide: "source", marker: "other-branch", expected: null },
  { state: "failed", planSide: "source", marker: "other-operation", expected: null },
  { state: "prepared", planSide: "target", expected: null },
  { state: "committed", planSide: "source", expected: null },
  { state: "failed", planSide: "target", expected: null },
])("reconciles persisted $state operation with $planSide plan ($marker, thinking $returnThinking)", async ({ state, planSide, expected, marker, returnThinking }) => {
  const work = await mkdtemp(join(tmpdir(), "rpc-settled-"));
  const runtime = join(work, "worker.mjs");
  const planFile = join(work, "plan.json");
  const recordFile = join(work, "operation.json");
  const entry = await piEntry();
  const source = { cwd: join(work, "source"), session: join(work, "source.jsonl") };
  const target = { cwd: join(work, "target"), session: join(work, "target.jsonl") };
  await mkdir(source.cwd);
  await mkdir(target.cwd);
  const provider = join(work, "provider.ts");
  // No network access or model response is needed to inspect the resumed session.
  await writeFile(provider, `import { createFauxCore } from '@earendil-works/pi-ai';
  export default function(pi) {
    const faux = createFauxCore({});
    pi.registerProvider('faux', { baseUrl: 'http://localhost:0', apiKey: 'test', api: faux.api,
      models: faux.models.map(model => ({ ...model, reasoning: true })), streamSimple: faux.streamSimple });
  }`);
  const extraArgs = ["--mode", "rpc", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes",
    "-e", fileURLToPath(new URL("../src/index.ts", import.meta.url)), "-e", provider, "--provider", "faux", "--model", "faux-1", "--thinking", "low"];
  const location = planSide === "target" ? target : source;
  const launch = { version: 2, terminal: "fixture", entry, cwd: source.cwd, sessionFile: source.session,
    hc: "/usr/bin/true", lock: join(work, "session.lock"), fence: "fixture", sessionId: "fixture", args: ["--session", source.session, ...extraArgs] };
  const plan = { ...launch, cwd: location.cwd, sessionFile: location.session, args: ["--session", location.session, ...extraArgs], teleport: recordFile };
  const record = { version: 1, id: "10f0e2ba-b544-4ea9-bfb6-0d1b84a1608e", state, source, target };
  await writeFile(planFile, JSON.stringify(launch), { mode: 0o600 });
  await writeFile(recordFile, JSON.stringify(record), { mode: 0o600 });
  const timestamp = new Date().toISOString();
  const message = (id: string, parentId: string | null) => ({ type: "message", id, parentId, timestamp,
    message: { role: "user", content: [{ type: "text", text: id }], timestamp: Date.now() } });
  const entries: object[] = [{ type: "session", id: "fixture", version: 3, timestamp, cwd: location.cwd }, message("root", null)];
  if (marker && marker !== "missing") {
    entries.push({ type: "custom_message", id: "failure", parentId: "root", timestamp,
      customType: state === "committed" ? "pi-agent-teleport-continuation" : "pi-agent-teleport-failure",
      content: "Teleport settled", display: true, details: { brokerOperationId: marker === "other-operation" ? "another" : record.id } });
    entries.push(message("leaf", marker === "other-branch" ? "root" : "failure"));
  }
  await writeFile(state === "committed" ? target.session : source.session,
    entries.map(entry => JSON.stringify(entry)).join("\n") + "\n", { mode: 0o600 });
  await writeFile(runtime, `
import { writeFileSync } from 'node:fs';
export function serveStagedPane(file, _view, _directory, port) {
  writeFileSync(file, JSON.stringify(${JSON.stringify(plan)}), { mode: 0o600 });
  ${returnThinking ? `port.postMessage({ type: 'returning', args: ${JSON.stringify([...plan.args.slice(0,-1), returnThinking])} });
  port.postMessage({ type: 'exit', mode: 'tui', args: ${JSON.stringify([...plan.args.slice(0,-1), returnThinking])} });` : `port.postMessage({ type: 'failed', reason: 'Broker failed before the fallback notice.' });`}
}
`);
  const root = spawn(process.execPath, ["--input-type=module", "--eval", stagedSupervisorSource(), "--", JSON.stringify({
    runtime: pathToFileURL(runtime).href, file: planFile, ...launch,
  })], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, HOME: work, PI_CODING_AGENT_DIR: join(work, "agent"), PI_OFFLINE: "1" } });
  let out = "";
  let err = "";
  root.stdout.on("data", chunk => { out += String(chunk); });
  root.stderr.on("data", chunk => { err += String(chunk); });
  try {
    if (expected) {
      const chosen = expected === "target" ? target : source;
      const { state: response, commands } = await waitForResponses(root, () => out, () => err);
      expect(response.success).toBe(true);
      expect(response.data.sessionFile).toBe(chosen.session);
      expect(response.data.sessionId).toBe("fixture");
      if (returnThinking) expect(response.data.thinkingLevel).toBe(returnThinking);
      expect(commands.success).toBe(true);
      expect(commands.data.commands).toEqual(expect.arrayContaining([expect.objectContaining({ name: "stereo-view" })]));
      expect(await readlink(`/proc/${root.pid}/cwd`)).toBe(chosen.cwd);
    } else {
      const [code] = await waitForExit(root);
      expect(code).toBe(1);
      expect(out).toBe("");
    }
  } finally {
    await stop(root);
    await rm(work, { recursive: true, force: true });
  }
}, 35_000);
