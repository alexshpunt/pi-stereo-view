import { mkdir, mkdtemp, readFile, readdir, rm, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { defaults, loadPreferences, savePreferences } from "../src/preferences.ts";

let dir: string;
let file: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "stereo-lock-"));
  file = path.join(dir, "transcript.json");
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

it("saves only after the writer that holds the shared lock has finished", async () => {
  await mkdir(file + ".lock");
  let done = false;
  const saving = savePreferences(file, { ...defaults, showToolbar: false }).then(() => { done = true; });
  await new Promise(resolve => setTimeout(resolve, 200));
  expect(done).toBe(false);
  await expect(readFile(file, "utf8")).rejects.toThrow();
  await rm(file + ".lock", { recursive: true });
  await saving;
  expect((await loadPreferences(file)).showToolbar).toBe(false);
  expect(await readdir(dir)).toEqual(["transcript.json"]);
});

it("replaces a lock that was left behind more than ten seconds ago", async () => {
  await mkdir(file + ".lock");
  const old = new Date(Date.now() - 20_000);
  await utimes(file + ".lock", old, old);
  await savePreferences(file, { ...defaults, turns: false });
  expect((await loadPreferences(file)).turns).toBe(false);
  expect(await readdir(dir)).toEqual(["transcript.json"]);
});

it("keeps the previous file and reports the failure when the lock stays held", async () => {
  await savePreferences(file, defaults);
  const before = await readFile(file, "utf8");
  await mkdir(file + ".lock");
  await expect(savePreferences(file, { ...defaults, turns: false })).rejects.toMatchObject({ code: "LOCKED" });
  expect(await readFile(file, "utf8")).toBe(before);
  expect((await readdir(dir)).sort()).toEqual(["transcript.json", "transcript.json.lock"]);
});
