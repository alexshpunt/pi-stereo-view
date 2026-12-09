import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { installedRuntime } from "../src/rpc-installed.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("installed GUI v2 runtime", () => {
  it("selects the installed pin rather than the revision loaded by the Pi", () => {
    const root = mkdtempSync(join(tmpdir(), "stereo-installed-")); roots.push(root);
    const old = "a".repeat(40), next = "b".repeat(40);
    const src = join(root, "revisions", old, "src");
    const nextSrc = join(root, "revisions", next, "src");
    mkdirSync(src, { recursive: true }); mkdirSync(nextSrc, { recursive: true });
    writeFileSync(join(src, "rpc-pane-runtime.ts"), "");
    writeFileSync(join(nextSrc, "rpc-switch-contract.json"), '{"version":1}');
    writeFileSync(join(root, "package.json"), JSON.stringify({ pierdrManaged: { owner: "pierdr/curated-package-v1", revision: next } }));
    const result = installedRuntime(pathToFileURL(join(src, "rpc-pane-runtime.ts")).href);
    expect(result.runtime).toBe(pathToFileURL(join(nextSrc, "rpc-pane-runtime.ts")).href);
    expect(result.supervisor.href).toBe(pathToFileURL(join(nextSrc, "rpc-pane-supervisor.mjs")).href);
    expect(result.watchdog.href).toBe(pathToFileURL(join(nextSrc, "rpc-pane-writer-watchdog.mjs")).href);
    writeFileSync(join(nextSrc, "rpc-switch-contract.json"), '{"version":2}');
    expect(() => installedRuntime(pathToFileURL(join(src, "rpc-pane-runtime.ts")).href)).toThrow();
  });
});
