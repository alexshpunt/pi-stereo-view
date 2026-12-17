import { appendFileSync } from "node:fs";

export const HISTORY_METRICS = process.env.PI_STEREO_HISTORY_METRICS === "1";
const metricsPath = process.env.PI_STEREO_HISTORY_METRICS_PATH;

/** Opt-in private diagnostics: pass only phase names, counters, row identities and viewport offsets. */
export function historyMetric(packet: object) {
  if (!HISTORY_METRICS) return;
  const line = JSON.stringify({ at: Date.now(), ...packet }) + "\n";
  if (!metricsPath) { process.stderr.write(line); return; }
  try { appendFileSync(metricsPath, line, { mode: 0o600 }); } catch { /* Diagnostics never affect the session. */ }
}
