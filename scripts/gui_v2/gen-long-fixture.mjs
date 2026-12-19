#!/usr/bin/env node
// Deterministic synthetic long transcript generator for the LPT-3061 long
// synthetic benchmark case. Synthetic content only; never reads a real session.
import fs from "node:fs";

const out = process.argv[2];
const turns = Number(process.argv[3] || 96);
if (!out) {
  console.error("usage: gen-long-fixture.mjs OUTPUT [turns]");
  process.exit(2);
}
const lines = [];
const push = (value) => lines.push(JSON.stringify(value));
push({ type: "session", version: 3, id: "synthetic-long-render-benchmark", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/synthetic/long" });
push({ type: "session_info", id: "info-long", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", name: "Long render benchmark (synthetic)" });
let parent = "info-long";
let renderedLines = 0;
let messageCount = 0;
const id = (kind, i) => `long-${kind}-${i}`;
for (let i = 0; i < turns; i++) {
  const uid = id("user", i);
  push({
    type: "message", id: uid, parentId: parent, timestamp: `2026-01-01T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
    message: { role: "user", content: [{ type: "text", text: `Turn ${i + 1}: Review synthetic renderer batch ${i + 1} with Markdown, code, a diff and tool output.` }] },
  });
  parent = uid;
  messageCount++;
  renderedLines += 2;

  const aid = id("assistant", i);
  const mdLines = [];
  mdLines.push(`## Synthetic batch ${i + 1}`);
  mdLines.push("");
  mdLines.push(`Paragraph **${i + 1}** with *emphasis*, \`inline code\` and a [link](https://example.invalid/${i}).`);
  mdLines.push("");
  for (let k = 0; k < 6; k++) mdLines.push(`- Item ${i + 1}.${k + 1}: deterministic markdown row for renderer comparison.`);
  mdLines.push("");
  mdLines.push("> Quote line kept stable while streaming and scrolling.");
  mdLines.push("");
  mdLines.push("```rust");
  for (let k = 0; k < 8; k++) mdLines.push(`let row_${i}_${k} = render_line(${k}); // deterministic code line`);
  mdLines.push("```");
  mdLines.push("");
  mdLines.push(`Final paragraph for batch ${i + 1} with enough words to wrap across the transcript column and exercise shaping.`);
  const reasoning = Array.from({ length: 6 }, (_, k) => `Reasoning step ${i + 1}.${k + 1}: compare layout row and paint cadence.`).join("\n");
  const diff = ["@@ -1,4 +1,4 @@", `-old-row-${i}`, `+new-row-${i}`, " context-row-a", " context-row-b"].join("\n");
  const callArgs = { path: `synthetic/batch-${i + 1}.md`, offset: 1, limit: 24 };
  push({
    type: "message", id: aid, parentId: parent, timestamp: `2026-01-01T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.500Z`,
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: reasoning },
        { type: "text", text: mdLines.join("\n") },
        { type: "toolCall", id: `call-${i}`, name: "read", arguments: callArgs },
      ],
    },
  });
  parent = aid;
  messageCount++;
  renderedLines += 2 + mdLines.length + reasoning.split("\n").length + 4 + 2;

  const tid = id("tool", i);
  const outputLines = Array.from({ length: 24 }, (_, k) => `tool output ${i + 1}.${k + 1}: synthetic record line with stable payload.`).join("\n");
  push({
    type: "message", id: tid, parentId: parent, timestamp: `2026-01-01T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.900Z`,
    message: {
      role: "toolResult", toolName: "read", isError: false,
      content: [{ type: "text", text: outputLines }],
      details: { diff },
    },
  });
  parent = tid;
  messageCount++;
  renderedLines += outputLines.split("\n").length + diff.split("\n").length + 2;
}
fs.writeFileSync(out, lines.join("\n") + "\n");
console.log(JSON.stringify({ output: out, messages: messageCount, renderedLines, bytes: fs.statSync(out).size }));
