const WRITER_IDLE_MS = 10_000;
const WRITER_MAX_MS = 90_000;
const WRITER_SAMPLE_MS = 1_000;

function writerCpu(stat) {
  // Field 2 (comm) may contain spaces and closing parentheses. Split after its final ')'.
  const close = stat?.lastIndexOf(")") ?? -1;
  if (close < 0) return;
  const fields = stat.slice(close + 2).trim().split(/\s+/);
  const values = [fields[11], fields[12], fields[19]];
  if (values.some(value => !/^\d+$/.test(value ?? ""))) return;
  const [user, kernel, started] = values.map(Number);
  const ticks = user + kernel;
  if (Number.isSafeInteger(ticks) && Number.isSafeInteger(started)) return { ticks, started };
}

/** Before get_state, stock Pi can load extensions without emitting any RPC events. */
export function watchPiWriter({ readStat, onTimeout }) {
  let stopped = false;
  let previous;
  let sampleTimer;
  const idleTimer = setTimeout(expire, WRITER_IDLE_MS, "idle");
  const capTimer = setTimeout(expire, WRITER_MAX_MS, "cap");

  function stop() {
    stopped = true;
    clearTimeout(idleTimer);
    clearTimeout(capTimer);
    clearTimeout(sampleTimer);
  }

  function expire(kind) {
    if (stopped) return;
    stop();
    onTimeout(kind);
  }

  function output() {
    if (!stopped) idleTimer.refresh();
  }

  async function sample() {
    const current = writerCpu(await readStat());
    if (stopped) return;
    if (current) {
      if (!previous) previous = current;
      else if (current.started === previous.started && current.ticks > previous.ticks) {
        previous = current;
        output();
      }
    }
    sampleTimer = setTimeout(sample, WRITER_SAMPLE_MS);
  }

  void sample();
  return { output, stop };
}
