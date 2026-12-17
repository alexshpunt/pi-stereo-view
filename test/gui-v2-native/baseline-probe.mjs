// Install in a disposable staged copy of the mod, never in the checkout.
// This records the actual previous frame's shaped runs, without changing layout.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [mod] = process.argv.slice(2);
if (!mod) throw new Error("Expected the staged Stereo mod directory");
const file = join(mod, "rpc-preview-view.js");
let source = readFileSync(file, "utf8");
const dot = 'paintRole(div().text_color(t.muted), this.bodyRole(column)).child("·")';
if (!source.includes('chat-work-dot-${member.id}')) {
  if (source.split(dot).length !== 2) throw new Error("Expected one reasoning separator text");
  source = source.replace(dot, 'paintRole(div().id(`chat-work-dot-${member.id}`).text_color(t.muted), this.bodyRole(column)).child("·")');
}
// Give only this work-row clock's painted pill its own ID. The ordinary clock
// ID also occurs elsewhere in the transcript. Do not select the sizing ink.
const workClock = 'this.activityClock(clock, t, member, false, fill, column)';
const clockSignature = 'activityClock(clock, t, row, action = false, surface = undefined, column = this.activity) {';
const pillPosition = '.absolute().right(right).top_0(),';
for (const [needle, label] of [[workClock, 'work clock'], [clockSignature, 'clock signature'], [pillPosition, 'clock pill']]) {
  if (source.split(needle).length !== 2) throw new Error(`Expected exactly one ${label}`);
}
source = source.replace(workClock, 'this.activityClock(clock, t, member, false, fill, column, `chat-work-clock-${member.id}`)')
  .replace(clockSignature, 'activityClock(clock, t, row, action = false, surface = undefined, column = this.activity, probeId = undefined) {')
  .replace(pillPosition, '.absolute().right(right).top_0().when(!!probeId, el => el.id(probeId)),');
const clockInk = "const ink = this.clockInk(label, column);";
if (source.split(clockInk).length !== 2) throw new Error("Expected exactly one visible clock ink");
source = source.replace(clockInk, 'const ink = this.clockInk(label, column).id(`baseline-${column.id}-${row.id}-clock-ink`);');
const statusCall = 'this.activityStatusDot(strong ? rpcSignalColor(t, color) : rpcStatusColor(t, color), size, active)';
const statusSignature = 'activityStatusDot(color, size, active) {';
const statusInk = '.child(div().size(size).rounded_full().bg(color));';
for (const part of [statusCall, statusSignature, statusInk]) {
  if (source.split(part).length !== 2) throw new Error(`Expected one status probe anchor: ${part}`);
}
source = source.replace(statusCall, 'this.activityStatusDot(strong ? rpcSignalColor(t, color) : rpcStatusColor(t, color), size, active, probeId)')
  .replace('paintCallStatus: (color, size, active, strong) =>', 'paintCallStatus: (color, size, active, strong, probeId) =>')
  .replace(statusSignature, 'activityStatusDot(color, size, active, probeId) {')
  .replace(statusInk, '.child(div().when(!!probeId, el => el.id(`${probeId}-painted-dot`)).size(size).rounded_full().bg(color));');
const callFile = join(mod, 'tool-renderers/call-label.js');
let callSource = readFileSync(callFile, 'utf8');
const callStatus = 'ctx.paintCallStatus?.(color, queued ? 5 : 6, waiting, strong)';
if (callSource.split(callStatus).length !== 2) throw new Error('Expected one call status anchor');
callSource = callSource.replace(callStatus, 'ctx.paintCallStatus?.(color, queued ? 5 : 6, waiting, strong, ctx.baselineProbeId)');
writeFileSync(callFile, callSource);
const anchor = "  tick() {";
if (source.split(anchor).length !== 2) throw new Error("Expected exactly one Stereo tick method");
const probe = `
    if (this.ready && this.activity && this.shown() && typeof window.text_baselines === "function") {
      const members = [...this.reasoningGlides.keys()];
      const rows = members.map(id => ({
        id,
        row: window.text_baselines(\`chat-work-reasoning-row-\${id}\`),
        clock: window.text_baselines(\`chat-work-clock-\${id}\`),
        dot: window.text_baselines(\`chat-work-dot-\${id}\`),
        thought: window.text_baselines(\`chat-work-thought-\${id}\`),
      })).filter(row => row.row.length && row.thought.length);
      const parts = [];
      for (const column of this.visibleColumns()) {
        const candidates = [];
        for (const row of column.rows) {
          candidates.push({ row, inWork: false });
          for (const part of row.chatParts ?? []) {
            candidates.push({ row: part, inWork: false });
            for (const member of part.members ?? []) candidates.push({ row: member, inWork: part.kind === "work" });
          }
        }
        for (const { row, inWork } of candidates) {
          const base = "baseline-" + column.id + "-" + row.id;
          const call = base + (inWork ? "-work-call" : "-call");
          const delivery = base + (inWork ? "-work-delivery" : "-delivery");
          const ids = ["name", "duration", "separator", "exit", "status", "hint", "completion"].map(name => call + "-" + name)
            .concat(["title", "caption", "preview", "status"].map(name => delivery + "-" + name),
              ["label", "decision", "clock", "folder-label", "folder-path"].map(name => base + "-review-" + name),
              [base + "-clock-ink", base + "-notice-clock", "rpc-notice-text-" + row.id]);
          const text = ids.map(id => ({ id, runs: window.text_baselines(id) })).filter(part => part.runs.length);
          const bounds = typeof window.element_bounds === "function"
            ? [base + "-fold", call + "-painted-dot", call + "-status-box", call + "-name"].map(id => ({ id, bounds: window.element_bounds(id) })).filter(part => part.bounds)
            : [];
          if (text.length || bounds.length) parts.push({ column: column.id, row: row.id, kind: row.kind, inWork, text, bounds });
        }
      }
      const askIds = ["rpc-ask-tab-0-number", "rpc-ask-tab-0-label", "rpc-ask-footer-hint",
        "rpc-ask-cancel-label", "rpc-ask-continue-label", "rpc-ask-option-0-label", "rpc-ask-option-0-description"];
      const askText = askIds.map(id => ({ id, runs: window.text_baselines(id) })).filter(part => part.runs.length);
      const askBounds = typeof window.element_bounds === "function"
        ? ["rpc-ask-option-0-mark", "rpc-ask-option-0-label"].map(id => ({ id, bounds: window.element_bounds(id) })).filter(part => part.bounds)
        : [];
      const value = JSON.stringify({pane: props()?.pane, rows, parts, askText, askBounds});
      if (value !== this.nativeBaselineProbeValue) {
        this.nativeBaselineProbeValue = value;
        setShared("stereo-native.baselines", value);
      }
    }
`;
writeFileSync(file, source.replace(anchor, anchor + probe));
