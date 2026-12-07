import { mkdir, rename, rmdir, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";

/*
 * The lock that Herdr Settings' host (`settings-host/src/json-store.mjs` in the pierdr repository) takes around every
 * write to `transcript.json`: a directory `<file>.lock`, created exclusively, stale after 10 s. Pi's own save takes
 * the same lock, so a save from the pane and a save from Settings cannot overwrite each other half-way.
 * A stale lock is broken under a short `<file>.lock.break` mutex that re-checks the age, so two writers that both
 * find the lock stale cannot both take it. Keep the two implementations in step.
 */
const STALE_MS = 10_000;
const WAIT_MS = 3_000;

const isStale = async (dir: string): Promise<boolean> => Date.now() - (await stat(dir)).mtimeMs > STALE_MS;
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function breakStale(lockDir: string): Promise<void> {
  const breakDir = lockDir + ".break";
  try { await mkdir(breakDir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    try {
      if (await isStale(breakDir)) {
        const grave = `${breakDir}.${randomUUID()}.old`;
        await rename(breakDir, grave).then(() => rmdir(grave), () => undefined);
      }
    } catch { /* the breaker finished meanwhile */ }
    return;
  }
  try { if (await isStale(lockDir)) await rmdir(lockDir); }
  catch { /* gone, or replaced by a fresh lock: nothing to break */ }
  finally { await rmdir(breakDir).catch(() => undefined); }
}

/** Run `action` while holding `<file>.lock`; fails with `LOCKED` after waiting three seconds for another writer. */
export async function withFileLock<T>(file: string, action: () => Promise<T>): Promise<T> {
  const lockDir = file + ".lock";
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    try { await mkdir(lockDir); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try { if (await isStale(lockDir)) { await breakStale(lockDir); continue; } } catch { continue; }
      if (Date.now() > deadline) throw Object.assign(new Error("Another writer holds the preferences file; try again."), { code: "LOCKED" });
      await pause(15 + Math.random() * 25);
    }
  }
  try { return await action(); }
  finally { await rmdir(lockDir).catch(() => undefined); }
}
