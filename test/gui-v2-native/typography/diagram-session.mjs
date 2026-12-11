import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const [target] = process.argv.slice(2);
if (!target) throw new Error("Provide an output JSONL path");
const start = Date.UTC(2026, 11, 6, 10, 14, 20);
const clock = offset => new Date(start + offset).toISOString();
const flow = "flowchart LR\nA[Inventory intake] --> B[Verify the greenhouse records] --> C[Review next rotation]";
const chart = ["## Greenhouse flow · reading column", "", "```mermaid", flow, "```", "",
  "## Same diagram at 280 DIP", "", "```mermaid width=280", flow, "```", "",
  "The `tray_count` key is recorded here.", "", "```js", "const tray_count = 24;", "```"].join("\n");
const entries = [
  { type: "session", version: 3, id: "00000000-0000-4000-8000-000000002401", timestamp: clock(0), cwd: dirname(resolve(target)) },
  { type: "message", id: "00000001", parentId: null, timestamp: clock(1_000),
    message: { role: "user", content: "Show me the greenhouse intake flow.", timestamp: start + 1_000 } },
  { type: "message", id: "00000002", parentId: "00000001", timestamp: clock(2_000),
    message: { role: "assistant", api: "openai-completions", provider: "rpc-preview-fixture", model: "fixture",
      content: [{ type: "text", text: chart }], stopReason: "stop", timestamp: start + 2_000,
      usage: { input: 24, output: 56, cacheRead: 0, cacheWrite: 0, totalTokens: 80,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } },
];
writeFileSync(target, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n", { flag: "wx" });
