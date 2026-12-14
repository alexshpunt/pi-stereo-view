import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { AskBridgeHub } from "../src/ask-bridge-hub.ts";
import { ProcessBridgeHub } from "../src/process-bridge-hub.ts";
import { TerminalBridgeHub } from "../src/terminal-bridge-hub.ts";

test("bridge listeners close active connections before a replacement binds the same directory", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bridge-restart-"));
  try {
    for (const [listen, name] of [
      [TerminalBridgeHub.listen, "t"],
      [ProcessBridgeHub.listen, "p"],
      [AskBridgeHub.listen, "a"],
    ] as const) {
      const hub = await listen(directory);
      const client = connect(join(directory, name));
      await once(client, "connect");
      const closed = once(client, "close");
      await hub.close();
      await closed;
      expect(client.destroyed).toBe(true);
      const replacement = await listen(directory);
      await replacement.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("replacement bridge hubs accept the stub's stable token, not another token", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bridge-token-"));
  const token = "stub-retains-this-token";
  try {
    for (const [listen, name, hello] of [
      [() => TerminalBridgeHub.listen(directory, undefined, token), "t", { type: "hello", v: 1 }],
      [() => AskBridgeHub.listen(directory, undefined, undefined, undefined, token), "a", { type: "hello", v: 1 }],
      [() => ProcessBridgeHub.listen(directory, token), "p", { type: "hello", version: 1 }],
    ] as const) {
      for (let generation = 0; generation < 2; generation++) {
        const hub = await listen();
        const rejected = connect(join(directory, name));
        await once(rejected, "connect");
        const rejectedClosed = once(rejected, "close");
        rejected.write(JSON.stringify({ ...hello, token: "wrong" }) + "\n");
        await rejectedClosed;
        expect(hub.connected).toBe(false);
        const client = connect(join(directory, name));
        await once(client, "connect");
        client.write(JSON.stringify({ ...hello, token }) + "\n");
        await vi.waitFor(() => expect(hub.connected).toBe(true));
        await hub.close();
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
