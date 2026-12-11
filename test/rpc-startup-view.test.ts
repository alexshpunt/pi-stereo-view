import { expect, test } from "vitest";
import { initialStartupDetails, initialStartupOpen, nextStartupRow, startupAtBeginning, startupData, visibleStartupTabs } from "../herdr/mods/stereo-view/rpc-startup-model.js";

test("startup belongs only at the actual beginning of the source history", () => {
  expect(startupAtBeginning({ start: 0, before: null })).toBe(true);
  expect(startupAtBeginning({ start: 10, before: null, firstInLane: true })).toBe(false);
  expect(startupAtBeginning({ start: 0, before: "older" })).toBe(false);
  expect(startupAtBeginning(undefined)).toBe(false);
});

test("startup projection must match the session and protocol", () => {
  const data = { version: 1, sessionId: "one", quiet: true, piVersion: "1.2.3", scope: [{ provider: "p", id: "m", thinking: "high" }] };
  expect(startupData(data, "one")).toMatchObject({ quiet: true, piVersion: "1.2.3", scope: data.scope });
  expect(startupData(data, "two")).toBeNull();
  expect(startupData({ ...data, version: 2 }, "one")).toBeNull();
  expect(startupData({ ...data, scope: [{ id: "m" }], quiet: "unknown" }, "one"))
    .toMatchObject({ scope: undefined, quiet: undefined });
});

test("quiet true starts collapsed unless verbose overrides it; unknown is not quiet", () => {
  expect(initialStartupOpen({ quiet: true })).toBe(false);
  expect(initialStartupOpen({ quiet: true, verbose: true })).toBe(true);
  expect(initialStartupOpen({ quiet: false })).toBe(true);
  expect(initialStartupOpen({ quiet: "header" })).toBe(true);
  expect(initialStartupOpen(null)).toBe(true);
});
test("header-only mode hides details unless verbose overrides it", () => {
  expect(initialStartupDetails({ quiet: "header" })).toBe(false);
  expect(initialStartupDetails({ quiet: "header", verbose: true })).toBe(true);
  expect(initialStartupDetails({ quiet: false })).toBe(true);
  expect(initialStartupDetails(null)).toBe(true);
});
test("read-only list supports bounded keyboard navigation without an enter action", () => {
  expect(nextStartupRow("down", 0, 20, 8)).toBe(1);
  expect(nextStartupRow("up", 0, 20, 8)).toBe(0);
  expect(nextStartupRow("pagedown", 15, 20, 8)).toBe(19);
  expect(nextStartupRow("home", 15, 20, 8)).toBe(0);
  expect(nextStartupRow("end", 0, 20, 8)).toBe(19);
  expect(nextStartupRow("enter", 0, 20, 8)).toBeNull();
  expect(nextStartupRow("down", 0, 0, 8)).toBeNull();
});
test("configured extensions tab is hidden when its session projection is unavailable", () => {
  const base = { version: 1, sessionId: "one" };
  const available = startupData({ ...base, configured: { complete: true, entries: ["example"] } }, "one");
  expect(visibleStartupTabs(available)).toContain(3);
  expect(visibleStartupTabs(startupData(base, "one"))).not.toContain(3);
  expect(visibleStartupTabs(startupData({ ...base, configured: { complete: true, entries: [null] } }, "one"))).not.toContain(3);
  expect(visibleStartupTabs(startupData({ ...base, configured: { complete: true, entries: [] } }, "one"))).toContain(3);
});
