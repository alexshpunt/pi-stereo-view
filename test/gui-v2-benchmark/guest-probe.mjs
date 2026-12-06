import { appendFileSync } from "node:fs";
import { join } from "node:path";

export function sampleProcess(role) {
  const dir = process.env.STEREO_BENCH_TRACE;
  if (!dir) throw new Error("Guest probes require an isolated benchmark Core.");
  const file = join(dir, "guest.jsonl");
  const emit = (event, fields) => appendFileSync(file,
    JSON.stringify({ event, role, pid: process.pid, epochMs: Date.now(), ...fields }) + "\n", { mode: 0o600 });
  const sample = () => emit("process", { cpu: process.cpuUsage(), rssBytes: process.memoryUsage.rss() });
  sample();
  setInterval(sample, 125).unref();
  return (event, fn) => {
    const start = performance.now();
    const result = fn();
    if (result instanceof Promise) return result.finally(() => emit(event, { ms: performance.now() - start }));
    emit(event, { ms: performance.now() - start });
    return result;
  };
}
