import type { ChildProcess } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

/** Track every pane process group, including those whose supervisor crashed. */
export class PaneTestProcesses {
  private readonly processes = new Map<ChildProcess, Promise<void>>();

  track(child: ChildProcess): ChildProcess {
    const closed = new Promise<void>(resolve => {
      child.once("error", () => { /* close also follows a failed spawn */ });
      child.once("close", () => resolve());
    });
    this.processes.set(child, closed);
    return child;
  }

  async stop(): Promise<void> {
    const pending = [...this.processes.entries()];
    if (!pending.length) return;
    const signalGroup = (child: ChildProcess, signal: NodeJS.Signals | 0): boolean => {
      if (!child.pid) return false;
      try { process.kill(-child.pid, signal); return true; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
        throw error;
      }
    };
    // All panes are detached group leaders. Some descendants do not inherit
    // the pane's pipes, so close alone is not enough to prove they stopped.
    for (const [child] of pending) {
      if (child.exitCode === null && child.signalCode === null) signalGroup(child, "SIGTERM");
    }
    let closed = false;
    void Promise.all(pending.map(([, done]) => done)).then(() => { closed = true; });
    const deadline = performance.now() + 6_000;
    const forceAt = performance.now() + 3_000;
    let forced = false;
    while (true) {
      const alive = pending.filter(([child]) => signalGroup(child, 0));
      if (closed && !alive.length) break;
      if (performance.now() >= deadline) throw new Error("Pane descendants did not exit during teardown");
      if (!forced && performance.now() >= forceAt) {
        // Never signal a group after its leader was reaped: its numeric ID
        // could have been reused by an unrelated process group.
        for (const [child] of alive) {
          if (child.exitCode === null && child.signalCode === null) signalGroup(child, "SIGKILL");
        }
        forced = true;
      }
      await sleep(25);
    }
    this.processes.clear();
  }
}
