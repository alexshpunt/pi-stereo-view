import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SharedBrokerRegistrationStore } from "../src/shared-broker-registration.ts";
import { SHARED_PANE_PROTOCOL_VERSION, type SharedPaneRegister } from "../src/rpc-pane-broker-contract.ts";

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

async function records(directory: string) {
  return (await readdir(directory)).filter(name => /^pane-[a-f0-9]{64}\.json$/.test(name));
}

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "shared-broker-registration-"));
  directories.push(directory);
  const registration: SharedPaneRegister = {
    type: "register", protocolVersion: SHARED_PANE_PROTOCOL_VERSION, registrationCapability: "unpredictable-capability",
    core: { endpoint: "/tmp/core", generation: "1:10" }, paneId: "pane-1", rootPid: process.pid, childId: "child-1", childPid: 21, childStartTime: "100",
    sessionId: "session-1", sessionFile: "/tmp/session", headless: false, attachment: "initial",
    controller: { cwd: "/tmp", agentDir: "/tmp/agent", directory: "/tmp/pane", model: "model", thinking: "off", leafId: null,
      initialBoundary: null, bridgeTokens: { terminal: "terminal-token", ask: "ask-token" } },
    stream: { epoch: "epoch-1", sequence: 0 }, turnStart: null,
  };
  return { directory, registration };
}

describe("shared broker registration persistence", () => {
  it("reclaims dead or recycled stub registrations and preserves live ones during startup sweep", async () => {
    const { directory, registration } = await fixture();
    const store = new SharedBrokerRegistrationStore(directory);
    const stub = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    try {
      const old = { ...registration, rootPid: stub.pid! };
      await store.create(old);
      await store.sweep();
      await expect(store.create(registration)).rejects.toThrow();
      stub.kill("SIGKILL");
      await once(stub, "exit");
      await store.create(registration);
      await expect(store.verify(registration)).resolves.toBeUndefined();

      const path = join(directory, (await records(directory))[0]);
      const record = JSON.parse(await readFile(path, "utf8"));
      record.rootStartTime = "0";
      await writeFile(path, JSON.stringify(record));
      await store.sweep();
      expect(await records(directory)).toEqual([]);
    } finally {
      if (stub.exitCode === null && stub.signalCode === null) { stub.kill("SIGKILL"); await once(stub, "exit"); }
    }
  });

  it("fences an old incarnation when a replacement uses the same live stub", async () => {
    const { directory, registration } = await fixture();
    const store = new SharedBrokerRegistrationStore(directory);
    const old = { ...registration, headless: true };
    const next = { ...old, registrationCapability: "next-capability", childId: "child-2", childPid: 22, childStartTime: "101" };

    await store.create(old);
    // execve preserves the root PID and start time; liveness alone does not permit takeover.
    await expect(store.create(next)).rejects.toThrow();
    await expect(store.remove({ ...old, registrationCapability: next.registrationCapability })).rejects.toThrow();
    await expect(store.verify(old)).resolves.toBeUndefined();
    await store.remove(old);
    await store.create(next);

    await expect(store.verify(old)).rejects.toThrow();
    await expect(store.remove(old)).rejects.toThrow();
    await expect(store.verify(next)).resolves.toBeUndefined();
  });

  it("leaves an incomplete registration fenced without blocking the startup sweep", async () => {
    const { directory, registration } = await fixture();
    const store = new SharedBrokerRegistrationStore(directory);
    await store.create(registration);
    const path = join(directory, (await records(directory))[0]);
    await writeFile(path, "{");
    await expect(store.sweep()).resolves.toBeUndefined();
    await expect(store.create(registration)).rejects.toThrow();
    expect(await readFile(path, "utf8")).toBe("{");
  });

  it("serializes registration operations across processes on the persistent pane lock", async () => {
    const { directory, registration } = await fixture();
    const store = new SharedBrokerRegistrationStore(directory);
    await store.create(registration);
    const [name] = await records(directory);
    const lock = join(directory, `${name}.lock`);
    const next = { ...registration, registrationCapability: "next-capability", childId: "child-2", childPid: 22, childStartTime: "101" };

    async function whileLocked(operation: () => Promise<unknown>) {
      const holder = spawn("/usr/bin/flock", ["-x", lock, "/bin/sh", "-c", "printf 'ready\\n'; read release"], { stdio: ["pipe", "pipe", "pipe"] });
      try {
        const [ready] = await once(holder.stdout!, "data");
        expect(String(ready)).toContain("ready");
        let settled = false;
        const result = operation().then(value => ({ value }), error => ({ error })).finally(() => { settled = true; });
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(settled).toBe(false);
        holder.stdin!.end("release\n");
        return await result;
      } finally {
        if (!holder.stdin?.destroyed) holder.stdin?.end("release\n");
        if (holder.exitCode === null && holder.signalCode === null) await once(holder, "exit");
      }
    }

    expect(await whileLocked(() => store.verify(registration))).toEqual({ value: undefined });
    expect(await whileLocked(() => store.sweep())).toEqual({ value: undefined });
    expect(await whileLocked(() => store.create(next))).toHaveProperty("error", expect.any(Error));
    expect(await whileLocked(() => store.remove(registration))).toEqual({ value: undefined });
    expect(await whileLocked(() => store.create(next))).toEqual({ value: undefined });
    await expect(store.remove(registration)).rejects.toThrow();
    await expect(store.verify(next)).resolves.toBeUndefined();
  });

  it("retains only a capability hash across broker restart and rejects a different identity", async () => {
    const { directory, registration } = await fixture();
    const first = new SharedBrokerRegistrationStore(directory);
    await first.create(registration);
    const files = await records(directory);
    expect(files).toHaveLength(1);
    expect(await readFile(join(directory, files[0]), "utf8")).not.toContain(registration.registrationCapability);
    const replacement = new SharedBrokerRegistrationStore(directory);
    await expect(replacement.verify({ ...registration, attachment: "reattach" })).resolves.toBeUndefined();
    await expect(replacement.verify({ ...registration, registrationCapability: "wrong", attachment: "reattach" })).rejects.toThrow();
    await expect(replacement.verify({ ...registration, childPid: 22, attachment: "reattach" })).rejects.toThrow();
    await expect(replacement.verify({ ...registration, core: { ...registration.core, generation: "1:11" }, attachment: "reattach" })).rejects.toThrow();
    // A lost initial acknowledgement may cause the same live stub to retry.
    await expect(replacement.create(registration)).resolves.toBeUndefined();
    await expect(replacement.create({ ...registration, registrationCapability: "wrong" })).rejects.toThrow();
    await expect(replacement.create({ ...registration, childPid: 22 })).rejects.toThrow();
    await expect(replacement.create({ ...registration, core: { ...registration.core, generation: "1:11" } })).rejects.toThrow();
    await expect(replacement.verify(registration)).resolves.toBeUndefined();
    await replacement.remove(registration);
    await expect(replacement.verify({ ...registration, attachment: "reattach" })).rejects.toThrow();
  });
});
