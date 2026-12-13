import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { stagedSupervisorSource } from "../src/rpc-pane-runtime.ts";

// The repository's development dependency may be older than the installed Pi.
// This integration test must exercise the actual Pi selected by the test runner.
const pi = process.env.PI_STEREO_TEST_PI;

test.skipIf(!pi)("supervisor restarts a real Pi in the requested cwd and ignores stale control messages", async () => {
  const work = await mkdtemp(join(tmpdir(), "rpc-restart-"));
  const first = join(work, "first");
  const second = join(work, "second");
  const agentDir = join(work, "agent");
  const runtime = join(work, "worker.mjs");
  const provider = join(work, "faux-provider.ts");
  await Promise.all([mkdir(first), mkdir(second), mkdir(agentDir)]);
  await writeFile(provider, `
import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai";
export default function (pi) {
  const faux = createFauxCore({});
  faux.setResponses([() => fauxAssistantMessage(process.cwd())]);
  pi.registerProvider("faux", {
    name: "Faux test provider", baseUrl: "http://localhost:0", apiKey: "test",
    api: faux.api, models: faux.models, streamSimple: faux.streamSimple,
  });
}
`);
  await writeFile(runtime, `
export function serveStagedPane(_file, _view, _directory, port) {
  let id = 'first';
  let buffer = '';
  const results = [];
  const input = (childId, value) => port.postMessage({ type: 'pi-input', childId, chunk: JSON.stringify(value) + '\\n' });
  const start = cwd => port.postMessage({ type: 'pi-launch', childId: id, program: ${JSON.stringify(pi)},
    args: ['--mode', 'rpc', '--no-session', '--model', 'faux/faux-1', '-e', ${JSON.stringify(resolve("src/index.ts"))}, '-e', ${JSON.stringify(provider)}],
    env: { ...process.env, PI_CODING_AGENT_DIR: ${JSON.stringify(agentDir)}, PI_OFFLINE: '1' }, cwd });
  port.on('message', message => {
    if (message.childId === 'overlap') {
      if (message.type === 'pi-error') results.push('overlap rejected');
      return;
    }
    if (message.type === 'pi-spawned') {
      if (id === 'second') port.postMessage({ type: 'pi-kill', childId: 'first', signal: 'SIGKILL' });
      input(id, { id: 'commands', type: 'get_commands' });
    }
    if (message.type === 'pi-output') {
      buffer += Buffer.from(message.chunk).toString();
      port.postMessage({ type: 'pi-drained', childId: message.childId });
      let newline;
      while ((newline = buffer.indexOf('\\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (event.type === 'response' && event.id === 'commands') {
          results.push({ child: id, stereo: event.success && event.data.commands.some(command => command.name === 'stereo-view') });
          input(id, { id: 'prompt', type: 'prompt', message: 'Report the working directory.' });
        }
        if (event.type === 'response' && event.id === 'prompt' && !event.success) {
          results.push({ child: id, error: event.error });
          port.postMessage({ type: 'pi-end', childId: id });
        }
        if (event.type === 'agent_end') {
          results.push({ child: id, messages: event.messages });
          port.postMessage({ type: 'pi-end', childId: id });
        }
      }
    }
    if (message.type === 'pi-error') results.push({ child: id, error: message.error });
    if (message.type === 'pi-closed') {
      results.push({ child: id, code: message.code, signal: message.signal });
      if (id === 'first') { id = 'second'; buffer = ''; start(${JSON.stringify(second)}); }
      else process.stdout.write(JSON.stringify(results) + '\\n');
    }
  });
  port.postMessage({ type: 'ready' });
  start(${JSON.stringify(first)});
  port.postMessage({ type: 'pi-launch', childId: 'overlap', program: ${JSON.stringify(pi)}, args: [], env: process.env });
}
`);
  const root = spawn(process.execPath, ["--input-type=module", "--eval", stagedSupervisorSource(), "--", JSON.stringify({
    runtime: pathToFileURL(runtime).href, view: "tui", cwd: work, args: [], headless: true,
    hc: join(work, "no-core"), terminal: "fixture", lock: join(work, "session.lock"),
  })], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  root.stderr.on("data", chunk => { stderr += chunk.toString(); });
  const exited = once(root, "exit");
  const lines = createInterface({ input: root.stdout });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      lines[Symbol.asyncIterator]().next(),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(`Timed out waiting for real Pi RPC. stderr: ${stderr}`)), 45_000);
      }),
    ]);
    expect(result.done, stderr).toBe(false);
    const events = JSON.parse(result.value!);
    expect(events).toContain("overlap rejected");
    for (const [child, cwd] of [["first", first], ["second", second]]) {
      expect(events).toContainEqual({ child, stereo: true });
      expect(events).toContainEqual({ child, code: 0, signal: null });
      const completed = events.find((event: any) => event.child === child && event.messages);
      expect(completed?.messages).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: "assistant", content: expect.arrayContaining([expect.objectContaining({ type: "text", text: cwd })]) }),
      ]));
    }
    expect(events.filter((event: any) => event.error)).toEqual([]);
  } finally {
    clearTimeout(timeout);
    lines.close();
    if (root.exitCode === null && root.signalCode === null) root.kill("SIGTERM");
    await exited;
    await rm(work, { recursive: true, force: true });
  }
}, 60_000);
