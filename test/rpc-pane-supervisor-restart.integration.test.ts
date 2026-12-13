import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";

test("supervisor starts a replacement child in its requested cwd and ignores stale control messages", async () => {
  const work = await mkdtemp(join(tmpdir(), "rpc-restart-"));
  const runtime = join(work, "worker.mjs");
  const supervisor = (await Promise.all([
    readFile(new URL("../src/rpc-pane-writer-watchdog.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/rpc-pane-supervisor.mjs", import.meta.url), "utf8"),
  ])).join("\n");
  await writeFile(runtime, `
export function serveStagedPane(_file, _view, directory, port) {
  let id = 'first';
  const results = [];
  const start = cwd => port.postMessage({ type: 'pi-launch', childId: id, program: process.execPath,
    args: ['-e', 'console.log(process.cwd()); setTimeout(() => process.exit(0), 200)'], env: process.env, cwd });
  port.on('message', message => {
    if (message.childId === 'overlap') {
      if (message.type === 'pi-error') results.push('overlap rejected');
      return;
    }
    if (message.type === 'pi-spawned' && id === 'second')
      port.postMessage({ type: 'pi-kill', childId: 'first', signal: 'SIGKILL' });
    if (message.type === 'pi-output') {
      results.push(Buffer.from(message.chunk).toString().trim());
      port.postMessage({ type: 'pi-drained', childId: message.childId });
    }
    if (message.type === 'pi-closed') {
      results.push(message.code);
      if (id === 'first') { id = 'second'; start(${JSON.stringify(tmpdir())}); }
      else process.stdout.write(JSON.stringify(results) + '\\n');
    }
  });
  port.postMessage({ type: 'ready' });
  start(${JSON.stringify(work)});
  port.postMessage({ type: 'pi-launch', childId: 'overlap', program: process.execPath, args: [], env: process.env });
}
`);
  const root = spawn(process.execPath, ["--input-type=module", "--eval", supervisor, "--", JSON.stringify({
    runtime: pathToFileURL(runtime).href, view: "tui", cwd: work, args: [], headless: true,
  })], { stdio: ["ignore", "pipe", "pipe"] });
  root.stderr.resume();
  const exited = once(root, "exit");
  const lines = createInterface({ input: root.stdout });
  try {
    const result = await lines[Symbol.asyncIterator]().next();
    expect(result.done).toBe(false);
    expect(JSON.parse(result.value!)).toEqual(['overlap rejected', work, 0, tmpdir(), 0]);
  } finally {
    lines.close();
    if (root.exitCode === null && root.signalCode === null) root.kill("SIGTERM");
    await exited;
    await rm(work, { recursive: true, force: true });
  }
}, 10_000);
