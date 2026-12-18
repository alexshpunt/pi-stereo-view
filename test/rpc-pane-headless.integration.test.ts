import { once } from "node:events";
import { appendFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import {
  archiveExtension, connectRoute, coreBinary, diagnosticLog, hooksExtension, modelExtension, orchestrationExtension,
  pasteExtension, piEntry, processArgv, realCoreAvailable, recordedArgv, runtimeFile, sessionFileById, sessionFiles, startRealCore,
  until, type RealCore,
} from "./real-core-support.ts";

const available = realCoreAvailable(coreBinary, pasteExtension, orchestrationExtension);
let app: RealCore | undefined;
let nameCounter = 0;

afterEach(async () => {
  await app?.cleanup();
  app = undefined;
});

function extensions(options: { hooksFirst?: boolean } = {}): string[] {
  return ["-ne", "-ns", "-np", ...(options.hooksFirst ? ["-e", hooksExtension] : []),
    "-e", archiveExtension, "-e", modelExtension, "-e", pasteExtension!, "-e", orchestrationExtension!,
    ...(!options.hooksFirst ? ["-e", hooksExtension] : [])];
}

async function setup(options: Parameters<typeof startRealCore>[0] = {}) {
  app = await startRealCore({ prefix: "headless", shared: false, env: { HERDR_HEADLESS: "1", ...options.env }, ...options });
  await app.start();
  return app;
}

async function launch(current: RealCore, args: string[], options: { name?: string; hooksFirst?: boolean; env?: Record<string, string> } = {}) {
  const name = options.name ?? `headless-${++nameCounter}`;
  await current.run(name, [process.execPath, current.runtime(), "launch", ...extensions(options), ...args], { env: options.env });
  return name;
}

async function waitRouteClient(current: RealCore, name: string) {
  const { route } = await current.waitRoute(name);
  const client = await connectRoute(route.socket);
  client.close();
  await current.waitTerminal(name, record => !record.labels["herdr.rpc.wait"], `${name} ready`);
  return route;
}

async function recoveredRoute(current: RealCore, name: string, oldPid: number) {
  const { record, route } = await current.waitRoute(name, (route, record) => record.pid !== oldPid && route.owner === record.pid, 60_000);
  const client = await connectRoute(route.socket);
  client.close();
  return { record, route };
}

describe.skipIf(!available)("the headless entry on real Core and Pi", () => {
  it("starts a kept pane straight in Pi RPC with the switched pane's route, labels and recovery record", async () => {
    const current = await setup();
    const rest = ["--no-tools", "--provider", "offline", "--model", "fixture", "--thinking", "off"];
    const fullArgs = [...extensions(), ...rest];
    const name = await launch(current, rest);
    const { record, route } = await current.waitRoute(name);
    const session = sessionFileById(current.agent, route.session);
    expect(session).toBeDefined();
    expect(sessionFiles(current.agent)).toHaveLength(1);
    const header = JSON.parse(readFileSync(session!, "utf8").split("\n")[0]!);
    expect(header).toMatchObject({ type: "session", cwd: current.work });
    expect(route).toMatchObject({ version: 1, owner: record.pid, pid: route.pid, session: header.id, agentDir: current.agent });
    expect(route.pid).toBeGreaterThan(0);
    expect(route.pid).not.toBe(record.pid);
    // Herdr App validates this path in herdr-app/src/agents.rs:123-134.
    expect(route.socket).toMatch(/^\/tmp\/pi-rpc-preview-[A-Za-z0-9]{6}\/s$/);
    const client = await connectRoute(route.socket);
    client.close();
    const ready = await current.waitTerminal(name, value => !value.labels["herdr.rpc.wait"], "headless ready");
    expect(ready.labels["herdr.view"]).toBe("gui-v2");
    expect(ready.labels["herdr.rpc.transition"] ?? "").toBe("");
    expect(ready.labels["herdr.rpc.error"] ?? "").toBe("");
    const pi = JSON.parse(ready.labels["herdr.pi"]!) as { pid: number; session: string; rpcOwner: number; inspect: number };
    expect(pi).toMatchObject({ pid: route.pid, session: route.session, rpcOwner: record.pid, inspect: 1 });

    const entry = await realpath(piEntry);
    const argv = recordedArgv(current.agent, route.pid);
    expect(argv.slice(0, 2)).toEqual([process.execPath, entry]);
    expect(argv.slice(2)).toEqual(["--mode", "rpc", "--session", session, ...fullArgs]);
    expect(processArgv(record.pid)[1]).not.toBe(entry); // The kept root runs the supervisor, never a Pi TUI.
    expect(readFileSync(session!, "utf8")).not.toContain('"type":"message"');

    expect(ready.recovery).toBeDefined();
    const { command, folder, env } = ready.recovery!;
    expect(command.slice(0, 3)).toEqual([process.execPath, current.runtime(), "recover"]);
    expect(command.slice(4)).toEqual(["headless", ""]);
    expect(folder).toBe(current.work);
    expect(env).toEqual({ HERDR_HEADLESS: "1", PI_CODING_AGENT_DIR: current.agent, PI_OFFLINE: "1" });
    const plan = JSON.parse(readFileSync(command[3]!, "utf8"));
    expect(plan).toMatchObject({ headless: true, agentDir: current.agent, sessionId: header.id, sessionFile: session, entry,
      resumeArgs: ["--session", session, ...fullArgs] });
  });

  it("keeps the published route readable after startup is ready without a transition fence", async () => {
    const current = await setup({ env: { PANE_TEST_STARTUP_DELAY_MS: "2500" } });
    const name = await launch(current, ["--no-tools", "--provider", "offline", "--model", "fixture", "--thinking", "off"]);
    const { route } = await current.waitRoute(name);
    const client = await connectRoute(route.socket);
    client.close();
    // Wait for the real Pi label so startup progress labels have been published; then
    // require the committed ready state rather than an overwritten ownership fence.
    const final = await until(async () => {
      const record = await current.get(name);
      if (!record?.labels["herdr.pi"]) return undefined;
      if (!record.labels["herdr.rpc.wait"] || /^Waiting:/.test(record.labels["herdr.rpc.transition"] ?? "")) return record;
      return undefined;
    }, "the headless startup acknowledgement");
    expect(final.labels["herdr.rpc.transition"] ?? "").toBe("");
    expect(final.labels["herdr.rpc.wait"] ?? "").toBe("");
    expect(final.labels["herdr.view"]).toBe("gui-v2");
  });

  it.each(["empty", "custom"])("reopens a lost %s session with its launch selection, never in a TUI", async kind => {
    const current = await setup();
    const rest = ["--no-tools", "--name", "helper", "--herdr-depth", "1", "--provider", "offline", "--model", "fixture", "--thinking", "off"];
    const name = await launch(current, rest);
    const first = await waitRouteClient(current, name);
    const session = sessionFileById(current.agent, first.session)!;
    if (kind === "custom") {
      appendFileSync(session, JSON.stringify({ type: "custom", id: "e1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", customType: "x", data: {} }) + "\n");
    }
    const before = (await current.get(name))!;
    process.kill(before.pid, "SIGKILL");
    const recovered = await recoveredRoute(current, name, before.pid);
    const args = recordedArgv(current.agent, recovered.route.pid);
    const rpc = args.slice(args.indexOf("--mode"));
    expect(rpc.slice(0, 4)).toEqual(["--mode", "rpc", "--session", session]);
    expect(rpc).toContain("--herdr-workflow-recovery");
    expect(rpc).toContain("--no-tools");
    expect(rpc.slice(rpc.indexOf("--herdr-depth"), rpc.indexOf("--herdr-depth") + 2)).toEqual(["--herdr-depth", "1"]);
    expect(rpc).not.toContain("--name");
    expect(rpc.slice(rpc.indexOf("--provider"), rpc.indexOf("--provider") + 2)).toEqual(["--provider", "offline"]);
    expect(rpc.slice(rpc.indexOf("--model"), rpc.indexOf("--model") + 2)).toEqual(["--model", "fixture"]);
    expect(rpc.slice(rpc.indexOf("--thinking"), rpc.indexOf("--thinking") + 2)).toEqual(["--thinking", "off"]);
    expect(recovered.record.labels["herdr.view"]).toBe("gui-v2");
    expect(recovered.record.labels["herdr.rpc.error"] ?? "").toBe("");
    expect(processArgv(recovered.record.pid)[1]).not.toMatch(/pi-coding-agent\/dist\/bundle\/cli\.js$/);
  });

  it.each([
    ["default", ""],
    ["relative", "profile"],
    ["tilde", "~/profile"],
    ["flag", "/wrong-profile"],
  ] as const)("records the resolved %s profile across recovery", async (profile, configured) => {
    const current = await setup({ env: { PI_CODING_AGENT_DIR: configured } });
    const expected = profile === "default" ? join(current.dir, ".pi", "agent")
      : profile === "relative" ? join(current.work, "profile") : join(current.dir, "profile");
    const rest = profile === "flag"
      ? ["--agent-dir", "~/profile", "--no-tools", "--provider", "offline", "--model", "fixture", "--thinking", "off"]
      : ["--no-tools", "--provider", "offline", "--model", "fixture", "--thinking", "off"];
    const name = await launch(current, rest);
    const { route } = await current.waitRoute(name);
    expect(route.agentDir).toBe(expected);
    let record = (await current.get(name))!;
    await until(async () => {
      record = (await current.get(name))!;
      return record.recovery?.env.PI_CODING_AGENT_DIR === expected ? record : undefined;
    }, "resolved profile in recovery record");
    expect(record.recovery!.env.PI_CODING_AGENT_DIR).toBe(expected);
    expect(JSON.parse(readFileSync(record.recovery!.command[3]!, "utf8")).agentDir).toBe(expected);
    await connectRoute(route.socket).then(client => client.close());
    process.kill(record.pid, "SIGKILL");
    const recovered = await recoveredRoute(current, name, record.pid);
    expect(recovered.route.agentDir).toBe(expected);
    await until(async () => {
      const value = await current.get(name);
      return value?.recovery?.env.PI_CODING_AGENT_DIR === expected ? true : undefined;
    }, "recovered profile in recovery record");
  });

  it.each([false, true])("restores a later model and reasoning change (has messages: %s)", async hasMessages => {
    const current = await setup();
    const name = await launch(current, ["--no-tools", "--provider", "offline", "--model", "fixture", "--thinking", "off"]);
    const route = await waitRouteClient(current, name);
    const client = await connectRoute(route.socket);
    try {
      const catalogue = await client.request("model-catalogue", { session: route.session }) as { generation: string };
      await client.request("control", { request: { action: "scoped-model", model: "new/second", sessionId: route.session, generation: catalogue.generation } });
      await client.request("control", { request: { action: "thinking", level: "high" } });
      if (hasMessages) {
        await client.request("prompt", { message: "hello" });
        const session = sessionFileById(current.agent, route.session)!;
        await until(() => readFileSync(session, "utf8").includes("Synthetic response to hello") ? true : undefined, "model reply in session");
      }
    } finally { client.close(); }
    const before = (await current.get(name))!;
    process.kill(before.pid, "SIGKILL");
    const recovered = await recoveredRoute(current, name, before.pid);
    const session = sessionFileById(current.agent, route.session)!;
    const argv = recordedArgv(current.agent, recovered.route.pid);
    const rpc = argv.slice(argv.indexOf("--mode"));
    expect(rpc.slice(0, 4)).toEqual(["--mode", "rpc", "--session", session]);
    expect(rpc).toContain("--herdr-workflow-recovery");
    if (hasMessages) {
      expect(rpc).not.toContain("--model");
      expect(rpc).not.toContain("--thinking");
      expect(readFileSync(session, "utf8")).toContain('"modelId":"second"');
      expect(readFileSync(session, "utf8")).toContain('"thinkingLevel":"high"');
    } else {
      expect(rpc.slice(rpc.indexOf("--provider"), rpc.indexOf("--provider") + 2)).toEqual(["--provider", "new"]);
      expect(rpc.slice(rpc.indexOf("--model"), rpc.indexOf("--model") + 2)).toEqual(["--model", "second"]);
      expect(rpc.slice(rpc.indexOf("--thinking"), rpc.indexOf("--thinking") + 2)).toEqual(["--thinking", "high"]);
    }
  });

  it("publishes the route after a Pi label delayed beyond ten seconds", async () => {
    const current = await setup({ env: { HERDR_HEADLESS: "1", PANE_TEST_STARTUP_DELAY_MS: "11000" } });
    const started = performance.now();
    const name = await launch(current, ["--no-tools", "--provider", "offline", "--model", "fixture", "--thinking", "off"], { hooksFirst: true });
    const { route } = await current.waitRoute(name);
    expect(route.pid).toBeGreaterThan(0);
    expect(performance.now() - started).toBeGreaterThanOrEqual(10_000);
  }, 30_000);

  it("ends promptly if real Pi exits while the early route waits for its label", async () => {
    const current = await setup({ env: { HERDR_HEADLESS: "1", PANE_TEST_EXIT_AT_STARTUP: "21" } });
    const name = await launch(current, ["--no-tools", "--provider", "offline", "--model", "fixture", "--thinking", "off"], { hooksFirst: true });
    const finished = await current.waitFinished(name);
    expect(finished.exit_code).toBe(1);
    expect(finished.labels["herdr.rpc.error"]).toMatch(/Pi RPC exited during startup/i);
    expect(finished.labels["herdr.view"]).toBeUndefined();
    expect(finished.labels["herdr.rpc"]).toBeUndefined();
  }, 30_000);

  it.each([
    [["--mode", "rpc"], /always runs Pi RPC/],
    [["-p", "hello"], /always runs Pi RPC/],
    [["--no-session"], /needs a saved session/],
    [["--fork", "x"], /cannot --fork or --resume/],
    [["--api-key", "secret"], /--api-key/],
    [["do this task"], /through Pi RPC/],
  ])("refuses %j without starting anything", async (args, message) => {
    const current = await setup();
    const name = await launch(current, args.map(value => value.replace("secret", "secret-value")));
    const finished = await current.waitFinished(name);
    expect(finished.exit_code).toBe(1);
    expect(finished.labels["herdr.rpc.error"]).toMatch(message);
    expect(finished.labels["herdr.rpc.error"]).not.toContain("secret-value");
    expect(sessionFiles(current.agent)).toEqual([]);
    expect(finished.recovery?.command ?? []).toEqual([]);
    expect(finished.labels["herdr.rpc"]).toBeUndefined();
    expect(existsSync(join(current.agent, "herdr-orchestration/pane-recovery")) ?
      readdirSync(join(current.agent, "herdr-orchestration/pane-recovery")).filter(file => file.endsWith(".json")) : []).toEqual([]);
  });

  // Stale-route ownership is exercised by the real Core recovery above; waiting for a new
  // owner while Core still exposes the lost route is also a Core protocol condition.
  it("waits for the new owner rather than reusing a stale route after recovery", async () => {
    const current = await setup();
    const name = await launch(current, ["--no-tools", "--provider", "offline", "--model", "fixture", "--thinking", "off"]);
    const first = await waitRouteClient(current, name);
    const before = (await current.get(name))!;
    process.kill(before.pid, "SIGKILL");
    const recovered = await recoveredRoute(current, name, before.pid);
    expect(recovered.route.owner).toBe(recovered.record.pid);
    expect(recovered.route.owner).not.toBe(first.owner);
    expect(recovered.route.pid).not.toBe(first.pid);
    const pi = JSON.parse(recovered.record.labels["herdr.pi"]!) as { rpcOwner: number; pid: number };
    expect(pi.rpcOwner).toBe(recovered.record.pid);
    expect(pi.pid).toBe(recovered.route.pid);
  });
});
