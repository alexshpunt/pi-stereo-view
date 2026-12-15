import { createHash } from "node:crypto";
import { mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error The adapter is plain JavaScript that the settings host runs.
import { adapter } from "../src/settings-adapter.mjs";
import { defaults, loadPreferences, type Preferences } from "../src/preferences.ts";
import { fileURLToPath } from "node:url";

const packageJson = JSON.parse(await readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8"));

/** The host's JsonStore without the lock: the adapter's contract with it is read, update with a revision, unknown keys kept. */
class TestStore {
  private readonly file: string;
  constructor(file: string) { this.file = file; }
  async read(): Promise<{ object: Record<string, unknown>; revision: string }> {
    let text = "";
    try { text = await readFile(this.file, "utf8"); } catch { return { object: {}, revision: hash("") }; }
    return { object: JSON.parse(text), revision: hash(text) };
  }
  async update(expected: string | undefined, mutate: (object: Record<string, unknown>) => void): Promise<{ revision: string }> {
    const current = await this.read();
    if (expected !== undefined && expected !== current.revision) throw Object.assign(new Error("stale"), { code: "STALE_REVISION" });
    const next = structuredClone(current.object);
    mutate(next);
    const text = JSON.stringify(next, null, 2) + "\n";
    await writeFile(this.file + ".tmp", text);
    await rename(this.file + ".tmp", this.file);
    return { revision: hash(text) };
  }
}
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

class TestError extends Error {
  readonly code: string;
  readonly details?: unknown;
  constructor(code: string, message: string, details?: unknown) { super(message); this.code = code; this.details = details; }
}

let dir: string;
let file: string;
const ctx = () => ({ agentDir: dir, projectTrusted: false, home: dir, JsonStore: TestStore, SettingsError: TestError });
const schema = adapter.schema(ctx());
const rows: Array<{ id: string; type: string; default: unknown; choices?: Array<{ value: string; label: string }>; min?: number; max?: number }> =
  schema.sections.flatMap((section: { rows: never[] }) => section.rows);

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "stereo-settings-"));
  file = path.join(dir, "transcript.json");
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const read = async () => adapter.read(ctx(), "global");
const saved = async (): Promise<Record<string, unknown>> => JSON.parse(await readFile(file, "utf8"));

describe("Stereo View settings adapter", () => {
  it("uses History in the GUI settings labels", async () => {
    const labels = JSON.parse(await readFile(new URL("./fixtures/history-labels.json", import.meta.url), "utf8")).guiV2;
    expect(schema.extension.description).toBe(labels.settingsDescription);
    expect(schema.sections.find((section: { id: string }) => section.id === "activity").title).toBe(labels.settingsSection);
    expect(rows.find(row => row.id === "piWindows")!.choices!.map(choice => choice.label)).toEqual(labels.pickerChoices);
  });
  it("is declared in package.json and ships in the package", () => {
    expect(packageJson.herdrSettings).toEqual({ contract: 1, adapter: "./src/settings-adapter.mjs" });
    expect(packageJson.files).toContain("src");
  });

  it("publishes rows whose defaults are what loadPreferences resolves", async () => {
    const { values } = await read();
    for (const row of rows) expect(values[row.id], row.id).toEqual({ value: row.default, origin: "default", overridden: false });
    // Writing every default must give the preferences a fresh install has.
    let revision = (await read()).revision as string;
    for (const row of rows) revision = (await adapter.set(ctx(), { rowId: row.id, scope: "global", value: row.default, expectedRevision: revision })).revision;
    const loaded = await loadPreferences(file);
    for (const key of Object.keys(await saved()).filter(key => key !== "sharedBroker")) expect(loaded[key as keyof Preferences], key).toEqual(defaults[key as keyof Preferences]);
  });

  it("enables the shared broker by default for new panes", async () => {
    expect((await read()).values.sharedBroker).toEqual({ value: true, origin: "default", overridden: false });
  });

  it("shows only keys Stereo View saves and never session-only values", () => {
    const ids = rows.map(row => row.id);
    for (const key of ["mode", "zoom", "side", "chatWidth", "layout", "activitySideGap"]) expect(ids).not.toContain(key);
    for (const id of ids.filter(id => id !== "sharedBroker")) expect(id in defaults, id).toBe(true);
  });

  it("every choice and number bound is accepted by loadPreferences", async () => {
    for (const row of rows) {
      const candidates: unknown[] = row.type === "enum" ? row.choices!.map(choice => choice.value)
        : row.type === "number" ? [row.min, row.max].filter(value => value !== undefined)
        : row.type === "boolean" ? [true, false] : ["#12abEF", row.id === "turnHoverColor" ? "turn" : "auto"];
      for (const value of candidates) {
        await rm(file, { force: true });
        await adapter.set(ctx(), { rowId: row.id, scope: "global", value, expectedRevision: (await read()).revision });
        await expect(loadPreferences(file), `${row.id}=${String(value)}`).resolves.toBeTruthy();
        expect((await read()).values[row.id].value).toEqual(row.type === "string" ? String(value).toLowerCase() : value);
      }
    }
  });

  it("maps the readable choices to what Stereo View saves", async () => {
    const set = async (rowId: string, value: unknown) => adapter.set(ctx(), { rowId, scope: "global", value, expectedRevision: (await read()).revision });
    await set("compactTools", "full");
    await set("groupTools", "separate");
    await set("nestedTree", "raw");
    await set("streamTools", "compact");
    await set("showPaneHeaders", "auto");
    await set("turnStripeWidth", "4");
    await set("chatHeight", 12);
    expect(await saved()).toMatchObject({ compactTools: false, groupTools: false, nestedTree: false, streamTools: false, showPaneHeaders: "auto", turnStripeWidth: 4, chatHeight: 12 });
    await set("chatHeight", 0);
    await set("showPaneHeaders", "off");
    expect(await saved()).toMatchObject({ chatHeight: null, showPaneHeaders: false });
    const loaded = await loadPreferences(file);
    expect(loaded).toMatchObject({ compactTools: false, groupTools: false, nestedTree: false, streamTools: false, showPaneHeaders: false, turnStripeWidth: 4, chatHeight: null });
  });

  it("creates a file Stereo View accepts, reset removes the override, and unknown keys stay", async () => {
    await adapter.set(ctx(), { rowId: "showToolbar", scope: "global", value: false, expectedRevision: (await read()).revision });
    expect(await saved()).toMatchObject({ side: "left", chatWidth: null, showToolbar: false });
    await writeFile(file, JSON.stringify({ ...(await saved()), futureKey: { keep: true }, side: "right" }));
    const before = await read();
    expect(before.values.showToolbar).toEqual({ value: false, origin: "global", overridden: true });
    await adapter.reset(ctx(), { rowId: "showToolbar", scope: "global", expectedRevision: before.revision });
    const after = await saved();
    expect(after).toMatchObject({ side: "right", futureKey: { keep: true } });
    expect("showToolbar" in after).toBe(false);
    expect((await read()).values.showToolbar).toEqual({ value: true, origin: "default", overridden: false });
    await expect(loadPreferences(file)).resolves.toMatchObject({ showToolbar: true, side: "right" });
  });

  it("resets a whole section", async () => {
    let revision = (await read()).revision as string;
    for (const [rowId, value] of [["turns", false], ["turnClockMix", 50], ["showToolbar", false]] as const) {
      revision = (await adapter.set(ctx(), { rowId, scope: "global", value, expectedRevision: revision })).revision;
    }
    await adapter.resetSection(ctx(), { sectionId: "turns", scope: "global", expectedRevision: revision });
    const after = await saved();
    expect(after).toMatchObject({ showToolbar: false });
    expect("turns" in after || "turnClockMix" in after).toBe(false);
  });

  it("refuses a stale revision and keeps the file as it was", async () => {
    await adapter.set(ctx(), { rowId: "showToolbar", scope: "global", value: false, expectedRevision: (await read()).revision });
    const text = await readFile(file, "utf8");
    await expect(adapter.set(ctx(), { rowId: "turns", scope: "global", value: false, expectedRevision: "stale" })).rejects.toMatchObject({ code: "STALE_REVISION" });
    expect(await readFile(file, "utf8")).toBe(text);
  });

  it("refuses to edit or show a file Stereo View would reject", async () => {
    await writeFile(file, JSON.stringify({ side: "left", chatWidth: null, streamDelay: "soon" }));
    const text = await readFile(file, "utf8");
    await expect(loadPreferences(file)).rejects.toThrow();
    await expect(read()).rejects.toMatchObject({ code: "STORE_INVALID" });
    await expect(adapter.set(ctx(), { rowId: "turns", scope: "global", value: false, expectedRevision: undefined })).rejects.toMatchObject({ code: "STORE_INVALID" });
    expect(await readFile(file, "utf8")).toBe(text);
    expect((await stat(file)).isFile()).toBe(true);
  });

  it("refuses a value Stereo View would reject", async () => {
    await expect(adapter.set(ctx(), { rowId: "turnHoverColor", scope: "global", value: "red", expectedRevision: undefined })).rejects.toMatchObject({ code: "INVALID_VALUE" });
    await expect(adapter.set(ctx(), { rowId: "streamDelay", scope: "global", value: 1.5, expectedRevision: undefined })).rejects.toMatchObject({ code: "INVALID_VALUE" });
    await expect(stat(file)).rejects.toThrow();
  });

  it("needs a host that supplies the shared store", async () => {
    await expect(adapter.read({ agentDir: dir }, "global")).rejects.toMatchObject({ code: "ADAPTER_INCOMPATIBLE" });
  });
});
