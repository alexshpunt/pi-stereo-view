// Synthetic saved session; no user history or model calls are used.
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const output = process.argv[2];
if (!output) throw new Error("Usage: node fixture.mjs OUTPUT.jsonl");
const start = Date.UTC(2026, 11, 6, 10, 14, 20);
const entries = [{ type: "session", version: 3, id: "00000000-0000-4000-8000-000000002861", timestamp: new Date(start).toISOString(), cwd: dirname(resolve(output)) }];
let parentId = null;
function message(value) {
  const id = entries.length.toString(16).padStart(8, "0");
  const timestamp = start + entries.length * 1000;
  entries.push({ type: "message", id, parentId, timestamp: new Date(timestamp).toISOString(), message: { ...value, timestamp } });
  parentId = id;
}
function assistant(text) {
  message({ role: "assistant", api: "openai-completions", provider: "lpt2253", model: "scripted", content: [{ type: "text", text }], stopReason: "stop",
    usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
}
message({ role: "user", content: "Review the synthetic changes." });
assistant("The seven files are ready for review.");
message({ role: "user", content: "Plannotator: 7 files: SKILL.md, typescript.md, rust.md +4 more (pn-e452b8) — Approved.\nTargets:\n- /project/skills/SKILL.md\n- /project/skills/typescript.md\n- /project/skills/rust.md\n- /project/skills/python.md\n- /project/skills/shell.md\n- /project/skills/ui.md\n- /project/skills/testing.md\n\nThe user approved." });
assistant("The review was approved. I will apply it now.");
message({ role: "user", content: "Plannotator: throughput-monitoring.md (pn-abcd12) — Feedback · 2 comments.\nTarget: /project/docs/throughput-monitoring.md\n\n## Comments\n\n- Please explain **how throughput is measured**.\n- Add an example for the reporting interval." });
assistant("I will address the comments.");
message({ role: "user", content: '<hc from="fixture/t5 build-helper">The synthetic build passed.</hc>' });
message({ role: "user", content: "Plannotator: Pull request #42 (pn-abc123) — Approved with notes.\nTarget: https://github.com/example/project/pull/42\n\nThe user approved with notes.\n\n- Please keep the migration note." });
assistant("I will include the migration note.");
writeFileSync(output, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
