import { expect, test } from "vitest";
// @ts-expect-error Staged supervisor source has no separate declarations.
import { readPaneChildStartTime } from "../src/rpc-pane-child-identity.mjs";

function stat(pid: number, ppid: number, start = "900719925474099300") {
  const fields = ["S", String(ppid), ...Array(17).fill("0"), start, "0"];
  return `${pid} (Pi ) with spaces) ${fields.join(" ")}\n`;
}

test("captures the exact decimal starttime and checks the spawned child's parent", () => {
  const read = (file: string) => {
    expect(file).toBe("/proc/42/stat");
    return stat(42, 7);
  };
  expect(readPaneChildStartTime(read, 42, 7)).toBe("900719925474099300");
  expect(() => readPaneChildStartTime(read, 42, 8)).toThrow();
});

test("fails closed for missing, malformed or replaced process identities", () => {
  expect(() => readPaneChildStartTime(() => { throw new Error("gone"); }, 42, 7)).toThrow();
  expect(() => readPaneChildStartTime(() => stat(43, 7), 42, 7)).toThrow();
  expect(() => readPaneChildStartTime(() => stat(42, 7, "1e4"), 42, 7)).toThrow();
  expect(() => readPaneChildStartTime(() => "42 (truncated)", 42, 7)).toThrow();
});
