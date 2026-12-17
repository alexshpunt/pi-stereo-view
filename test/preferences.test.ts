import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { defaults, loadPreferences, savePreferences, watchPreferences, type Preferences } from "../src/preferences.ts";

const arrangement = {
  side: "right", chatWidth: 73, layout: "rows", chatHeight: 17, activitySideGap: 16,
  showToolbar: true, showPaneHeaders: true, autoPaneHeaderRows: 32,
  userBubbleColor: "#314159", agentBubbleColor: "#abcdef", guiTurnStripe: true, liveWorkGroup: "shown", openedWorkView: "strip",
  showTimestamps: false, showCopyButtons: false, showToolDurations: true, showModelUsage: false, compactTools: true, groupTools: false, nestedTree: false, streamTools: true, streamDelay: 8, buttonStyle: "icons",
  turns: true, turnClock: false, turnStripe: "line", turnStripeWidth: 4, turnBackground: true, turnSeparator: true, turnClockMix: 20, turnStripeMix: 50,
  turnBackgroundMix: 3, turnHoverMix: 40, turnHoverColor: "#3b82f6", turnHover: false, goTo: "button", piWindows: "maximize",
} as const;

test("a stale TUI save preserves another writer's display setting", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "stereo-preferences-"));
  const file = path.join(directory, "transcript.json");
  try {
    await savePreferences(file, defaults);
    const old = await loadPreferences(file);
    await savePreferences(file, { ...old, openedWorkView: "strip" });
    // The TUI has not yet observed the other writer's update.
    await savePreferences(file, { ...old, chatWidth: 77 }, old);
    expect(await loadPreferences(file)).toMatchObject({ openedWorkView: "strip", chatWidth: 77 });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("partial TUI saves reset defaults and preserve unrelated and unknown fields", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "stereo-preferences-"));
  const file = path.join(directory, "transcript.json");
  try {
    await writeFile(file, JSON.stringify({ side: "left", chatWidth: 42, openedWorkView: "strip", sharedBroker: true, futureSetting: 9 }));
    const old = await loadPreferences(file);
    await savePreferences(file, { ...old, openedWorkView: "window" }, old);
    const saved = JSON.parse(await readFile(file, "utf8"));
    expect(saved).toMatchObject({ side: "left", chatWidth: 42, sharedBroker: true, futureSetting: 9 });
    expect(saved).not.toHaveProperty("openedWorkView");
    expect((await loadPreferences(file)).openedWorkView).toBe("window");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("successive partial saves retain changes from another writer", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "stereo-preferences-"));
  const file = path.join(directory, "transcript.json");
  try {
    await savePreferences(file, defaults);
    const old = await loadPreferences(file);
    const first = { ...old, chatWidth: 77 };
    await savePreferences(file, { ...old, openedWorkView: "strip" });
    await savePreferences(file, first, old);
    await savePreferences(file, { ...first, showToolbar: false }, first);
    expect(await loadPreferences(file)).toMatchObject({ chatWidth: 77, showToolbar: false, openedWorkView: "strip" });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("changing compact tools preserves inherited grouping in an old file", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "stereo-preferences-"));
  const file = path.join(directory, "transcript.json");
  try {
    await writeFile(file, JSON.stringify({ side: "left", chatWidth: null, compactTools: false }));
    const old = await loadPreferences(file);
    await savePreferences(file, { ...old, compactTools: true }, old);
    expect(await loadPreferences(file)).toMatchObject({ compactTools: true, groupTools: false });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test.skipIf(process.env.STEREO_TUI_ONLY === "1")("opened work view defaults for old files, round-trips each choice, and rejects invalid values", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "stereo-preferences-"));
  const file = path.join(directory, "transcript.json");
  try {
    const { openedWorkView: _openedWorkView, ...old } = arrangement;
    await writeFile(file, JSON.stringify(old));
    expect((await loadPreferences(file)).openedWorkView).toBe("window");
    for (const openedWorkView of ["window", "whole", "strip"] as const) {
      await savePreferences(file, { ...defaults, openedWorkView });
      expect((await loadPreferences(file)).openedWorkView).toBe(openedWorkView);
      const saved = JSON.parse(await readFile(file, "utf8"));
      if (openedWorkView === "window") expect(saved).not.toHaveProperty("openedWorkView");
      else expect(saved.openedWorkView).toBe(openedWorkView);
    }
    for (const openedWorkView of ["expanded", null, true]) {
      await writeFile(file, JSON.stringify({ ...arrangement, openedWorkView }));
      await expect(loadPreferences(file)).rejects.toThrow("Invalid pi-stereo-view preferences");
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("obsolete live work policy cannot invalidate a saved preferences file", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "stereo-preferences-"));
  const file = path.join(directory, "transcript.json");
  try {
    await writeFile(file, JSON.stringify({ ...arrangement, liveWorkGroup: { obsolete: true } }));
    expect((await loadPreferences(file)).openedWorkView).toBe("strip");
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test("watches an atomic edit to shared turn and gap preferences", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "stereo-preferences-"));
  const file = path.join(directory, "transcript.json");
  let stop = () => {};
  try {
    await savePreferences(file, defaults);
    const changed = new Promise<Preferences>(resolve => { stop = watchPreferences(file, resolve); });
    await savePreferences(file, { ...defaults, activitySideGap: 23, goTo: "clock", turnClock: false, turnStripeWidth: 5 });
    expect(await changed).toMatchObject({ activitySideGap: 23, goTo: "clock", turnClock: false, turnStripeWidth: 5 });
  } finally { stop(); await rm(directory, { recursive: true, force: true }); }
});
test.skipIf(process.env.STEREO_TUI_ONLY === "1")("keeps settings only the Herdr GUI reads out of the saved file until they leave their default", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "stereo-preferences-"));
  const file = path.join(directory, "transcript.json");
  const keys = ["activitySideGap", "advancedRendering", "turnStripeWidth"];
  try {
    await savePreferences(file, defaults);
    const plain = JSON.parse(await readFile(file, "utf8"));
    for (const key of keys) expect(plain).not.toHaveProperty(key);
    expect(await loadPreferences(file)).toEqual(defaults);
    await savePreferences(file, { ...defaults, activitySideGap: 20, advancedRendering: true, turnStripeWidth: 5 });
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ activitySideGap: 20, advancedRendering: true, turnStripeWidth: 5 });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test.each(["chat", "activity", null] as const)("ignores legacy temporary state with %s zoom without losing the saved arrangement", async zoom => {
  const directory = await mkdtemp(path.join(tmpdir(), "stereo-preferences-"));
  const file = path.join(directory, "transcript.json");
  try {
    for (const mode of ["split", "combined"]) {
      await writeFile(file, JSON.stringify({ ...arrangement, mode, zoom }));
      expect(await loadPreferences(file)).toEqual({ ...arrangement, mode: "split", zoom: null, advancedRendering: false });
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test.each(["columns", "rows"] as const)("saves the %s arrangement without temporary mode or zoom", async layout => {
  const directory = await mkdtemp(path.join(tmpdir(), "stereo-preferences-"));
  const file = path.join(directory, "transcript.json");
  try {
    const saved = { ...arrangement, layout, advancedRendering: true };
    const state: Preferences = { ...saved, mode: "combined", zoom: "activity" };
    await savePreferences(file, state);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(saved);
    expect(state).toEqual({ ...saved, mode: "combined", zoom: "activity" });
    expect(await loadPreferences(file)).toEqual({ ...saved, mode: "split", zoom: null });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("retains automatic sizes and accepts settings with no temporary-state keys", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "stereo-preferences-"));
  const file = path.join(directory, "transcript.json");
  try {
    const { mode: _mode, zoom: _zoom, ...saved } = defaults;
    await writeFile(file, JSON.stringify(saved));
    expect(await loadPreferences(file)).toEqual(defaults);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("files saved before turn settings get the default turn marks, on", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "stereo-preferences-"));
  const file = path.join(directory, "transcript.json");
  try {
    const { turns: _turns, turnClock: _clock, turnStripe: _stripe, turnStripeWidth: _stripeWidth, turnBackground: _background, turnSeparator: _separator, turnClockMix: _clockMix,
      turnStripeMix: _stripeMix, turnBackgroundMix: _backgroundMix, turnHoverMix: _hoverMix, turnHoverColor: _hoverColor, turnHover: _hover, goTo: _goTo, ...older } = arrangement;
    await writeFile(file, JSON.stringify(older));
    expect(await loadPreferences(file)).toMatchObject({
      turns: true, turnClock: true, turnStripe: "block", turnStripeWidth: 7, turnBackground: false, turnSeparator: true, turnClockMix: 10, turnStripeMix: 20,
      turnBackgroundMix: 8, turnHoverMix: 10, turnHoverColor: "#808080", turnHover: true, goTo: "both",
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("files saved before the Pi windows setting open Pi's windows in combined history", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "stereo-preferences-"));
  const file = path.join(directory, "transcript.json");
  try {
    const { piWindows: _piWindows, ...older } = arrangement;
    await writeFile(file, JSON.stringify(older));
    expect(await loadPreferences(file)).toMatchObject({ piWindows: "combined" });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test.each([{ piWindows: "fullscreen" }, { piWindows: true }])("rejects an invalid Pi windows setting %o", async invalid => {
  const directory = await mkdtemp(path.join(tmpdir(), "stereo-preferences-"));
  const file = path.join(directory, "transcript.json");
  try {
    await writeFile(file, JSON.stringify({ ...arrangement, ...invalid }));
    await expect(loadPreferences(file)).rejects.toThrow("Invalid pi-stereo-view preferences");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("shows the toolbar and pane headers when no visibility choices have been saved", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "stereo-preferences-"));
  const file = path.join(directory, "transcript.json");
  try {
    const visible = { showToolbar: true, showPaneHeaders: true, autoPaneHeaderRows: 32 };
    expect(await loadPreferences(file)).toMatchObject(visible);
    await writeFile(file, JSON.stringify({ side: "left", chatWidth: null }));
    expect(await loadPreferences(file)).toMatchObject(visible);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test.each([
  { showToolbar: false, showPaneHeaders: true },
  { showToolbar: true, showPaneHeaders: false },
])("persists independent toolbar and pane header choices %o", async visibility => {
  const directory = await mkdtemp(path.join(tmpdir(), "stereo-preferences-"));
  const file = path.join(directory, "transcript.json");
  try {
    await savePreferences(file, { ...defaults, ...visibility });
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject(visibility);
    expect(await loadPreferences(file)).toMatchObject(visibility);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("preserves Auto pane headers when preferences are reopened", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "stereo-preferences-"));
  const file = path.join(directory, "transcript.json");
  try {
    const { autoPaneHeaderRows: _threshold, ...older } = arrangement;
    await writeFile(file, JSON.stringify({ ...older, showPaneHeaders: "auto" }));
    expect(await loadPreferences(file)).toMatchObject({ showPaneHeaders: "auto", autoPaneHeaderRows: 32 });
    const options = { showToolbar: false, showPaneHeaders: "auto", autoPaneHeaderRows: 16 } as const;
    await savePreferences(file, { ...defaults, ...options });
    expect(await loadPreferences(file)).toMatchObject(options);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("restores a one-row Conversation height with pane headers hidden", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "stereo-preferences-"));
  const file = path.join(directory, "transcript.json");
  try {
    const compact = { layout: "rows", chatHeight: 1, showPaneHeaders: false } as const;
    await savePreferences(file, { ...defaults, ...compact });
    expect(await loadPreferences(file)).toMatchObject(compact);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test.each([
  { showToolbar: "off" }, { showPaneHeaders: null }, { autoPaneHeaderRows: 0 },
  { autoPaneHeaderRows: 1.5 }, { autoPaneHeaderRows: "16" },
])("rejects an invalid display visibility setting %o", async invalid => {
  const directory = await mkdtemp(path.join(tmpdir(), "stereo-preferences-"));
  const file = path.join(directory, "transcript.json");
  try {
    await writeFile(file, JSON.stringify({ ...arrangement, ...invalid }));
    await expect(loadPreferences(file)).rejects.toThrow("Invalid pi-stereo-view preferences");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("leaves tool durations and model usage off unless chosen", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "stereo-preferences-"));
  const file = path.join(directory, "transcript.json");
  try {
    expect(await loadPreferences(file)).toMatchObject({ showToolDurations: false, showModelUsage: false });
    await writeFile(file, JSON.stringify({ side: "right", chatWidth: 73 }));
    expect(await loadPreferences(file)).toMatchObject({ side: "right", chatWidth: 73, showToolDurations: false, showModelUsage: false });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test.each([
  { showToolDurations: true, showModelUsage: false },
  { showToolDurations: false, showModelUsage: true },
])("persists independent tool duration and model usage choices %o", async metrics => {
  const directory = await mkdtemp(path.join(tmpdir(), "stereo-preferences-"));
  const file = path.join(directory, "transcript.json");
  try {
    await savePreferences(file, { ...defaults, ...metrics });
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject(metrics);
    expect(await loadPreferences(file)).toMatchObject(metrics);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test.each([{ showToolDurations: "on" }, { showModelUsage: null }])("rejects an invalid metric setting %o", async invalid => {
  const directory = await mkdtemp(path.join(tmpdir(), "stereo-preferences-"));
  const file = path.join(directory, "transcript.json");
  try {
    await writeFile(file, JSON.stringify({ ...arrangement, ...invalid }));
    await expect(loadPreferences(file)).rejects.toThrow();
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test.each([{ turns: "on" }, { turnHoverMix: 200 }, { turnHoverColor: "blue" }, { turnHoverColor: "#12345" }, { turnClock: "yes" }, { turnStripe: "rainbow" }, { turnStripeWidth: 1 }, { turnStripeWidth: 9 }, { turnStripeWidth: 5.5 }, { turnStripeWidth: "7" }, { turnBackground: 1 }, { turnSeparator: "on" }, { turnClockMix: 0 }, { turnStripeMix: 101 }, { turnBackgroundMix: 2.5 }, { turnHover: "yes" }, { goTo: "elsewhere" }])("rejects an invalid turn setting %o", async invalid => {
  const directory = await mkdtemp(path.join(tmpdir(), "stereo-preferences-"));
  const file = path.join(directory, "transcript.json");
  try {
    await writeFile(file, JSON.stringify({ ...arrangement, ...invalid }));
    await expect(loadPreferences(file)).rejects.toThrow("Invalid pi-stereo-view preferences");
  } finally { await rm(directory, { recursive: true, force: true }); }
});
