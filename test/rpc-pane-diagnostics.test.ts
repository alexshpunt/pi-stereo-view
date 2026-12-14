import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, test } from "vitest";
// The same JavaScript is staged into the supervisor before the Pi process is replaced.
// @ts-expect-error The staged JavaScript has no separate declarations.
import { createPaneDiagnosticLog } from "../src/rpc-pane-diagnostics.mjs";

const directories: string[] = [];
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "pane-diagnostic-test-"));
  directories.push(dir);
  return { dir, log: createPaneDiagnosticLog(fs, path, path.join(dir, "plan.json"), "t42", process.getuid?.()) };
}

test("pane diagnostics retain bounded private records and rotate", () => {
  const { dir, log } = fixture();
  log.write("renderer-row-paint", 'failure token=private-value {"api_key":"another-value"} Bearer abc123', "p:fixture");
  const record = JSON.parse(readFileSync(log.file, "utf8"));
  expect(record).toMatchObject({ source: "renderer-row-paint", rowId: "p:fixture",
    message: 'failure token=[redacted] {"api_key":"[redacted]"} Bearer [redacted]' });
  expect(statSync(log.file).mode & 0o777).toBe(0o600);
  for (let i = 0; i < 140; i++) log.write("pi-stderr", `${i}:${"x".repeat(8192)}`);
  expect(statSync(log.file).size).toBeLessThanOrEqual(1024 * 1024);
  expect(statSync(path.join(dir, "t42.diagnostic.log.1")).size).toBeLessThanOrEqual(1024 * 1024);
  const records = readFileSync(log.file, "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(records.at(-1)).toMatchObject({ source: "pi-stderr", message: expect.stringMatching(/^139:/) });
});

test("pane diagnostics work when an ancestor of the private directory is symlinked", () => {
  const { dir } = fixture();
  mkdirSync(path.join(dir, "pane"), { mode: 0o700 });
  symlinkSync(dir, path.join(dir, "alias"), "dir");
  const log = createPaneDiagnosticLog(fs, path, path.join(dir, "alias", "pane", "plan.json"), "t42", process.getuid?.());
  log.write("broker-stderr", "fixture");
  expect(JSON.parse(readFileSync(path.join(dir, "pane", "t42.diagnostic.log"), "utf8"))).toMatchObject({ message: "fixture" });
});
test("pane diagnostics refuse unsafe log paths without following symlinks", () => {
  const { dir, log } = fixture();
  const target = path.join(dir, "unrelated");
  writeFileSync(target, "untouched");
  symlinkSync(target, log.file);
  expect(() => log.write("broker-stderr", "bad")).toThrow();
  expect(readFileSync(target, "utf8")).toBe("untouched");
  expect(() => createPaneDiagnosticLog(fs, path, path.join(dir, "plan.json"), "../escape", process.getuid?.())).toThrow();
});
