import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";

const pi = path.resolve("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const stereo = path.resolve("src/index.ts");
const probe = path.resolve("test/fixtures/startup-mode-probe.ts");
const provider = path.resolve("test/fixtures/rpc-preview-provider.ts");
const argumentsFor = ["--offline", "--no-extensions", "--no-skills", "--no-tools", "-e", stereo, "-e", probe];
const environment = (cwd: string) => ({ PATH: process.env.PATH, HOME: cwd, PI_CODING_AGENT_DIR: path.join(cwd, "agent"), PI_OFFLINE: "1" });

test("RPC startup leaves the host free of extension UI requests", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "stereo-startup-rpc-"));
  try {
    const child = spawn(process.execPath, [pi, "--mode", "rpc", ...argumentsFor], {
      cwd, env: environment(cwd), stdio: ["pipe", "pipe", "pipe"], timeout: 15_000,
    });
    let output = "";
    let stderr = "";
    child.stdout.on("data", chunk => {
      output += String(chunk);
      if (output.split("\n").some(line => {
        try { const event = JSON.parse(line); return event.id === "startup-state" && event.type === "response"; }
        catch { return false; }
      })) child.stdin.end();
    });
    child.stderr.on("data", chunk => { stderr += String(chunk); });
    child.stdin.write(JSON.stringify({ type: "get_state", id: "startup-state" }) + "\n");
    const [exit, signal] = await once(child, "close");
    expect({ exit, signal }, stderr).toEqual({ exit: 0, signal: null });
    const events = output.trim().split("\n").map(line => JSON.parse(line));
    expect(events).toContainEqual(expect.objectContaining({ type: "response", id: "startup-state", success: true }));
    expect(events.filter(event => event.type === "extension_ui_request")).toEqual([]);
    expect(JSON.parse(await readFile(path.join(cwd, "startup-mode.json"), "utf8"))).toEqual({ mode: "rpc" });
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("print startup remains non-interactive", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "stereo-startup-print-"));
  try {
    const child = spawn(process.execPath, [pi, ...argumentsFor, "-e", provider,
      "--provider", "rpc-preview-fixture", "--model", "fixture", "-p", "History marker startup"],
    { cwd, env: environment(cwd), timeout: 15_000, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let stderr = "";
    child.stdout.on("data", chunk => { output += String(chunk); });
    child.stderr.on("data", chunk => { stderr += String(chunk); });
    const [exit, signal] = await once(child, "close");
    expect({ exit, signal }, stderr).toEqual({ exit: 0, signal: null });
    expect(output).toContain("Use the scroll wheel");
    expect(output).not.toContain("extension_ui_request");
    expect(JSON.parse(await readFile(path.join(cwd, "startup-mode.json"), "utf8"))).toEqual({ mode: "print" });
  } finally { await rm(cwd, { recursive: true, force: true }); }
});
