import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const [file] = process.argv.slice(2);
if (!file) throw new Error("Provide the copied history file.");
const bytes = readFileSync(file);
let messages = 0, tools = 0, entries = 0;
for (const line of bytes.toString("utf8").split("\n")) {
  if (!line.trim()) continue;
  const entry = JSON.parse(line);
  entries++;
  if (entry.type !== "message") continue;
  messages++;
  if (entry.message?.role === "toolResult") tools++;
}
console.log(JSON.stringify({
  sha256: createHash("sha256").update(bytes).digest("hex"),
  payloadSha256: createHash("sha256").update(bytes.subarray(bytes.indexOf(10) + 1)).digest("hex"),
  bytes: bytes.length, entries, messages, tools,
}));
