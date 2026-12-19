#!/usr/bin/env node
// Deterministic synthetic long session for harness proof. Synthetic content only.
import fs from "node:fs";

const out = process.argv[2];
const turns = Number(process.argv[3] || 36);
if (!out) {
  console.error("usage: gen-synthetic-session.mjs OUTPUT [turns]");
  process.exit(2);
}
const lines = [];
const push = (value) => lines.push(JSON.stringify(value));
push({
  type: "session",
  version: 3,
  id: "synthetic-rune-parity",
  timestamp: "2026-01-01T00:00:00.000Z",
  cwd: "/synthetic/parity",
});
push({
  type: "session_info",
  id: "parity-info",
  parentId: null,
  timestamp: "2026-01-01T00:00:01.000Z",
  name: "Synthetic parity proof",
});
let parent = "parity-info";
for (let i = 0; i < turns; i++) {
  const uid = `parity-user-${i}`;
  push({
    type: "message",
    id: uid,
    parentId: parent,
    timestamp: `2026-01-01T00:00:${String(i).padStart(2, "0")}.000Z`,
    message: {
      role: "user",
      content: [
        {
          type: "text",
          text: `Synthetic turn ${i + 1}: parity proof row with markdown, code, a diff and tool output.`,
        },
      ],
    },
  });
  parent = uid;
  const md = [
    `## Synthetic block ${i + 1}`,
    "",
    `Paragraph **${i + 1}** with *emphasis*, \`inline\` and a [link](https://example.invalid/${i}).`,
    "",
    ...Array.from({ length: 5 }, (_, k) => `- Item ${i + 1}.${k + 1}: deterministic row for wheel traversal.`),
    "",
    "> Quote line kept stable while scrolling.",
    "",
    "```rust",
    ...Array.from({ length: 6 }, (_, k) => `let parity_${i}_${k} = step(${k});`),
    "```",
    "",
    `Closing paragraph ${i + 1} to exercise wrapping in the transcript column.`,
  ].join("\n");
  const reasoning = Array.from(
    { length: 5 },
    (_, k) => `Reasoning step ${i + 1}.${k + 1}: compare layout and paint cadence.`,
  ).join("\n");
  const diff = ["@@ -1,3 +1,3 @@", `-old-row-${i}`, `+new-row-${i}`, " context-row"].join("\n");
  const aid = `parity-assistant-${i}`;
  push({
    type: "message",
    id: aid,
    parentId: parent,
    timestamp: `2026-01-01T00:00:${String(i).padStart(2, "0")}.500Z`,
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: reasoning },
        { type: "text", text: md },
        {
          type: "toolCall",
          id: `call-${i}`,
          name: "read",
          arguments: { path: `synthetic/parity-${i + 1}.md`, offset: 1, limit: 18 },
        },
      ],
    },
  });
  parent = aid;
  const output = Array.from(
    { length: 18 },
    (_, k) => `tool output ${i + 1}.${k + 1}: stable synthetic payload line.`,
  ).join("\n");
  const tid = `parity-tool-${i}`;
  push({
    type: "message",
    id: tid,
    parentId: parent,
    timestamp: `2026-01-01T00:00:${String(i).padStart(2, "0")}.900Z`,
    message: {
      role: "toolResult",
      toolName: "read",
      isError: false,
      content: [{ type: "text", text: output }],
      details: { diff },
    },
  });
  parent = tid;
}
// Long final turn so a 1000 tok/s stream runs for several seconds of measurable growth.
const finalUser = "parity-user-final";
push({
  type: "message",
  id: finalUser,
  parentId: parent,
  timestamp: "2026-01-01T00:01:00.000Z",
  message: {
    role: "user",
    content: [{ type: "text", text: "Synthetic final stream: long deterministic reply at 1000 tokens per second." }],
  },
});
parent = finalUser;
const longLines = [
  "## Synthetic stream turn",
  "",
  "Paragraph with **bold**, *italic*, `code` and a [link](https://example.invalid/final).",
  "",
  ...Array.from(
    { length: 520 },
    (_, k) => `Stream row ${k + 1}: deterministic synthetic words for token growth and frame cadence measurement.`,
  ),
  "",
  "```rust",
  ...Array.from({ length: 80 }, (_, k) => `let stream_row_${k} = measure(${k}); // synthetic stream line`),
  "```",
  "",
  "End of synthetic final stream turn with enough words to observe one thousand tokens per second.",
];
const finalAssistant = "parity-assistant-final";
push({
  type: "message",
  id: finalAssistant,
  parentId: parent,
  timestamp: "2026-01-01T00:01:00.500Z",
  message: {
    role: "assistant",
    content: [{ type: "text", text: longLines.join("\n") }],
  },
});
fs.writeFileSync(out, lines.join("\n") + "\n");
console.log(JSON.stringify({ ok: true, messages: turns * 3 + 2, bytes: fs.statSync(out).size }));
