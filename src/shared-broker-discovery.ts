import { realpathSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { withSocketCore } from "./rpc-pane-keep.ts";
import { installedRuntime } from "./rpc-installed.ts";
import { brokerDirectory, privateDirectory, processIncarnation, serviceKey, startWatchdog } from "./shared-broker-election.mjs";

const RETRY_MS = 100;
const ELECTION_RETRY_MS = 1000;

export type SharedBrokerIdentity = {
  directory: string;
  key: string;
  core: { endpoint: string; generation: string };
  runtime: string;
};

/** The service socket is short enough for Linux's Unix-domain socket path limit. */
export function sharedBrokerSocket(identity: Pick<SharedBrokerIdentity, "directory" | "key">): string {
  return join(identity.directory, `${identity.key}.sock`);
}

async function verifyCore(endpoint: string, pid: number, generation: string, signal?: AbortSignal): Promise<void> {
  await withSocketCore(endpoint, async call => {
    const status = await call<{ pid?: unknown } | null>("server.status", {});
    if (status?.pid !== pid || processIncarnation(pid) !== generation) throw new Error("Core incarnation changed");
  }, signal);
}

async function connect(path: string, signal?: AbortSignal): Promise<Socket> {
  signal?.throwIfAborted();
  return await new Promise((resolve, reject) => {
    const socket = createConnection({ path });
    const cleanup = () => { signal?.removeEventListener("abort", aborted); socket.off("error", failed); };
    const failed = (error: Error) => { cleanup(); socket.destroy(); reject(error); };
    const aborted = () => failed(signal!.reason instanceof Error ? signal!.reason : new Error("Connection aborted"));
    signal?.addEventListener("abort", aborted, { once: true });
    socket.once("error", failed);
    socket.once("connect", () => { cleanup(); resolve(socket); });
    if (signal?.aborted) aborted();
  });
}

/** Discover or elect the service for this Core incarnation and canonical Pi runtime.
 * The caller owns the returned socket and should supply a signal for its recovery deadline. */
export async function connectOrStartSharedBroker(options: {
  coreEndpoint: string; corePid?: number; runtime: string; agentDir: string; signal?: AbortSignal;
}): Promise<{ socket: Socket; core: SharedBrokerIdentity["core"]; registrationDirectory: string }> {
  const { signal } = options;
  signal?.throwIfAborted();
  if (typeof process.getuid !== "function") throw new Error("Unix uid is required");
  const endpoint = realpathSync(options.coreEndpoint);
  const runtime = realpathSync(options.runtime);
  const corePid = options.corePid ?? await withSocketCore(endpoint, async call => {
    const status = await call<{ pid?: unknown } | null>("server.status", {});
    if (!Number.isSafeInteger(status?.pid) || (status!.pid as number) <= 0) throw new Error("Core PID is unavailable");
    return status!.pid as number;
  }, signal);
  const generation = processIncarnation(corePid);
  await verifyCore(endpoint, corePid, generation, signal);
  const key = serviceKey({ coreEndpoint: endpoint, corePid, runtime });
  if (processIncarnation(corePid) !== generation) throw new Error("Core incarnation changed");
  const directory = brokerDirectory(endpoint);
  privateDirectory(directory);
  const identity: SharedBrokerIdentity = { directory, key, core: { endpoint, generation }, runtime };
  const path = sharedBrokerSocket(identity);
  if (Buffer.byteLength(path) >= 108) throw new Error("Shared broker socket path is too long");
  let nextElection = 0;
  while (true) {
    signal?.throwIfAborted();
    let socket: Socket | undefined;
    try { socket = await connect(path, signal); }
    catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof Error) || !("code" in error) || !["ENOENT", "ECONNREFUSED", "ECONNRESET"].includes(String(error.code))) throw error;
    }
    if (socket) {
      const guard = () => { /* The caller installs its own handler after discovery returns. */ };
      socket.on("error", guard);
      try {
        await verifyCore(endpoint, corePid, generation, signal);
        if (socket.destroyed) throw new Error("Shared broker connection closed during discovery");
        socket.off("error", guard);
        return { socket, core: identity.core, registrationDirectory: join(directory, key) };
      } catch (error) { socket.destroy(); throw error; }
    }
    if (Date.now() >= nextElection) {
      // Resolve on every election: a surviving stub may predate the installed broker.
      const installed = installedRuntime(import.meta.url, options.agentDir);
      const source = dirname(fileURLToPath(installed.runtime));
      const brokerModule = join(source, "shared-broker-service.ts");
      const watchdogModule = join(source, "shared-broker-watchdog.mjs");
      startWatchdog({ directory, key, brokerModule, watchdogModule, coreGeneration: generation, brokerArgs: [JSON.stringify(identity)] });
      nextElection = Date.now() + ELECTION_RETRY_MS;
    }
    await sleep(RETRY_MS, undefined, { signal });
  }
}
