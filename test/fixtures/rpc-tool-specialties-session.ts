/** Synthetic offline review data. Run: node test/fixtures/rpc-tool-specialties-session.ts /path/to/fixture.jsonl */
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { fixtureImage } from "./rpc-tool-details-session.ts";
import type { ContentBlock } from "../../src/rpc-preview-history.ts";

const t = (text: string): ContentBlock => ({ type: "text", text });
export const scriptSource = [
  'const examples = ["overview", "layout", "inventory"];',
  'const values = await Promise.all(examples.map(name => tools.read({ path: name + ".txt" })));',
  'const changed = await tools.replace({ path: "review.ts", at: "count = 6", text: "count = 8" });',
  'const command = await tools.remote_powershell({ command: "Get-Location", cwd: "ssh://workbench/C:/reports" });',
  'text(values.length);',
  'console.log("Prepared three preview samples.");',
  'return { changed, status: "ready" };',
  "",
  ...Array.from({ length: 356 }, (_, i) => "// Review checkpoint " + String(i + 8).padStart(3, "0") + " · Keep exact tabs and Unicode ✓"),
  '\t// Source end · 再確認 🎨',
].join("\n");

export const shellCommand = "npm run inspect -- --format colors --columns samples,elapsed,review";
export const shellOutput = "\x1b[32mPASS\x1b[0m\t sample 01\tElapsed: 0042 ms  ·  例: retain exact columns\r\n" +
  "\x1b[33mWARN\x1b[0m\t sample 02\tElapsed: 0082 ms  ·  optional side check skipped\r\n" +
  "\x1b[1;31mFAIL\x1b[0m\t sample 03\tElapsed: 0182 ms  ·  second measurement needed\r\n" +
  Array.from({ length: 42 }, (_, i) => "\x1b[36mINFO\x1b[0m\t sample " + String(i + 4).padStart(2, "0") +
    "\tElapsed: 0062 ms  ·  completed review inventory row").join("\r\n") + "\r\n";
const windowsCommand = "Get-Location\nGet-ChildItem -Name";
const shellResult = (name: string, command: string, cwd: string, remote?: string, exitCode = 0) => ({
  content: [t("Native shell snapshot metadata, not transcript output.\noutput:\n" + shellOutput.trimEnd())],
  isError: exitCode !== 0,
  details: { shell: name, shellFamily: name === "PowerShell" ? "powershell" : "posix", command, cwd,
    ...(remote ? { remote: { target: remote, pid: 128 } } : {}), status: "completed", exitCode, elapsedMs: 182, output: shellOutput },
});
export const scriptResult = [t("Script completed\nWall time 0.6 seconds\nOutput:\n"),
  t("==> text 1/3 <==\nThree preview samples prepared."),
  fixtureImage,
  t('==> text 2/3 <==\n## Review notes\n\n- Preserved column layout\n- Checked the reports\n' +
    '==> text 3/3 <==\n{"status":"ready","checks":3}\n<console_output>\nCollected script logs\n</console_output>')];

export const specialtiesStart = Date.UTC(2026, 11, 5, 9);
export const specialtiesDelivery = '<hc from="workstation/t1 report">The sample is ready.</hc>';

export function toolSpecialtiesSession(cwd: string, provider = "pierdr-review-offline", model = "review", timedHistory = false) {
  const start = specialtiesStart;
  const interval = timedHistory ? 1000 : 250;
  const entries: object[] = [{ type: "session", version: 3, id: "00000000-0000-4000-8000-000000002177", timestamp: new Date(start).toISOString(), cwd }];
  let parentId: string | null = null;
  let index = 0;
  function append(value: object) {
    const id = (++index).toString(16).padStart(8, "0");
    entries.push({ id, parentId, timestamp: new Date(start + index * interval).toISOString(), ...value });
    parentId = id;
  }
  function message(value: object) {
    append({ type: "message", message: { ...value, timestamp: start + index * interval } });
  }
  const assistant = { role: "assistant", api: "openai-completions", provider, model,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  function call(id: string, name: string, args: object) {
    const thought = timedHistory && id === "fixture-script";
    const content = [
      ...(thought ? [{ type: "thinking", thinking: "**Plan the report**\n\nRead the recorded samples." },
        { type: "thinking", thinking: "Redacted fixture thought", redacted: true }] : []),
      { type: "toolCall", id, name, arguments: args },
    ];
    message({ ...assistant, ...(thought ? { usage: { ...assistant.usage, input: 20, output: 7, totalTokens: 27 } } : {}),
      stopReason: "toolUse", content });
    if (!timedHistory || id !== "fixture-no-tree") append({ type: "custom", customType: "pi-agent-transcript/tool-start",
      data: { toolCallId: id, time: start + index * interval } });
  }
  function result(id: string, name: string, body: object) {
    message({ role: "toolResult", toolCallId: id, toolName: name, isError: false, durationMs: 587, ...body });
  }
  message({ role: "user", content: "Review saved scripts, nested calls and shell output." });
  call("fixture-script", "codemode", { code: scriptSource });
  const children = [
    { name: "read", args: { path: "overview.ts" }, result: { content: [t("export const overview = { columns: 8 };")] } },
    { name: "read", args: { path: "layout.ts" }, result: { content: [t("export const layout = { gutter: 8, maxRows: 22 };")] } },
    { name: "replace", args: { path: "review.ts", at: "count = 6", text: "count = 8" },
      result: { content: [t("Replaced one selection in review.ts.")], details: {
        diff: "  1 export const options = {\n- 2   count = 6,\n+ 2   count = 8,\n  3 };", firstChangedLine: 2,
      } } },
    { name: "remote_powershell", args: { command: windowsCommand, cwd: "ssh://workbench/C:/reports" },
      result: shellResult("PowerShell", windowsCommand, "ssh://workbench/C:/reports", "workbench") },
    { name: "web_search", args: { query: "Offline documentation samples" },
      result: { content: [t("## Documentation\n\n- Sample reference\n- Local command guide")] } },
    { name: "render_chart", args: { path: "inventory.svg" }, result: { content: [fixtureImage] } },
    { name: "search", args: { path: "data", query: "inventory" } },
  ].map((item, i) => ({ id: "fixture-script/" + (i + 1), durationMs: 42 + i * 18, ...item }));
  append({ type: "custom", customType: "ide-nested-results", data: {
    parentToolCallId: "fixture-script", parentToolName: "codemode", cwd,
    retention: { resultsUnavailable: true }, calls: children.map(child => ({
      ...child, result: child.result && { isError: false, ...child.result }, resultOmitted: !child.result,
    })),
  } });
  result("fixture-script", "codemode", { content: scriptResult, nestedCalls: { complete: true, calls: children.map(child => ({
    id: child.id, name: child.name, arguments: child.args, durationMs: child.durationMs, status: "ok",
  })) } });
  call("fixture-no-tree", "codemode", { code: 'text("This entry predates nested records.");' });
  result("fixture-no-tree", "codemode", { content: [t("Older result saved without nested records.")] });
  message({ ...assistant, stopReason: "stop", content: [t("The script records above are ready.")] });
  if (timedHistory) append({ type: "message", message: { role: "user", content: specialtiesDelivery } });

  message({ role: "user", content: "Compare local and remote terminal cards." });
  for (const [name, shell, command, folder, target] of [
    ["bash", "Bash", shellCommand, "/workspace/reports", undefined],
    ["powershell", "PowerShell", windowsCommand, "C:/review", undefined],
    ["remote_bash", "Bash", shellCommand, "ssh://workbench/home/demo/reports", "workbench"],
    ["remote_powershell", "PowerShell", windowsCommand, "ssh://workbench/C:/review", "workbench"],
  ] as const) {
    const id = "fixture-" + name;
    call(id, name, { command, cwd: folder });
    result(id, name, shellResult(shell, command, folder, target, name === "remote_bash" ? 4 : 0));
  }
  message({ ...assistant, stopReason: "stop", content: [t("No commands ran. These are stored review samples.")] });
  return entries.map(value => JSON.stringify(value)).join("\n") + "\n";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const output = process.argv[2];
  if (!output) throw new Error("Provide an output .jsonl path.");
  writeFileSync(output, toolSpecialtiesSession(dirname(resolve(output))));
}
