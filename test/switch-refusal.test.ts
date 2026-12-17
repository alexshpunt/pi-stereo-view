import { describe, expect, test } from "vitest";
import { runningBackground, switchRefusal, switchRefusalCode } from "../src/switch-refusal.ts";

const token = "0b9cd1f2-6d5c-4f43-8f5b-3b2f2a8f7a10";

describe("switchRefusal", () => {
  test("names the running background terminals and the way out when Pi refused", () => {
    expect(switchRefusal(`refused:${token}`, token, 2, "tui"))
      .toBe("2 background terminals are running. Stop them, or wait for them to finish, then switch to the TUI.");
    expect(switchRefusal(`refused:${token}`, token, 1, "gui"))
      .toBe("1 background terminal is running. Stop it, or wait for it to finish, then switch to GUI v1.");
  });

  test("keeps the generic text when nothing runs in the background", () => {
    expect(switchRefusal(`refused:${token}`, token, 0, "tui")).toBe("Pi has a pending turn, dialog, or extension operation.");
  });

  test("keeps the generic text when Pi did not refuse this reservation", () => {
    expect(switchRefusal(undefined, token, 3, "tui")).toBe("Pi has a pending turn, dialog, or extension operation.");
    expect(switchRefusal("refused:other", token, 3, "tui")).toBe("Pi has a pending turn, dialog, or extension operation.");
  });
});

test("typed refusal accepts only the matching fence reason and retains the old fallback", () => {
  expect(switchRefusalCode(`${token}:background-wait`, token, 0)).toBe("background-wait");
  expect(switchRefusalCode("old:background-wait", token, 0)).toBe("pending-work");
  expect(switchRefusalCode(undefined, token, 1)).toBe("terminal-running");
});

describe("runningBackground", () => {
  test("counts running and stopping background terminals only", () => {
    expect(runningBackground([
      { background: true, status: "running" },
      { background: true, status: "stopping" },
      { background: true, status: "stopped" },
      { background: true, status: "completed" },
      { background: false, status: "running" },
    ])).toBe(2);
  });
});
