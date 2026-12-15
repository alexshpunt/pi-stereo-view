import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { loadPreferences, setOpenedWorkView } from "../src/preferences.ts";
import { withFileLock } from "../src/file-lock.ts";

test("updates the opened work view without losing other settings", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "stereo-opened-work-"));
  const file = path.join(dir, "transcript.json");
  try {
    await setOpenedWorkView(file, "whole");
    expect((await loadPreferences(file)).openedWorkView).toBe("whole");
    await writeFile(file, JSON.stringify({ side: "right", chatWidth: 42, sharedBroker: false, other: { keep: true } }));
    for (const value of ["strip", "window", "whole"] as const) {
      expect(await setOpenedWorkView(file, value)).toBe(value);
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ side: "right", chatWidth: 42, sharedBroker: false, other: { keep: true }, openedWorkView: value });
    }
    const before = await readFile(file, "utf8");
    await expect(setOpenedWorkView(file, "invalid")).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe(before);
    await writeFile(file, "[");
    await expect(setOpenedWorkView(file, "window")).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe("[");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("serializes the update with another preferences writer", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "stereo-opened-work-"));
  const file = path.join(dir, "transcript.json");
  try {
    await writeFile(file, JSON.stringify({ side: "left", chatWidth: null }));
    let release!: () => void;
    let locked!: () => void;
    const ready = new Promise<void>(resolve => { locked = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    const writer = withFileLock(file, async () => {
      const object = JSON.parse(await readFile(file, "utf8"));
      locked();
      await wait;
      object.sharedBroker = false;
      await writeFile(file, JSON.stringify(object));
    });
    await ready;
    const update = setOpenedWorkView(file, "strip");
    release();
    await Promise.all([writer, update]);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ side: "left", chatWidth: null, sharedBroker: false, openedWorkView: "strip" });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
