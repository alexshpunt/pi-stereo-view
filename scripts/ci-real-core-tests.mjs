import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

// A failure can contain private extension source in its stack or captured stderr.
// Keep the full Vitest report local and print only fixed filenames and counts.
const groups = {
  tui: [
    ["rpc-pane-attach.integration.test.ts", 2],
    ["rpc-pane-incompatible-registration.integration.test.ts", 2],
    ["rpc-headless-startup-notice.integration.test.ts", 2],
    ["rpc-pane-headless.integration.test.ts", 19],
    ["rpc-headless-message-queue.integration.test.ts", 3],
    ["rpc-pane-shared-storage-real-core.integration.test.ts", 2],
  ],
  gui: [
    ["rpc-gui-v2-core-history.integration.test.ts", 1],
    ["rpc-gui-v2-full-history.integration.test.ts", 1],
  ],
};
const group = process.argv[2];
if (!Object.hasOwn(groups, group)) throw new Error("Specify tui or gui real Core tests");
const expected = new Map(groups[group]);
const dir = mkdtempSync(join(tmpdir(), "stereo-ci-report-"));
const reportPath = join(dir, "report.json");
const samplePath = join(dir, "follow-samples.txt");
const richSamplePath = join(dir, "rich-follow-samples.txt");
const start = Date.now();
try {
  const result = spawnSync(process.execPath, [
    "node_modules/vitest/vitest.mjs", "run", ...[...expected.keys()].map(name => `test/${name}`),
    "--reporter=json", "--outputFile", reportPath,
  ], { stdio: "ignore", env: { ...process.env, LPT3027_SAMPLE_PATH: samplePath, LPT3027_RICH_SAMPLE_PATH: richSamplePath } });
  let report;
  try { report = JSON.parse(readFileSync(reportPath, "utf8")); }
  catch { throw new Error("Vitest did not produce a readable report; reproduce locally for diagnostics."); }
  let passed = result.status === 0;
  for (const [name, count] of expected) {
    const suites = (report.testResults ?? []).filter(suite => basename(suite.name) === name);
    const cases = suites.flatMap(suite => suite.assertionResults ?? []);
    const passing = cases.filter(test => test.status === "passed").length;
    console.log(`${name}: ${passing}/${count} passed`);
    if (name === "rpc-gui-v2-core-history.integration.test.ts") {
      const test = suites.length === 1 && cases.length === 1 && cases[0].fullName === "loads sparse history, scrolls it and continues streaming through a real Core and Pi" ? cases[0] : undefined;
      const status = test?.status === "passed" ? "passed" : test?.status === "failed" ? "failed" : test?.status === "pending" || test?.status === "skipped" ? "skipped" : "unknown";
      const phases = ["setup", "history", "primer-scroll", "primer-prompt", "primer-settle", "timer-order", "attach-model", "initial-frame", "size-probe", "initial-follow", "real-prompt", "first-chunk", "first-frame", "first-follow", "follow-geometry", "release-hold", "repin", "rich-thinking", "rich-tool-one", "rich-tool-two", "rich-text", "rich-wheel", "rich-release", "rich-jump", "rich-repin"];
      const messages = Array.isArray(test?.failureMessages) ? test.failureMessages : [];
      const phase = status === "failed" ? phases.find(value => messages.some(message => typeof message === "string" && message.includes(`LPT3027_PHASE=${value}\n`))) : undefined;
      console.log(`core-history diagnostic: ${status}, phase=${phase ?? "unknown"}`);
      if (test) {
        // Print only a bounded, fixed-schema set of synthetic geometry samples.
        try {
          const info = statSync(richSamplePath);
          if (info.isFile() && info.size <= 1024) {
            const numeric = "-?(?:0|[1-9]\\d*)(?:\\.\\d+)?(?:e[+-]?\\d+)?";
            const pattern = new RegExp(`^(text|wheel[123]|hold|repin),(${numeric}),(${numeric}),([01])$`);
            const lines = readFileSync(richSamplePath, "utf8").trimEnd().split("\n");
            const labels = ["text", "wheel1", "wheel2", "wheel3", "hold", "repin"];
            const samples = lines.map(line => pattern.exec(line));
            if (samples.length <= labels.length && samples.every((sample, index) => sample && sample[1] === labels[index] &&
              Number.isFinite(Number(sample[2])) && Number.isFinite(Number(sample[3])))) {
              for (const sample of samples) console.log(`core-history synthetic ${sample[1]}: offset=${Number(sample[2])} end=${Number(sample[3])} follow=${sample[4]}`);
            }
          }
        } catch { /* Missing diagnostic is not evidence. */ }
        let match;
        try {
          const info = statSync(samplePath);
          if (info.isFile() && info.size <= 256) {
            const numeric = "-?(?:0|[1-9]\\d*)(?:\\.\\d+)?(?:e[+-]?\\d+)?";
            const sample = `(${numeric}),(${numeric}),([01])`;
            match = new RegExp(`^${sample};${sample}\\n(?![\\s\\S])`).exec(readFileSync(samplePath, "utf8"));
          }
        } catch { /* Missing diagnostic is reported as unknown. */ }
        const values = match && [1, 2, 4, 5].map(index => Number(match[index]));
        if (match && values && values.every(Number.isFinite)) {
          console.log(`core-history early: offset=${values[0]} end=${values[1]} follow=${match[3]}`);
          console.log(`core-history late: offset=${values[2]} end=${values[3]} follow=${match[6]}`);
        } else {
          console.log("core-history samples: unknown");
        }
      }
    }
    if (suites.length !== 1 || cases.length !== count || passing !== count) passed = false;
  }
  console.log(`Real Core/Pi test duration: ${((Date.now() - start) / 1000).toFixed(1)}s`);
  if (!passed) throw new Error("Real Core/Pi tests failed or were skipped; reproduce locally for diagnostics.");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
