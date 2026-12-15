import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { selectSharedBroker, sharedBrokerForPlan } from "../src/rpc-pane-runtime.ts";
import { defaults, savePreferences } from "../src/preferences.ts";

test("recovery keeps the original pane mode; legacy plans keep the old environment behavior", () => {
  try {
    vi.stubEnv("PI_STEREO_SHARED_BROKER", "0");
    expect(sharedBrokerForPlan({ sharedBroker: true })).toBe(true);
    expect(sharedBrokerForPlan({})).toBe(false);
    vi.stubEnv("PI_STEREO_SHARED_BROKER", "1");
    expect(sharedBrokerForPlan({ sharedBroker: false })).toBe(false);
    expect(sharedBrokerForPlan({})).toBe(true);
  } finally { vi.unstubAllEnvs(); }
});

test("new panes select the saved setting unless the environment overrides it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "stereo-broker-setting-"));
  const file = join(dir, "transcript.json");
  try {
    expect(selectSharedBroker(dir, {})).toBe(true);
    await writeFile(file, JSON.stringify({ side: "left" }));
    expect(selectSharedBroker(dir, {})).toBe(true);
    await writeFile(file, JSON.stringify({ sharedBroker: true }));
    expect(selectSharedBroker(dir, {})).toBe(true);
    expect(selectSharedBroker(dir, { PI_STEREO_SHARED_BROKER: "0" })).toBe(false);
    expect(selectSharedBroker(dir, { PI_STEREO_SHARED_BROKER: "" })).toBe(false);
    await writeFile(file, JSON.stringify({ sharedBroker: false }));
    expect(selectSharedBroker(dir, {})).toBe(false);
    expect(selectSharedBroker(dir, { PI_STEREO_SHARED_BROKER: "1" })).toBe(true);
    await writeFile(file, JSON.stringify({ sharedBroker: "true" }));
    expect(() => selectSharedBroker(dir, {})).toThrow();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a pane saving stale display settings preserves the current launch setting", async () => {
  const dir = await mkdtemp(join(tmpdir(), "stereo-broker-setting-"));
  const file = join(dir, "transcript.json");
  try {
    await writeFile(file, JSON.stringify({ side: "left", chatWidth: null, sharedBroker: true }));
    await savePreferences(file, defaults);
    expect(JSON.parse(await readFile(file, "utf8")).sharedBroker).toBe(true);
    expect(selectSharedBroker(dir, {})).toBe(true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
