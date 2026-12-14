import type { ChildProcess } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

/** Track pane groups, including descendants left after a supervisor exits. */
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
    const signal = (child: ChildProcess, value: NodeJS.Signals | 0): boolean => {
      if (!child.pid) return false;
      try { process.kill(-child.pid, value); return true; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
        throw error;
      }
    };
    let alive = pending.map(([child]) => child).filter(child => signal(child, "SIGTERM"));
    let closed = false;
    void Promise.all(pending.map(([, done]) => done)).then(() => { closed = true; });
    const forceAt = performance.now() + 3_000;
    const deadline = forceAt + 3_000;
    let forced = false;
    while (alive.length || !closed) {
      alive = alive.filter(child => signal(child, 0));
      if (!alive.length && closed) break;
      if (performance.now() >= deadline) throw new Error("Pane descendants did not exit during teardown");
      if (!forced && performance.now() >= forceAt) {
        alive = alive.filter(child => signal(child, "SIGKILL"));
        forced = true;
      }
      await sleep(25);
    }
    this.processes.clear();
  }
}
