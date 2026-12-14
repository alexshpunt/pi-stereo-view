import { once } from "node:events";
import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { connectOrStartSharedBroker } from "../src/shared-broker-discovery.ts";
import { processIncarnation, serviceKey, startWatchdog } from "../src/shared-broker-election.mjs";
import { SharedBrokerJsonl } from "../src/shared-broker-jsonl.ts";

const limits = { envelopeBytes: 64 * 1024, rawBytes: 128 * 1024 * 1024, pendingBytes: 129 * 1024 * 1024 };

describe.skipIf(process.platform !== "linux")("shared broker discovery and registration", () => {
  it("joins the elected service and rejects incompatible or wrong-Core registrations", async () => {
    const directory = await mkdtemp("/tmp/broker-service-test-");
    const coreEndpoint = join(directory, "core.sock");
    const core = createServer(socket => {
      let input = "";
      socket.setEncoding("utf8");
      socket.on("data", chunk => {
        input += chunk;
        let end: number;
        while ((end = input.indexOf("\n")) >= 0) {
          const request = JSON.parse(input.slice(0, end)) as { id: number; method: string };
          input = input.slice(end + 1);
          socket.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { pid: process.pid } }) + "\n");
        }
      });
    });
    await new Promise<void>((resolve, reject) => core.once("error", reject).listen(coreEndpoint, resolve));
    const runtime = await realpath(process.execPath);
    const generation = processIncarnation(process.pid);
    const key = serviceKey({ coreEndpoint, corePid: process.pid, runtime });
    const serviceDirectory = `/tmp/pi-stereo-${process.getuid!()}`;
    const identity = { directory: serviceDirectory, key, core: { endpoint: coreEndpoint, generation }, runtime };
    const candidate = startWatchdog({ directory: serviceDirectory, key, coreGeneration: generation,
      brokerModule: fileURLToPath(new URL("../src/shared-broker-service.ts", import.meta.url)), brokerArgs: [JSON.stringify(identity)] });
    const sockets: Socket[] = [];
    try {
      const readyDeadline = Date.now() + 12000;
      while (true) {
        try { if ((await lstat(join(serviceDirectory, `${key}.sock`))).isSocket()) break; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        if (Date.now() >= readyDeadline) throw new Error("Service did not start");
        await sleep(50);
      }
      const connect = async () => {
        const { socket, core: verifiedCore } = await connectOrStartSharedBroker({ coreEndpoint, runtime, signal: AbortSignal.timeout(12000) });
        expect(verifiedCore).toEqual(identity.core);
        sockets.push(socket);
        return new SharedBrokerJsonl(socket, limits);
      };
      const first = await connect();
      const second = await connect();
      await first.send({ type: "register", protocolVersion: 999 });
      expect((await first[Symbol.asyncIterator]().next()).value?.envelope).toEqual({ type: "incompatible", supportedVersion: 2 });
      await second.send({ type: "register", protocolVersion: 2, registrationCapability: "cap", core: { endpoint: coreEndpoint, generation: "1:1" },
        paneId: "machine/t1", rootPid: process.pid, childId: "child", childPid: process.pid, childStartTime: "1", sessionId: "session", sessionFile: "/tmp/session",
        headless: false, attachment: "initial", stream: { epoch: "e", sequence: 0 }, turnStart: null,
        controller: { cwd: "/tmp", agentDir: "/tmp", directory: "/tmp", model: "m", thinking: "off", leafId: null,
          initialBoundary: null, bridgeTokens: { terminal: "a", ask: "b" } } });
      expect((await second[Symbol.asyncIterator]().next()).value?.envelope.type).toBe("registration-rejected");
    } finally {
      for (const socket of sockets) socket.destroy();
      if (candidate.exitCode === null && candidate.signalCode === null) {
        const exited = once(candidate, "exit");
        candidate.kill("SIGTERM");
        await exited;
      }
      await new Promise<void>(resolve => core.close(() => resolve()));
      await Promise.all([rm(join(serviceDirectory, `${key}.sock`), { force: true }),
        rm(join(serviceDirectory, `${key}.lock`), { force: true }), rm(join(serviceDirectory, key), { recursive: true, force: true }),
        rm(directory, { recursive: true, force: true })]);
    }
  }, 20000);
});
