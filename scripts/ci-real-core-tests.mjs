import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

// A failure can contain private extension source in its stack or captured stderr.
// Keep the full Vitest report local and print only fixed filenames and counts.
const groups = {
  tui: [
    ["rpc-pane-attach.integration.test.ts", 2],
    ["rpc-pane-incompatible-registration.integration.test.ts", 2],
    ["rpc-headless-startup-notice.integration.test.ts", 2],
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
const start = Date.now();
try {
  const result = spawnSync(process.execPath, [
    "node_modules/vitest/vitest.mjs", "run", ...[...expected.keys()].map(name => `test/${name}`),
    "--reporter=json", "--outputFile", reportPath,
  ], { stdio: "ignore" });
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
      const phases = ["setup", "history", "primer-scroll", "primer-prompt", "attach-model", "initial-frame", "size-probe", "initial-follow", "real-prompt", "first-chunk", "first-frame", "first-follow", "follow-geometry", "release-hold", "repin"];
      const messages = Array.isArray(test?.failureMessages) ? test.failureMessages : [];
      const phase = status === "failed" ? phases.find(value => messages.some(message => typeof message === "string" && message.includes(`LPT3027_PHASE=${value}\n`))) : undefined;
      console.log(`core-history diagnostic: ${status}, phase=${phase ?? "unknown"}`);
      if (phase === "initial-follow") {
        const numeric = "-?(?:0|[1-9]\\d*)(?:\\.\\d+)?(?:e[+-]?\\d+)?";
        const token = new RegExp(`^LPT3027_INITIAL_FOLLOW=(${numeric}),(${numeric}),([01])$`);
        const samples = messages.flatMap(message => typeof message === "string" ? message.split("\n").map(line => token.exec(line)).filter(Boolean) : []);
        if (samples.length === 1) {
          const offset = Number(samples[0][1]);
          const end = Number(samples[0][2]);
          if (Number.isFinite(offset) && Number.isFinite(end)) {
            console.log(`core-history initial-follow: offset=${offset} end=${end} follow=${samples[0][3] === "1" ? 1 : 0}`);
          }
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
