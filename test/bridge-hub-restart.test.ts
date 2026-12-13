import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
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
