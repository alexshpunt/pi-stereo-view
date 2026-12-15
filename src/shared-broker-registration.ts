import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, readdir, realpath, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { SharedPaneRegister } from "./rpc-pane-broker-contract.ts";

const MAX_REGISTRATION_BYTES = 64 * 1024;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

async function rootStartTime(pid: number): Promise<string | null> {
  let text: string;
  try { text = await readFile(`/proc/${pid}/stat`, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ESRCH") return null;
    throw error;
  }
  const end = text.lastIndexOf(")");
  const fields = end < 0 ? [] : text.slice(end + 1).trim().split(/\s+/);
  if (!text.startsWith(`${pid} (`) || !/^\d+$/.test(fields[19] ?? "") || !fields[0]) throw new Error("Invalid stub process identity");
  return /^(Z|X|x)$/.test(fields[0]) ? null : fields[19];
}

function persisted(registration: SharedPaneRegister, startTime: string) {
  return {
    paneId: registration.paneId,
    capabilityHash: digest(registration.registrationCapability),
    core: { endpoint: registration.core.endpoint, generation: registration.core.generation },
    rootPid: registration.rootPid,
    rootStartTime: startTime,
    childId: registration.childId,
    childPid: registration.childPid,
    childStartTime: registration.childStartTime,
    sessionId: registration.sessionId,
    sessionFile: registration.sessionFile,
    headless: registration.headless,
  };
}

type StoredRegistration = ReturnType<typeof persisted>;
class InvalidRegistrationError extends Error {}

/** Broker-owned binding survives broker death. Live Core, child and session checks
 * remain mandatory; this store proves only continuity of the registration. */
export class SharedBrokerRegistrationStore {
  private readonly directory: string;

  constructor(directory: string) { this.directory = directory; }

  private async path(paneId: string) {
    const directory = await lstat(this.directory);
    if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o077) !== 0 ||
        await realpath(this.directory) !== this.directory) throw new Error("Unsafe shared broker registration directory");
    if (!paneId) throw new Error("Invalid pane registration identity");
    return join(this.directory, `pane-${digest(paneId)}.json`);
  }

  // The broker and a retiring stub are separate processes. Keep the lock file
  // permanently: unlinking it would let another process lock a different inode.
  private async locked<T>(path: string, action: () => Promise<T>): Promise<T> {
    const lock = await open(`${path}.lock`, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try {
      const stat = await lock.stat();
      if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error("Unsafe pane registration lock");
      const holder = spawn("/usr/bin/flock", ["-x", "/proc/self/fd/3", "/bin/sh", "-c", "printf x; cat >/dev/null"],
        { stdio: ["pipe", "pipe", "ignore", lock.fd] });
      const stdin = holder.stdin!;
      const stdout = holder.stdout!;
      stdin.on("error", () => { /* An exited holder is reported below. */ });
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        holder.once("error", reject);
        holder.once("exit", (code, signal) => resolve({ code, signal }));
      });
      try {
        await Promise.race([
          new Promise<void>(resolve => stdout.once("data", () => resolve())),
          exited.then(() => { throw new Error("Pane registration lock holder exited before acquisition"); }),
        ]);
        const result = await action();
        stdin.end();
        const status = await exited;
        if (status.code !== 0 || status.signal) throw new Error("Pane registration lock holder failed");
        return result;
      } finally {
        stdin.end();
        await exited.catch(() => {});
      }
    } finally { await lock.close(); }
  }

  private async read(path: string): Promise<StoredRegistration> {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || stat.size > MAX_REGISTRATION_BYTES) {
        throw new InvalidRegistrationError("Unsafe pane registration");
      }
      let actual: unknown;
      try { actual = JSON.parse(await file.readFile("utf8")); }
      catch (error) {
        if (error instanceof SyntaxError) throw new InvalidRegistrationError("Invalid pane registration");
        throw error;
      }
      if (!actual || typeof actual !== "object" || Array.isArray(actual)) throw new InvalidRegistrationError("Invalid pane registration");
      const record = actual as StoredRegistration;
      if (typeof record.paneId !== "string" || !record.paneId || path !== await this.path(record.paneId) ||
          !Number.isSafeInteger(record.rootPid) || record.rootPid <= 0 ||
          typeof record.rootStartTime !== "string" || !/^\d+$/.test(record.rootStartTime)) {
        throw new InvalidRegistrationError("Invalid pane registration identity");
      }
      return record;
    } finally { await file.close(); }
  }

  private async dead(record: StoredRegistration): Promise<boolean> {
    return await rootStartTime(record.rootPid) !== record.rootStartTime;
  }

  /** Remove records whose original stub has exited or whose PID was reused. */
  async sweep(): Promise<void> {
    for (const name of await readdir(this.directory)) {
      if (!/^pane-[a-f0-9]{64}\.json$/.test(name)) continue;
      const path = join(this.directory, name);
      await this.locked(path, async () => {
        try {
          const record = await this.read(path);
          if (await this.dead(record)) await unlink(path);
        } catch (error) {
          // A corrupt record remains fenced; another process may have removed it.
          if (!(error instanceof InvalidRegistrationError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      });
    }
  }

  async create(registration: SharedPaneRegister) {
    if (!registration.registrationCapability) throw new Error("Invalid pane registration capability");
    const path = await this.path(registration.paneId);
    await this.locked(path, async () => {
      const startTime = await rootStartTime(registration.rootPid);
      if (!startTime) throw new Error("Pane stub is not live");
      const data = JSON.stringify(persisted(registration, startTime));
      if (Buffer.byteLength(data) > MAX_REGISTRATION_BYTES) throw new Error("Pane registration is too large");
      let file;
      try { file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const previous = await this.read(path);
        if (!await this.dead(previous)) {
          // The broker may have persisted the registration and died before the
          // stub received its acknowledgement. Accept only the exact same live
          // registration; a different capability or identity remains fenced.
          if (JSON.stringify(previous) === data) return;
          throw new Error("Pane stub is already registered");
        }
        await unlink(path);
        file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      }
      try { await file.writeFile(data); await file.sync(); }
      finally { await file.close(); }
    });
  }

  private async verifyLocked(path: string, registration: SharedPaneRegister) {
    const actual = await this.read(path);
    const startTime = await rootStartTime(registration.rootPid);
    if (!startTime || JSON.stringify(actual) !== JSON.stringify(persisted(registration, startTime))) throw new Error("Pane registration changed");
  }

  async verify(registration: SharedPaneRegister) {
    if (!registration.registrationCapability) throw new Error("Invalid pane registration capability");
    const path = await this.path(registration.paneId);
    await this.locked(path, () => this.verifyLocked(path, registration));
  }

  async remove(registration: SharedPaneRegister) {
    if (!registration.registrationCapability) throw new Error("Invalid pane registration capability");
    const path = await this.path(registration.paneId);
    await this.locked(path, async () => {
      await this.verifyLocked(path, registration);
      await unlink(path);
    });
  }
}
