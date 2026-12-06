#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scripts = dirname(fileURLToPath(import.meta.url));
const stereo = resolve(scripts, "..");
const [home, pasteFlag, paste, proofFlag, proofFile, ...extra] = process.argv.slice(2);
if (!home || pasteFlag !== "--paste" || !paste || proofFlag !== "--proof" || !proofFile || extra.length) {
  throw new Error("Usage: node scripts/install-herdr-review-mod.mjs <review-app-home> --paste <paste-checkout> --proof <passed.json>");
}

const commitOf = (checkout, mod) => {
  const git = (...args) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();
  if (git("status", "--porcelain", "--untracked-files=no") ||
      git("status", "--porcelain", "--untracked-files=all", "--ignored=matching", "--", mod)) {
    throw new Error(`Use a clean ${mod} checkout for a Review install.`);
  }
  return git("rev-parse", "HEAD");
};

const requiredFrames = ["paper-wide", "paper-280", "ink-wide", "ink-280"].flatMap(
  name => ["collapsed", "expanded"].map(state => `${name}-${state}.png`),
);
const proof = JSON.parse(readFileSync(proofFile, "utf8"));
if (proof?.kind !== "gui-v2-native-goldens-v1" || proof.stereoDirty !== false || proof.pasteDirty !== false ||
    !Array.isArray(proof.frames) || proof.frames.length !== requiredFrames.length ||
    !requiredFrames.every(name => proof.frames.includes(name))) {
  throw new Error("A passing GUI v2 native golden matrix is required for a Review install.");
}
if (proof.stereoCommit !== commitOf(stereo, "herdr/mods/stereo-view") ||
    proof.pasteCommit !== commitOf(paste, "herdr/mods/paste-composer")) {
  throw new Error("The native golden pass must use these exact Stereo View and Paste Composer commits.");
}

execFileSync(process.execPath, [resolve(scripts, "install-herdr-mod.mjs"), home, "--paste", paste], { stdio: "inherit" });
