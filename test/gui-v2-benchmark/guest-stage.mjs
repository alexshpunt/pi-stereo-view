import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [checkout] = process.argv.slice(2);
if (!checkout) throw new Error("Provide the freshly staged guest checkout.");
const scripts = join(checkout, "scripts");
const broker = join(scripts, "serve-herdr-rpc-preview.ts");
const source = readFileSync(broker, "utf8");
const spans = [
  ["function rpc(type: string, fields: object = {}, timeout?: number): Promise<unknown> {",
    'function rpc(type: string, fields: object = {}, timeout?: number): Promise<unknown> { return benchTime("rpc:" + type, () => benchRpc(type, fields, timeout)); }',
    "function benchRpc(type: string, fields: object, timeout?: number): Promise<unknown> {"],
  ["function publish(): void {",
    'function publish(): void { benchTime("publish", benchPublish); }',
    "function benchPublish(): void {"],
  ["async function commit(): Promise<void> {",
    'async function commit(): Promise<void> { await benchTime("commit", benchCommit); }',
    "async function benchCommit(): Promise<void> {"],
  ["async function sendRows(socket: Socket): Promise<void> {",
    'async function sendRows(socket: Socket): Promise<void> { await benchTime("sendRows", () => benchSendRows(socket)); }',
    "async function benchSendRows(socket: Socket): Promise<void> {"],
  ["export async function serveRpcPane(args: string[], live?: LivePane): Promise<void> {",
    'export async function serveRpcPane(args: string[], live?: LivePane): Promise<void> {',
    'const benchTime = sampleProcess("broker");'],
];
let instrumented = source;
for (const [needle, wrapper, declaration] of spans) {
  if (source.indexOf(needle) === -1 || source.indexOf(needle) !== source.lastIndexOf(needle))
    throw new Error(`Benchmark broker adapter expected exactly one: ${needle}`);
  instrumented = instrumented.replace(needle, wrapper + "\n  " + declaration);
}
copyFileSync(new URL("./guest-probe.mjs", import.meta.url), join(scripts, "bench-guest-probe.mjs"));
const header = /^(#![^\n]*\n)?/.exec(instrumented)[0];
writeFileSync(broker, header + 'import { sampleProcess } from "./bench-guest-probe.mjs";\n'
  + instrumented.slice(header.length));
execFileSync(process.execPath, ["--check", broker], { stdio: "inherit" });
