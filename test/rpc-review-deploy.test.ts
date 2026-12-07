import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";

it("installs a Review revision only after the native matrix passes for both exact checkouts", () => {
  const root = mkdtempSync(join(tmpdir(), "stereo-review-proof-"));
  const stereo = join(root, "stereo");
  const paste = join(root, "paste");
  const review = join(root, "review");
  const proof = join(root, "passed.json");
  function write(path: string, text: string) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  function commitFixture(checkout: string) {
    const git = (...args: string[]) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();
    git("init", "--quiet", "--template=");
    git("add", ".");
    git("-c", "user.name=Review Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgSign=false", "commit", "--quiet", "-m", "Fixture");
    return git("rev-parse", "HEAD");
  }
  const install = () => spawnSync(process.execPath, [join(stereo, "scripts/install-herdr-review-mod.mjs"), review,
    "--paste", paste, "--proof", proof], { encoding: "utf8" });
  try {
    mkdirSync(join(stereo, "scripts"), { recursive: true });
    for (const script of ["install-herdr-mod.mjs", "install-herdr-review-mod.mjs"]) {
      copyFileSync(new URL(`../scripts/${script}`, import.meta.url), join(stereo, "scripts", script));
    }
    write(join(stereo, "herdr/mods/stereo-view/main.js"), "export const view = 'fixture';");
    write(join(paste, "herdr/mods/paste-composer/main.js"), "export function createRpcComposer() {}");
    const stereoCommit = commitFixture(stereo);
    const pasteCommit = commitFixture(paste);
    const frames = ["paper-wide-collapsed.png", "paper-wide-expanded.png", "paper-280-collapsed.png", "paper-280-expanded.png",
      "ink-wide-collapsed.png", "ink-wide-expanded.png", "ink-280-collapsed.png", "ink-280-expanded.png"];
    const receipt = { kind: "gui-v2-native-goldens-v1", stereoCommit, pasteCommit, stereoDirty: false, pasteDirty: false, frames };

    expect(install().status).not.toBe(0);
    write(proof, JSON.stringify({ ...receipt, frames: receipt.frames.slice(0, 7) }));
    expect(install().stderr).toContain("passing GUI v2 native golden matrix is required");
    write(proof, JSON.stringify({ ...receipt, frames: [...frames.slice(0, 7), "spare.png"] }));
    expect(install().stderr).toContain("passing GUI v2 native golden matrix is required");
    write(proof, JSON.stringify({ ...receipt, stereoDirty: true }));
    expect(install().stderr).toContain("passing GUI v2 native golden matrix is required");
    write(proof, JSON.stringify({ ...receipt, pasteCommit: stereoCommit }));
    expect(install().stderr).toContain("exact Stereo View and Paste Composer commits");
    expect(existsSync(review)).toBe(false);

    write(proof, JSON.stringify(receipt));
    const untracked = join(paste, "herdr/mods/paste-composer/untracked.js");
    write(untracked, "export const dirty = true;");
    expect(install().stderr).toContain("Use a clean herdr/mods/paste-composer checkout");
    expect(existsSync(review)).toBe(false);
    rmSync(untracked);

    expect(install().status).toBe(0);
    expect(existsSync(join(review, "mods/stereo-view/main.js"))).toBe(true);
    expect(existsSync(join(review, "mods/stereo-view/paste-composer/main.js"))).toBe(true);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
