// Fully synthetic saved Pi history for the LPT-2828 native Chat check.
// This creates no model requests and contains no copied user sessions.
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const output = process.argv[2];
if (!output) throw new Error("Usage: node fixture.mjs OUTPUT.jsonl");
const start = Date.UTC(2026, 11, 6, 10, 14, 20);
const id = "00000000-0000-4000-8000-000000002828";
const entries = [{ type: "session", version: 3, id, timestamp: new Date(start).toISOString(), cwd: dirname(resolve(output)) }];
let parentId = null;
function append(entry) {
  const id = entries.length.toString(16).padStart(8, "0");
  entries.push({ id, parentId, timestamp: new Date(start + entries.length * 1000).toISOString(), ...entry });
  parentId = id;
}
function message(value) { append({ type: "message", message: { ...value, timestamp: start + entries.length * 1000 } }); }
function assistant(content, stopReason) {
  message({ role: "assistant", api: "openai-completions", provider: "lpt2253", model: "scripted", content, stopReason,
    usage: { input: 200, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 300,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
}
const command = "printf '%s\\n' '" + "long-command-".repeat(16) + "'";
const outputText = Array.from({ length: 68 }, (_, i) =>
  `\x1b[${i % 2 ? 31 : 32}m${String(i + 1).padStart(3, "0")}\x1b[0m wide 界 and combining e\u0301: ${"terminal-output-".repeat(11)}END-OF-LINE`,
).join("\n") + "\n";
message({ role: "user", content: "Check the synthetic terminal output and summarize the result." });
assistant([{ type: "thinking", thinking: "Inspect the terminal output before reporting the result." },
  { type: "toolCall", id: "chat-layout-bash", name: "bash", arguments: { command } }], "toolUse");
append({ type: "custom", customType: "pi-agent-transcript/tool-start", data: { toolCallId: "chat-layout-bash", time: start + entries.length * 1000 } });
message({ role: "toolResult", toolCallId: "chat-layout-bash", toolName: "bash", content: [{ type: "text", text: outputText }],
  isError: false, durationMs: 812, details: { shell: "Bash", shellFamily: "posix", command, status: "completed", exitCode: 0,
    elapsedMs: 812, output: outputText } });
assistant([{ type: "text", text: "The synthetic terminal check completed. The output above includes long lines, colours and Unicode." }], "stop");
for (let i = 0; i < 24; i++) {
  message({ role: "user", content: `Synthetic conversation ${i + 1}: verify the scroll viewport.` });
  assistant([{ type: "text", text: `Synthetic answer ${i + 1}: the content stays above the composer. `.repeat(4) }], "stop");
}
writeFileSync(output, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
