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
