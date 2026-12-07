import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const [input, output] = process.argv.slice(2);
if (!input || !output) throw new Error("Provide the read-only input and a new replay path.");
const bytes = readFileSync(input);
const newline = bytes.indexOf(10);
if (newline < 0) throw new Error("Expected a session header followed by JSONL entries.");
const header = JSON.parse(bytes.subarray(0, newline).toString("utf8"));
if (header.type !== "session" || typeof header.cwd !== "string") throw new Error("Expected a Pi session header.");
header.cwd = dirname(resolve(output));
writeFileSync(output, Buffer.concat([Buffer.from(JSON.stringify(header) + "\n"), bytes.subarray(newline + 1)]),
  { flag: "wx", mode: 0o600 });
