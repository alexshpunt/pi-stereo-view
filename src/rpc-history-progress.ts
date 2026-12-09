import { readdir, readFile, stat } from "node:fs/promises";
import type { SessionBoundary } from "./rpc-history-jsonl.ts";

export const HISTORY_IDLE_MS = 10_000;

export class HistoryStalled extends Error {
  constructor(phase: string) { super(`No progress for 10 seconds while ${phase}.`); }
}

/** A watchdog measures time since real progress, never total wall-clock time. */
export async function progressing<T>(phase: string, work: (signal: AbortSignal, progress: (value: number) => void) => Promise<T>,
  notify?: (value: number) => void): Promise<T> {
  const abort = new AbortController();
  let high = 0;
  let timer: ReturnType<typeof setTimeout>;
  const stalled = new Promise<never>((_resolve, reject) => {
    const timeout = () => {
      const error = new HistoryStalled(phase);
      reject(error);
      abort.abort(error);
    };
    timer = setTimeout(timeout, HISTORY_IDLE_MS);
  });
  try {
    return await Promise.race([stalled, work(abort.signal, value => {
      if (abort.signal.aborted || !Number.isSafeInteger(value) || value <= high) return;
      high = value;
      timer.refresh();
      notify?.(value);
    })]);
  } finally {
    clearTimeout(timer!);
    abort.abort();
  }
}

/** Only looks at the owned child and advances on reads of the staged session inode. */
export function watchPiHistoryRead(pid: number, boundary: SessionBoundary, signal: AbortSignal, progress: (value: number) => void) {
  const path = `/proc/${pid}`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function poll() {
    if (signal.aborted) return;
    try {
      const names = await readdir(`${path}/fd`);
      let position = 0;
      for (const fd of names) {
        if (signal.aborted) return;
        const info = await stat(`${path}/fd/${fd}`).catch(() => undefined);
        if (!info || info.dev !== boundary.dev || info.ino !== boundary.ino) continue;
        const fdinfo = await readFile(`${path}/fdinfo/${fd}`, "utf8").catch(() => "");
        const confirm = await stat(`${path}/fd/${fd}`).catch(() => undefined);
        if (confirm?.dev !== boundary.dev || confirm.ino !== boundary.ino) continue;
        const offset = Number(/^pos:\s*(\d+)$/m.exec(fdinfo)?.[1]);
        if (Number.isSafeInteger(offset)) position = Math.max(position, Math.min(boundary.size, offset));
      }
      if (!signal.aborted) progress(position);
    } catch { /* The owning child exited or procfs is unavailable; only its real handshake can advance now. */ }
    if (!signal.aborted) timer = setTimeout(poll, 75).unref();
  }
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  void poll();
}
