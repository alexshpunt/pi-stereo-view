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
const content = Array.from({ length: 10 }, (_, i) => `export const item${i} = "synthetic field content";`).join("\n");
message({ role: "user", content: "Write the synthetic report." });
assistant([{ type: "thinking", thinking: "Write the synthetic report." },
  { type: "toolCall", id: "chat-layout-write", name: "write", arguments: { path: "report.ts", content } }], "toolUse");
append({ type: "custom", customType: "pi-agent-transcript/tool-start", data: { toolCallId: "chat-layout-write", time: start + entries.length * 1000 } });
message({ role: "toolResult", toolCallId: "chat-layout-write", toolName: "write", content: [{ type: "text", text: "Wrote report.ts." }], isError: false, durationMs: 812 });
assistant([{ type: "text", text: "The synthetic report is ready." }], "stop");
writeFileSync(output, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
