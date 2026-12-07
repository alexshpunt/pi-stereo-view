import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function replaceOne(source, expected, replacement) {
  if (source.indexOf(expected) === -1 || source.indexOf(expected) !== source.lastIndexOf(expected)) {
    throw new Error(`Benchmark adapter expected exactly one: ${expected}`);
  }
  return source.replace(expected, replacement);
}

const [directory] = process.argv.slice(2);
if (!directory) throw new Error("Provide the freshly staged Stereo View mod directory.");
const file = join(directory, "rpc-preview-view.js");
const source = readFileSync(file, "utf8");
const split = source.includes("  renderColumn(column, t,");
const original = split
  ? "range => rows.slice(range.start, range.end).map(row => this.row(column, row, t))"
  : "range => rows.slice(range.start, range.end).map(row => this.row(row, t, typography))";
const traced = split
  ? 'range => benchTraceRows(this, activity ? "activity" : "chat", column, rows, range, GAP, row => this.row(column, row, t))'
  : 'range => benchTraceRows(this, "history", this, rows, range, GAP, row => this.row(row, t, typography))';
copyFileSync(new URL("./mod-probe.js", import.meta.url), join(directory, "bench-probe.js"));
const tipViewport = "const viewport = div().relative().w_full().h(viewportHeight)";
const tipProbe = '.on_mouse_move(event => benchOrigin(this, activity ? "activity" : "chat", event))';
const oldViewport = 'const area = div().id("rpc-history-area")';
const oldProbe = '.on_mouse_move(event => benchOrigin(this, "history", event))';
let staged = replaceOne(source, original, traced);
if (split) {
  staged = replaceOne(staged, tipViewport, tipViewport + tipProbe);
  const header = "header.child(Button.new(`rpc-tool-${row.id}`).flex_1().min_w(0).h(activity?.height ?? callLabelHeight(row, legacyLabel)).justify_start()";
  staged = replaceOne(staged, header, header + '\n        .when(activityRow && (row.name === "bash" || row.name === "codemode"), button => button.on_mouse_move(event => benchHeader(this, column, row, event)))');
} else {
  staged = replaceOne(staged, oldViewport, oldViewport + oldProbe);
  // R13 renamed the error color. Preserve historical row shapes when replaying
  // a failed tool on the same host; a missing color aborts the whole range.
  staged = replaceOne(staged, "t.danger ?? t.error", "t.danger ?? t.error ?? t.blocked ?? t.muted");
}
writeFileSync(file, 'import { installProbe, traceRows as benchTraceRows, traceViewportOrigin as benchOrigin, traceToolHeader as benchHeader } from "./bench-probe.js";\n'
  + staged + "\ninstallProbe(RpcPreviewView, GAP);\n");
