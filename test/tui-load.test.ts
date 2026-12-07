import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";

const src = path.resolve("src");
const resolveRelative = (from: string, specifier: string): string | undefined => {
  const base = path.resolve(path.dirname(from), specifier);
  return [base, base.replace(/\.js$/, ".ts"), base + ".ts"].find(candidate => /\.(ts|js|mjs)$/.test(candidate) && existsSync(candidate));
};

/** Every module and package the extension reads at startup, following only static value imports. */
function staticClosure(entry: string): { files: Set<string>; packages: Set<string> } {
  const files = new Set<string>(), packages = new Set<string>();
  const visit = (file: string): void => {
    if (files.has(file)) return;
    files.add(file);
    const text = readFileSync(file, "utf8");
    const statement = /^(import|export)\s+(type\s+)?(?:(?:\{[^}]*\}|\*(?:\s+as\s+[\w$]+)?|[\w$]+(?:\s*,\s*\{[^}]*\})?)\s+from\s+)?["']([^"']+)["']/gm;
    for (const match of text.matchAll(statement)) {
      if (match[2]) continue;
      const specifier = match[3];
      if (specifier.startsWith(".")) { const next = resolveRelative(file, specifier); if (next) visit(next); }
      else if (!specifier.startsWith("node:")) packages.add(specifier);
    }
  };
  visit(entry);
  return { files, packages };
}

// Plain Pi, without Herdr, must not pay for the GUI bridge: its modules load on demand when HC_TERMINAL_ID is set.
test("the terminal extension does not load the GUI bridge or its packages at startup", () => {
  const { files, packages } = staticClosure(path.join(src, "index.ts"));
  const loaded = [...files].map(file => path.basename(file));
  for (const name of ["gui-bridge.ts", "gui-stream.ts", "gui-tree.ts", "gui-live-pages.ts", "gui-reply-diagrams.ts", "gui-hold.ts"]) expect(loaded).not.toContain(name);
  expect([...packages].sort()).toEqual(["@earendil-works/pi-coding-agent", "@earendil-works/pi-tui"]);
});
