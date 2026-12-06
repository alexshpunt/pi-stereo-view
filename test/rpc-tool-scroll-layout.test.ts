import { expect, test } from "vitest";
// @ts-expect-error The Herdr mod is plain JavaScript.
import { fitWorkingDirectory } from "../herdr/mods/stereo-view/tool-renderers/working-directory.js";
// @ts-expect-error The Herdr mod is plain JavaScript.
import { SCROLL_RAIL_LANE, scrollOverflow, scrollPlateBottom } from "../herdr/mods/stereo-view/tool-renderers/scroll-layout.js";

test("the cwd keeps whole path segments with a single ellipsis", () => {
  expect(fitWorkingDirectory("/workspace/reports", "", 10)).toBe("…/reports");
  expect(fitWorkingDirectory("/home/demo/reports", "workbench", 30)).toBe("workbench /home/demo/reports");
  expect(fitWorkingDirectory("/home/demo/reports", "workbench", 19)).toBe("workbench …/reports");
  expect(fitWorkingDirectory("/home/demo/reports", "workbench", 17)).toBe("…/reports");
  expect(fitWorkingDirectory("/home/demo/reports", "workbench", 8)).toBe("…");
  expect(fitWorkingDirectory("C:\\work\\報告\\", "box", 8)).toBe("…\\報告\\");
  expect(fitWorkingDirectory("/reports", "host", 9)).toBe("/reports");
  expect(fitWorkingDirectory("/home/report-too-long", "", 8)).toBe("…");
});

test("the horizontal lane follows shaped width and stays present at either horizontal edge", () => {
  const size = { width: 120, height: 100, contentWidth: 140, contentHeight: 140 };
  const measure = (startClipped: boolean, endClipped: boolean) => ({
    measured: true, startClipped, endClipped, topClipped: false, bottomClipped: true,
  });
  const padding = (state?: ReturnType<typeof measure>) => {
    const { startClipped, endClipped } = scrollOverflow(state, size);
    return scrollPlateBottom(startClipped || endClipped);
  };
  expect(padding()).toBe(SCROLL_RAIL_LANE);
  expect(padding(measure(true, false))).toBe(SCROLL_RAIL_LANE);
  expect(padding(measure(false, true))).toBe(SCROLL_RAIL_LANE);
  expect(padding(measure(false, false))).toBeLessThan(SCROLL_RAIL_LANE);
});
