import { WAIT_LIMIT_MS } from "./rpc-wait-limit.mjs";

export class HistoryStalled extends Error {
  constructor(phase: string) { super(`No progress for ${WAIT_LIMIT_MS / 1000} seconds while ${phase}.`); }
}

/** A watchdog measures time since real progress, never total wall-clock time. */
export async function progressing<T>(phase: string, work: (signal: AbortSignal, progress: (value: number) => void) => Promise<T>,
  notify?: (value: number) => void, signal?: AbortSignal, watchdog = true): Promise<T> {
  signal?.throwIfAborted();
  const abort = new AbortController();
  let high = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: () => void = () => {};
  const stalled = new Promise<never>((_resolve, reject) => {
    const timeout = () => {
      const error = new HistoryStalled(phase);
      reject(error);
      abort.abort(error);
    };
    if (watchdog) timer = setTimeout(timeout, WAIT_LIMIT_MS);
    cancel = () => { reject(signal!.reason); abort.abort(signal!.reason); };
    signal?.addEventListener("abort", cancel, { once: true });
  });
  try {
    return await Promise.race([stalled, work(abort.signal, value => {
      if (abort.signal.aborted || !Number.isSafeInteger(value) || value <= high) return;
      high = value;
      timer?.refresh();
      notify?.(value);
    })]);
  } finally {
    signal?.removeEventListener("abort", cancel);
    clearTimeout(timer);
    abort.abort();
  }
}
