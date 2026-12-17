import { expect, test } from "vitest";
// @ts-expect-error The same module is embedded in the staged supervisor.
import { loadingReturnAction } from "../src/rpc-pane-escape.mjs";

test.each([
  [false, false, "start"],
  [true, false, "busy"],
  [false, true, "busy"],
  [true, true, "busy"],
])("ordinary return selects %s/%s -> %s", (closing, returning, expected) => {
  expect(loadingReturnAction({ closing, returning })).toBe(expected);
});
