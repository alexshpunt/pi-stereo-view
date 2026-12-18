import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defineConfig } from "vitest/config";
import base from "./vitest.config.ts";

// A new test must be classified before it can silently enter or leave the release gate.
const suites = JSON.parse(readFileSync("test/suites.json", "utf8")) as { tui: string[]; gui: string[] };
function testFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name).replaceAll("\\", "/");
    return entry.isDirectory() ? testFiles(path) : path.endsWith(".test.ts") ? [path] : [];
  });
}
const classified = [...suites.tui, ...suites.gui].sort();
const actual = testFiles("test").sort();
if (new Set(classified).size !== classified.length || JSON.stringify(classified) !== JSON.stringify(actual)) {
  throw new Error("Classify every test exactly once in test/suites.json before running the TUI check.");
}

// These files also contain GUI-only cases; the full check still runs those cases.
process.env.STEREO_TUI_ONLY = "1";
export default defineConfig({ ...base, test: { ...base.test, include: suites.tui } });
