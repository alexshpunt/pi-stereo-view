import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { installedRuntime } from "../src/rpc-installed.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("installed GUI v2 runtime", () => {
  it("uses the profile's managed pin when Stereo was loaded from a checkout", () => {
    const root = mkdtempSync(join(tmpdir(), "stereo-checkout-")); roots.push(root);
    const checkout = join(root, "checkout", "src");
    const agent = join(root, "agent");
    const managed = join(agent, "pierdr-packages", "pi-stereo-view");
    const selected = join(managed, "revisions", "b".repeat(40), "src");
    mkdirSync(checkout, { recursive: true }); mkdirSync(selected, { recursive: true });
    writeFileSync(join(checkout, "rpc-pane-runtime.ts"), "");
    writeFileSync(join(managed, "package.json"), JSON.stringify({ pierdrManaged: { owner: "pierdr/curated-package-v1", revision: "b".repeat(40) } }));
    writeFileSync(join(selected, "rpc-switch-contract.json"), '{"version":1}');
    for (const name of ["rpc-pane-runtime.ts", "rpc-pane-supervisor.mjs", "rpc-pane-writer-watchdog.mjs"]) writeFileSync(join(selected, name), "");
    const loaded = pathToFileURL(join(checkout, "rpc-pane-runtime.ts")).href;
    expect(installedRuntime(loaded, agent).runtime).toBe(pathToFileURL(join(selected, "rpc-pane-runtime.ts")).href);
    expect(installedRuntime(loaded, join(root, "standalone-agent")).runtime).toBe(loaded);
    rmSync(join(managed, "package.json"));
    expect(() => installedRuntime(loaded, agent)).toThrow(/reload/i);
  });

  it("refuses an incomplete installed snapshot with recovery guidance", () => {
    const root = mkdtempSync(join(tmpdir(), "stereo-incomplete-")); roots.push(root);
    const agent = join(root, "agent");
    const managed = join(agent, "pierdr-packages", "pi-stereo-view");
    const src = join(managed, "revisions", "a".repeat(40), "src");
    const installed = join(managed, "revisions", "b".repeat(40), "src");
    mkdirSync(src, { recursive: true }); mkdirSync(installed, { recursive: true });
    writeFileSync(join(src, "rpc-pane-runtime.ts"), "");
    writeFileSync(join(installed, "rpc-switch-contract.json"), '{"version":1}');
    writeFileSync(join(managed, "package.json"), JSON.stringify({ pierdrManaged: { owner: "pierdr/curated-package-v1", revision: "b".repeat(40) } }));
    const loaded = pathToFileURL(join(src, "rpc-pane-runtime.ts")).href;
    for (const name of ["rpc-pane-runtime.ts", "rpc-pane-supervisor.mjs", "rpc-pane-writer-watchdog.mjs"]) {
      expect(() => installedRuntime(loaded, agent)).toThrow(/reload/i);
      writeFileSync(join(installed, name), "");
    }
    expect(installedRuntime(loaded, agent).runtime).toBe(pathToFileURL(join(installed, "rpc-pane-runtime.ts")).href);
  });

  it("selects the installed pin rather than the revision loaded by the Pi", () => {
    const root = mkdtempSync(join(tmpdir(), "stereo-installed-")); roots.push(root);
    const old = "a".repeat(40), next = "b".repeat(40);
    const agent = join(root, "agent");
    const managed = join(agent, "pierdr-packages", "pi-stereo-view");
    const src = join(managed, "revisions", old, "src");
    const nextSrc = join(managed, "revisions", next, "src");
    mkdirSync(src, { recursive: true }); mkdirSync(nextSrc, { recursive: true });
    writeFileSync(join(src, "rpc-pane-runtime.ts"), "");
    writeFileSync(join(nextSrc, "rpc-switch-contract.json"), '{"version":1}');
    for (const name of ["rpc-pane-runtime.ts", "rpc-pane-supervisor.mjs", "rpc-pane-writer-watchdog.mjs"]) writeFileSync(join(nextSrc, name), "");
    writeFileSync(join(managed, "package.json"), JSON.stringify({ pierdrManaged: { owner: "pierdr/curated-package-v1", revision: next } }));
    // A surviving stub may outlive deletion of the revision it loaded.
    rmSync(src, { recursive: true });
    const result = installedRuntime(pathToFileURL(join(src, "rpc-pane-runtime.ts")).href, agent);
    expect(result.runtime).toBe(pathToFileURL(join(nextSrc, "rpc-pane-runtime.ts")).href);
    expect(result.supervisor.href).toBe(pathToFileURL(join(nextSrc, "rpc-pane-supervisor.mjs")).href);
    expect(result.watchdog.href).toBe(pathToFileURL(join(nextSrc, "rpc-pane-writer-watchdog.mjs")).href);
    writeFileSync(join(nextSrc, "rpc-switch-contract.json"), '{"version":2}');
    expect(() => installedRuntime(pathToFileURL(join(src, "rpc-pane-runtime.ts")).href, agent)).toThrow();
  });
});
