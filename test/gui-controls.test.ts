import { expect, test } from "vitest";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { TranscriptLayout } from "../src/layout.ts";
import { defaults } from "../src/preferences.ts";
import type { TranscriptTimestamps } from "../src/timestamps.ts";
import { rgbColor, styleText } from "@earendil-works/pi-tui";
// @ts-expect-error The mod has no TypeScript declarations.
import { parseAnsi } from "../herdr/mods/stereo-view/ansi.js";

test("GUI headers receive the Pi pane colors for the current theme", () => {
  const colors = { customMessageBg: rgbColor(40, 50, 60), text: rgbColor(210, 220, 230), border: rgbColor(90, 100, 110) };
  const theme = { colors, style: (text: string, style: Parameters<typeof styleText>[1]) => styleText(text, style, "truecolor") } as unknown as Theme;
  const layout = new TranscriptLayout({ ...defaults }, () => theme, () => {}, () => {}, {} as TranscriptTimestamps, () => {});
  const first = layout.guiState().paneHeaders!;
  expect(parseAnsi(first.chat)[0].bg).toBe("#324244");
  expect(parseAnsi(first.activity)[0].bg).toBe("#324150");
  colors.customMessageBg = rgbColor(200, 200, 200);
  expect(parseAnsi(layout.guiState().paneHeaders!.chat)[0].bg).not.toBe(parseAnsi(first.chat)[0].bg);
});

test("GUI controls change the same layout and preferences used by the terminal", () => {
  let saved = 0;
  let settings = 0;
  const preferences = { ...defaults };
  const layout = new TranscriptLayout(preferences, () => ({} as Theme), () => {}, () => { saved++; },
    {} as TranscriptTimestamps, () => { settings++; });
  expect(layout.guiState()).toMatchObject({ layout: "columns", side: "left", mode: "split", zoom: null });
  layout.guiAction("swap");
  expect(layout.guiState().side).toBe("right");
  layout.guiAction("layout");
  expect(layout.guiState().layout).toBe("rows");
  layout.guiAction("zoom-activity");
  expect(layout.guiState().zoom).toBe("activity");
  layout.guiAction("zoom-activity");
  expect(layout.guiState().zoom).toBeNull();
  layout.guiAction("compact");
  expect(layout.guiState().compactTools).toBe(false);
  layout.guiAction("headers");
  expect(layout.guiState().showHeaders).toBe(false);
  layout.guiSetting({ key: "showPaneHeaders", value: "auto" });
  expect(layout.guiState().preferences.showPaneHeaders).toBe("auto");
  layout.guiSetting({ key: "turnHoverColor", value: "#abcdef" });
  expect(layout.guiState().preferences.turnHoverColor).toBe("#abcdef");
  layout.guiSetting({ key: "turnStripeWidth", value: 6 });
  expect(layout.guiState().preferences.turnStripeWidth).toBe(6);
  layout.guiAction("mode");
  expect(layout.guiState().mode).toBe("combined");
  layout.guiAction("settings");
  expect(settings).toBe(1);
  expect(saved).toBeGreaterThan(0);
});
