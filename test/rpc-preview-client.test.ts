import { expect, it } from "vitest";
import { RpcPreviewClient } from "../herdr/mods/stereo-view/rpc-preview-client.js";

it("keeps a composer submission pending beyond the asset deadline until the broker answers", async () => {
  const timers: (() => void)[] = [];
  const writes: string[] = [];
  let receive = (_line: string) => {};
  const client = new RpcPreviewClient(() => ({
    onLine: callback => { receive = callback; },
    onExit: () => {},
    write: line => { writes.push(line); },
    kill: () => {},
  }), { timer: { after: (_ms, callback) => { timers.push(callback); } } },
  { socket: "/tmp/pi-rpc-preview-abcdef/s" }, () => {}, () => {});

  try {
    const result = client.request("prompt", { message: "!sleep 70" });
    let settled = false;
    void result.then(() => { settled = true; });
    for (const timer of timers) timer();
    await Promise.resolve();
    expect(settled).toBe(false);

    const request = JSON.parse(writes[1]);
    receive(JSON.stringify({ type: "response", rq: request.rq, result: { ok: true } }));
    await expect(result).resolves.toEqual({ ok: true });
  } finally { client.close(); }
});

it("still bounds asset requests and releases pending submissions on disconnect", async () => {
  const timers: (() => void)[] = [];
  const client = new RpcPreviewClient(() => ({
    onLine: () => {}, onExit: () => {}, write: () => {}, kill: () => {},
  }), { timer: { after: (_ms, callback) => { timers.push(callback); } } },
  { socket: "/tmp/pi-rpc-preview-abcdef/s" }, () => {}, () => {});

  const asset = client.request("copy", { id: "row" });
  const submission = client.request("prompt", { message: "!sleep 70" });
  expect(timers).toHaveLength(1);
  for (const timer of timers) timer();
  await expect(asset).resolves.toBeNull();
  client.close();
  await expect(submission).resolves.toBeNull();
});
it("reports the first applied ready picture without copying its contents", () => {
  const writes: string[] = [];
  let receive = (_line: string) => {};
  const client = new RpcPreviewClient(() => ({
    onLine: callback => { receive = callback; }, onExit() {}, write: line => { writes.push(line); }, kill() {},
  }), { timer: { after() {} } }, { socket: "/tmp/pi-rpc-preview-abcdef/s" }, () => {}, () => {});
  receive(JSON.stringify({ type: "ready", count: 0, composer: { secret: "private-content" } }));
  receive(JSON.stringify({ type: "ready", count: 0 }));
  const diagnostics = writes.map(line => JSON.parse(line)).filter(message => message.op === "diagnostic");
  expect(diagnostics).toHaveLength(1);
  expect(JSON.stringify(diagnostics)).not.toContain("private-content");
  client.close();
});
