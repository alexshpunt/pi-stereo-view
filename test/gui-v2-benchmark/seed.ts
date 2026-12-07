import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { guiV2RegressionSession } from "../fixtures/rpc-gui-v2-regression-session.ts";

type Entry = { type: string; id: string; parentId: string | null; timestamp: string; [key: string]: unknown };

const TOOL_IDS = new Set(["toolCallId", "parentToolCallId"]);
const LONG_BASH_OUTPUT = Array.from({ length: 420 }, (_value, index) =>
  `\u001b[32mPASS\u001b[0m Tray ${String(index + 1).padStart(3, "0")} matches the inventory list.`).join("\n");

function cycleEntry(value: unknown, cycle: number, time: number): unknown {
  if (Array.isArray(value)) return value.map(item => cycleEntry(item, cycle, time));
  if (!value || typeof value !== "object") return value;
  const item = value as Record<string, unknown>;
  return Object.fromEntries(Object.entries(item).map(([key, field]) => {
    if (typeof field === "string" && (TOOL_IDS.has(key) || key === "id" && item.type !== "session")) {
      return [key, `cycle-${cycle}/${field}`];
    }
    if (key === "timestamp" && typeof field === "number") return [key, time];
    if (key === "time" && typeof field === "number" && "toolCallId" in item) return [key, time];
    return [key, cycleEntry(field, cycle, time)];
  }));
}

const [file, count] = process.argv.slice(2);
const cycles = Number(count);
if (!file || !Number.isSafeInteger(cycles) || cycles < 1) throw new Error("Usage: node seed.ts OUTPUT CYCLES");
const [header, ...turns] = guiV2RegressionSession(dirname(resolve(file))).trimEnd().split("\n")
  .map(line => JSON.parse(line) as Entry);
if (!header) throw new Error("Missing session fixture header");
const output: object[] = [header];
let parentId: string | null = null;
for (let cycle = 0; cycle < cycles; cycle++) {
  for (const source of turns) {
    const time = Date.parse(header.timestamp) + output.length * 1000;
    const entry = cycleEntry(source, cycle, time) as Entry;
    entry.id = output.length.toString(16).padStart(8, "0");
    entry.timestamp = new Date(time).toISOString();
    entry.parentId = parentId;
    const message = entry.message as Record<string, unknown> | undefined;
    if (message?.role === "toolResult" && message.toolName === "bash") {
      message.content = [{ type: "text", text: LONG_BASH_OUTPUT }];
      message.details = { ...message.details as object, output: LONG_BASH_OUTPUT };
    }
    output.push(entry);
    parentId = entry.id;
  }
}
writeFileSync(file, output.map(entry => JSON.stringify(entry)).join("\n") + "\n", { flag: "wx" });
