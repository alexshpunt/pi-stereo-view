/** Offline saved history shared by the broker, renderer and native visual checks. */
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { fixtureImage } from "./rpc-tool-details-session.ts";

const sessionId = "00000000-0000-4000-8000-000000002207";
const start = Date.UTC(2026, 11, 6, 10, 14, 20);
const text = (value: string) => ({ type: "text", text: value });
const source = "export const capacity = 24;\nexport const unit = 'trays';";
const diff = "-1 export const capacity = 18;\n+1 export const capacity = 24;\n 2 export const unit = 'trays';";
const shellCwd = "/workspace/greenhouse";
const shellCommand = "npm run check:inventory";
const shellOutput = "\x1b[32mPASS\x1b[0m  checked the staging trays\n\x1b[31mFAIL\x1b[0m  east bench has no label\n";
const longOutput = Array.from({ length: 72 }, (_, i) =>
  `${String(i + 1).padStart(3, "0")} │ Tray inventoried; ready for the next greenhouse rotation.`,
).join("\n");

export function guiV2RegressionSession(cwd: string, provider = "rpc-preview-fixture", model = "fixture") {
  const entries: object[] = [{ type: "session", version: 3, id: sessionId, timestamp: new Date(start).toISOString(), cwd }];
  let parentId: string | null = null;

  function append(entry: object) {
    const id = entries.length.toString(16).padStart(8, "0");
    const timestamp = start + entries.length * 1000;
    entries.push({ id, parentId, timestamp: new Date(timestamp).toISOString(), ...entry });
    parentId = id;
  }
  function message(value: object, recorded = true) {
    append({ type: "message", message: { ...value, ...(recorded ? { timestamp: start + entries.length * 1000 } : {}) } });
  }
  function assistant(content: object[], stopReason: string, input: number, output: number) {
    message({ role: "assistant", api: "openai-completions", provider, model, content, stopReason,
      usage: { input, output, cacheRead: 32, cacheWrite: 0, totalTokens: input + output + 32,
        cost: { input: 0.0007, output: 0.0023, cacheRead: 0.0001, cacheWrite: 0, total: 0.0031 } } });
  }
  function call(id: string, name: string, args: object) {
    return { type: "toolCall", id, name, arguments: args };
  }
  function toolStart(id: string) {
    append({ type: "custom", customType: "pi-agent-transcript/tool-start",
      data: { toolCallId: id, time: start + entries.length * 1000 } });
  }
  function result(id: string, name: string, content: object[], extra: object = {}) {
    message({ role: "toolResult", toolCallId: id, toolName: name, content, isError: false, durationMs: 480, ...extra });
  }

  message({ role: "user", content: "Check the greenhouse inventory before opening the east bench." });
  assistant([
    { type: "thinking", thinking: "**Check the inventory**\n\nCompare the recorded capacity with the labels on the trays." },
    { type: "thinking", thinking: "Hidden fixture thought.", redacted: true },
    call("inventory-script", "codemode", { code: [
      'const sample = await tools.read({ path: "capacity.ts" });',
      'await tools.replace({ path: "capacity.ts", at: "18", text: "24" });',
      "text(sample);",
      'return { status: "ready" };',
    ].join("\n") }),
  ], "toolUse", 186, 36);
  toolStart("inventory-script");
  const nested = [
    { id: "inventory-script/read", name: "read", args: { path: "capacity.ts" }, durationMs: 41,
      result: { content: [text(source)], isError: false } },
    { id: "inventory-script/replace", name: "replace", args: { path: "capacity.ts", at: "18", text: "24" }, durationMs: 64,
      result: { content: [text("Capacity updated.")], details: { diff, firstChangedLine: 1 }, isError: false } },
  ];
  append({ type: "custom", customType: "ide-nested-results", data: {
    parentToolCallId: "inventory-script", parentToolName: "codemode", cwd: shellCwd, calls: nested,
  } });
  result("inventory-script", "codemode", [text("Script completed\nWall time 0.4 seconds\nOutput:\n"),
    text('==> text 1/2 <==\nInventory read.\n==> text 2/2 <==\n{"status":"ready"}\n<console_output>\nChecked two tray labels.\n</console_output>')], {
    nestedCalls: { complete: true, calls: nested.map(child => ({ id: child.id, name: child.name,
      arguments: child.args, durationMs: child.durationMs, status: "ok" })) },
  });
  message({ role: "user", content: '<hc from="workstation/t1 report">The labels are ready for a second check.</hc>' }, false);
  assistant([call("inventory-check", "bash", { command: shellCommand, cwd: shellCwd })], "toolUse", 231, 15);
  toolStart("inventory-check");
  result("inventory-check", "bash", [text(shellOutput)], {
    isError: true, durationMs: 812, details: { shell: "Bash", shellFamily: "posix", command: shellCommand,
      cwd: shellCwd, status: "completed", exitCode: 4, elapsedMs: 812, output: shellOutput },
  });
  assistant([text("## Inventory check\n\nThe trays are ready. **One bench label is missing.**")], "stop", 282, 32);

  message({ role: "user", content: "Save the capacity report and show the tray chart." });
  assistant([
    call("inventory-read", "read", { path: "capacity.ts", offset: 1, limit: 12 }),
    call("inventory-write", "write", { path: "report.ts", content: source }),
    call("inventory-replace", "replace", { path: "report.ts", at: "18", text: "24" }),
    call("inventory-chart", "render_chart", { path: "tray-chart.png" }),
    call("inventory-export", "inventory_export", { path: "report.txt", summarize: false }),
  ], "toolUse", 311, 54);
  toolStart("inventory-read");
  result("inventory-read", "read", [text(source)], { details: { rows: 2, encoding: "utf-8" } });
  toolStart("inventory-write");
  result("inventory-write", "write", [text("Wrote the capacity report.")]);
  toolStart("inventory-replace");
  result("inventory-replace", "replace", [text("Replaced one selection.")], { details: { diff, firstChangedLine: 1 } });
  toolStart("inventory-chart");
  result("inventory-chart", "render_chart", [fixtureImage, text("Tray capacity by bench.")]);
  toolStart("inventory-export");
  result("inventory-export", "inventory_export", [text(longOutput)]);
  assistant([text("The report is saved. The **tray chart** and the full inventory are in Activity.")], "stop", 365, 31);

  return entries.map(entry => JSON.stringify(entry)).join("\n") + "\n";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const target = process.argv[2];
  if (!target) throw new Error("Provide an output .jsonl path.");
  writeFileSync(target, guiV2RegressionSession(dirname(resolve(target)), process.argv[3], process.argv[4]));
}
