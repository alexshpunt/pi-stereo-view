import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  archiveExtension, connectRoute, coreBinary, guiPrompt, hooksExtension, modelExtension, orchestrationExtension,
  pasteExtension, processBridgeExtension, realCoreAvailable, sendHeadlessRequest, sessionFileById, startRealCore,
  until, type RealCore,
} from "./real-core-support.ts";

const available = realCoreAvailable(coreBinary, pasteExtension, orchestrationExtension);
let app: RealCore | undefined;
let counter = 0;

afterEach(async () => {
  await app?.cleanup();
  app = undefined;
});

const send = (id: string, text: string, from: "app" | "gui", deadline = Date.now() + 10_000) =>
  ({ v: 1, op: "send", id, text, from, deadline });
const status = (id: string) => ({ v: 1, op: "status", id });

async function setup(extra: Record<string, string> = {}) {
  app = await startRealCore({ prefix: "queue", shared: false,
    env: { HERDR_HEADLESS: "1", PANE_TEST_OBSERVE: "1", PANE_TEST_ABSENT_API_KEY: "present", ...extra } });
  await app.start();
  const name = `queue-${++counter}`;
  await app.run(name, [process.execPath, app.runtime(), "launch", "-ne", "-ns", "-np",
    "-e", archiveExtension, "-e", modelExtension, "-e", pasteExtension!, "-e", orchestrationExtension!,
    "-e", processBridgeExtension, "-e", hooksExtension,
    "--no-tools", "--provider", "offline", "--model", "fixture", "--thinking", "off"]);
  return { app, name };
}

async function waitRouteClient(current: RealCore, name: string) {
  const { route } = await current.waitRoute(name);
  const client = await connectRoute(route.socket);
  client.close();
  await current.waitTerminal(name, record => !record.labels["herdr.rpc.wait"], `${name} ready`);
  return route;
}

function readEvents(path: string): Array<{ event: string; value: Record<string, unknown> }> {
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
}

function readObserver(current: RealCore): Array<{ text: string; source: string; streamingBehavior?: string }> {
  const path = join(current.agent, "pane-input-observer.jsonl");
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
}

async function waitSubmitted(socket: string, id: string, outcome = "submitted") {
  return await until(async () => {
    const answer = await sendHeadlessRequest(socket, status(id));
    return answer.outcome === outcome ? answer : undefined;
  }, `${id} ${outcome}`, 20_000);
}

describe.skipIf(!available)("headless broker message socket on real Core and Pi", () => {
  it("relays process snapshots, kill results and mini actions through the real bridge", async () => {
    const { app: current, name } = await setup();
    const route = await waitRouteClient(current, name);
    const eventsPath = join(current.agent, "process-bridge.events");
    const client = await connectRoute(route.socket);
    try {
      client.send({ op: "processes-subscribe" });
      await until(() => client.packets.some(packet => packet.type === "processes.snapshot") ? true : undefined, "processes snapshot");
      expect(client.packets).toContainEqual({ type: "processes.snapshot", processes: [{ address: "shell:worker", title: "Worker" }] });
      expect(await client.request("processes-kill", { address: "shell:worker" })).toMatchObject({ outcome: "stopped" });
      expect(await client.request("processes-kill", { address: "shell:missing" }))
        .toEqual({ outcome: "failed", message: "fixture result" });
      expect(readEvents(eventsPath).filter(item => item.event === "action")).toEqual([
        { event: "action", value: { version: 1, action: "kill", address: "shell:worker" } },
      ]);
    } finally { client.close(); }
    await guiPrompt(route.socket, "mini message", "mini");
    await until(() => readObserver(current).some(item => item.text === "mini message") ? true : undefined, "mini input");
    await until(() => readEvents(eventsPath).filter(item => item.event === "action").length === 2 ? true : undefined, "mini action");
    expect(readEvents(eventsPath).filter(item => item.event === "action")).toEqual([
      { event: "action", value: { version: 1, action: "kill", address: "shell:worker" } },
      { event: "action", value: { version: 1, action: "send", text: "mini message" } },
    ]);
    const session = sessionFileById(current.agent, route.session)!;
    await until(() => readFileSync(session, "utf8").includes("mini message") ? true : undefined, "mini prompt in session");
  }, 90_000);

  it("refuses process control from a read-only presentation subscriber", async () => {
    const { app: current, name } = await setup();
    const route = await waitRouteClient(current, name);
    const client = await connectRoute(route.socket, { writable: false });
    try {
      await expect(client.request("processes-kill", { address: "shell:worker" })).rejects.toThrow(/cannot stop a process/i);
    } finally { client.close(); }
  }, 90_000);

  it("retains early interleaved messages once, delivers literal prompts while busy, rejects invalid and unauthenticated prompts, and forgets IDs after recovery", async () => {
    const { app: current, name } = await setup({ PANE_TEST_STARTUP_DELAY_MS: "2500", PANE_TEST_STREAM_DELAY_MS: "1500" });
    const { route, record } = await current.waitRoute(name);
    const eventsPath = join(current.agent, "process-bridge.events");

    // Requests that reach the published early route wait in the headless queue until startup finishes.
    expect(await sendHeadlessRequest(route.socket, send("first", "first task", "app"))).toMatchObject({ v: 1, id: "first", outcome: "queued" });
    expect(await sendHeadlessRequest(route.socket, send("second", "!ls", "gui", Date.now() - 1))).toMatchObject({ id: "second", outcome: "queued" });
    expect(await sendHeadlessRequest(route.socket, send("first", "first task", "app"))).toMatchObject({ id: "first", outcome: "queued" });
    expect(await sendHeadlessRequest(route.socket, status("second"))).toMatchObject({ id: "second", outcome: "queued" });
    expect(readObserver(current)).toEqual([]);

    await until(() => readObserver(current).length === 2 ? true : undefined, "early prompts delivered in order", 20_000);
    expect(await waitSubmitted(route.socket, "second")).toMatchObject({ id: "second", outcome: "submitted" });
    expect(await sendHeadlessRequest(route.socket, status("first"))).toMatchObject({ id: "first", outcome: "submitted" });
    expect(await sendHeadlessRequest(route.socket, send("first", "first task", "app"))).toMatchObject({ id: "first", outcome: "submitted" });
    const early = readObserver(current);
    expect(early.map(item => item.text)).toEqual(["first task", "!ls"]);
    expect(early[0]!.streamingBehavior).toBeUndefined();
    // The first real Pi turn is still streaming, so Pi accepts the literal "!ls" prompt as a steer.
    expect(early[1]!.streamingBehavior).toBe("steer");
    const session = sessionFileById(current.agent, route.session)!;
    await until(() => readFileSync(session, "utf8").includes("!ls") ? true : undefined, "steer prompt saved in session", 20_000);

    await guiPrompt(route.socket, "!gui-literal", "mini");
    await until(() => readObserver(current).some(item => item.text === "!gui-literal") ? true : undefined, "mini literal prompt");
    await until(() => readEvents(eventsPath).some(item => item.event === "action" && item.value.action === "send" && item.value.text === "!gui-literal") ? true : undefined, "mini action");
    expect(readObserver(current).map(item => item.text)).toContain("!gui-literal");
    expect(readEvents(eventsPath).filter(item => item.event === "action"))
      .toContainEqual({ event: "action", value: { version: 1, action: "send", text: "!gui-literal" } });
    expect(await sendHeadlessRequest(route.socket, send("after-gui", "after gui", "app"))).toMatchObject({ id: "after-gui", outcome: "submitted" });
    await waitSubmitted(route.socket, "after-gui");
    await until(() => readObserver(current).some(item => item.text === "after gui") ? true : undefined, "after-gui input");
    expect(readObserver(current).map(item => item.text)).toEqual(expect.arrayContaining(["!gui-literal", "after gui"]));

    const refused = await sendHeadlessRequest(route.socket, send("invalid", "", "app"));
    expect(refused).toMatchObject({ v: 1, id: "invalid", outcome: "refused", reason: expect.any(String) });
    expect(await sendHeadlessRequest(route.socket, status("invalid"))).toMatchObject({ id: "invalid", outcome: "unknown" });

    // Wait for the real turns to settle, then select a provider with no configured credential so Pi itself rejects a prompt.
    await until(() => {
      const saved = readFileSync(session, "utf8");
      return saved.includes("Synthetic response to !gui-literal") && saved.includes("Synthetic response to after gui") ? true : undefined;
    }, "previous turns settled", 30_000);
    await new Promise(resolve => setTimeout(resolve, 500));
    const control = await connectRoute(route.socket);
    try {
      const catalogue = await control.request("model-catalogue", { session: route.session }) as { generation: string };
      await control.request("control", { request: { action: "scoped-model", model: "authless/locked", sessionId: route.session, generation: catalogue.generation } });
    } finally { control.close(); }
    await until(() => existsSync(join(current.agent, "pane-model-select.log")) &&
      readFileSync(join(current.agent, "pane-model-select.log"), "utf8").includes('"provider":"authless"') ? true : undefined,
      "authless model selected in real Pi");
    expect(await sendHeadlessRequest(route.socket, send("rejected", "reject-me", "app"))).toMatchObject({ id: "rejected", outcome: "queued" });
    const failed = await waitSubmitted(route.socket, "rejected", "failed");
    expect(failed).toMatchObject({ id: "rejected", outcome: "failed", reason: expect.stringMatching(/api key|credential|auth/i) });
    expect(await sendHeadlessRequest(route.socket, send("rejected", "reject-me", "app")))
      .toMatchObject({ id: "rejected", outcome: "failed", reason: failed.reason });
    expect(readObserver(current).filter(item => item.text === "reject-me")).toHaveLength(1);

    process.kill(record.pid, "SIGKILL");
    const recovered = await current.waitRoute(name, (next, currentRecord) => currentRecord.pid !== record.pid && next.owner === currentRecord.pid);
    const nextClient = await connectRoute(recovered.route.socket);
    nextClient.close();
    expect(await sendHeadlessRequest(recovered.route.socket, status("first"))).toMatchObject({ v: 1, id: "first", outcome: "unknown" });
    expect(await sendHeadlessRequest(recovered.route.socket, status("rejected"))).toMatchObject({ v: 1, id: "rejected", outcome: "unknown" });
    expect(readdirSync(join(current.agent, "sessions")).length).toBeGreaterThan(0);
  }, 120_000);
});
