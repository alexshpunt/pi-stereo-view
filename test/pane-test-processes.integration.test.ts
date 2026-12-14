import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { PaneTestProcesses } from "./pane-test-processes.ts";

test.skipIf(process.platform !== "linux").each([true, false])("teardown waits for a descendant (inherits stderr: %s)", async inheritsStderr => {
  const dir = mkdtempSync(join(tmpdir(), "pane-stop-"));
  const output = join(dir, "finished");
  const processes = new PaneTestProcesses();
  const script = `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', ${JSON.stringify(`process.on('SIGTERM', () => setTimeout(() => { require('node:fs').writeFileSync(process.argv[1], 'done'); process.exit(); }, 100)); console.log('ready'); setInterval(() => {}, 1000)`)} , ${JSON.stringify(output)}], { stdio: ['ignore', 'pipe', ${JSON.stringify(inheritsStderr ? "inherit" : "ignore")}] });
    child.stdout.on('data', data => process.stdout.write(data));
    process.on('SIGTERM', () => { child.kill('SIGTERM'); process.exit(); });
    setInterval(() => {}, 1000);
  `;
  const pane = processes.track(spawn(process.execPath, ["-e", script], { detached: true, stdio: ["ignore", "pipe", "pipe"] }));
  try {
    await once(pane.stdout!, "data");
    await processes.stop();
    expect(readFileSync(output, "utf8")).toBe("done");
  } finally {
    await processes.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
test.skipIf(process.platform !== "linux")("teardown stops a descendant after its pane crashes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pane-crash-"));
  const output = join(dir, "finished");
  const processes = new PaneTestProcesses();
  const script = `
    const child = require('node:child_process').spawn(process.execPath,
      ['-e', ${JSON.stringify("process.on('SIGTERM', () => { require('node:fs').writeFileSync(process.argv[1], 'done'); process.exit(); }); console.log('ready'); setTimeout(() => process.exit(), 7500)")}, ${JSON.stringify(output)}],
      { stdio: ['ignore', 'pipe', 'ignore'] });
    child.stdout.on('data', data => process.stdout.write(data));
    setInterval(() => {}, 1000);
  `;
  const pane = processes.track(spawn(process.execPath, ["-e", script], { detached: true, stdio: ["ignore", "pipe", "pipe"] }));
  try {
    await once(pane.stdout!, "data");
    const exited = once(pane, "exit");
    pane.kill("SIGKILL");
    await exited;
    await processes.stop();
    expect(readFileSync(output, "utf8")).toBe("done");
  } finally {
    await new Promise(resolve => setTimeout(resolve, 8000));
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);
test.skipIf(process.platform !== "linux")("teardown force-stops a pane group that ignores SIGTERM", async () => {
  const processes = new PaneTestProcesses();
  const script = `
    process.on('SIGTERM', () => {});
    require('node:child_process').spawn(process.execPath,
      ['-e', "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"],
      { stdio: ['ignore', 'inherit', 'inherit'] });
    setInterval(() => {}, 1000);
  `;
  const pane = processes.track(spawn(process.execPath, ["-e", script], { detached: true, stdio: ["ignore", "pipe", "pipe"] }));
  try {
    await once(pane.stdout!, "data");
    await processes.stop();
    expect(() => process.kill(-pane.pid!, 0)).toThrow();
  } finally {
    await processes.stop();
  }
}, 15_000);
