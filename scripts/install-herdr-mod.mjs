#!/usr/bin/env node
// Install this checkout's Stereo View mod and verify every source file after copying.
import { cpSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const source = resolve(dirname(fileURLToPath(import.meta.url)), "../herdr/mods/stereo-view");
const home = process.argv[2];
if (!home || process.argv.length !== 3) throw new Error("Usage: node scripts/install-herdr-mod.mjs <herdr-app-home>");
const destination = resolve(home, "mods/stereo-view");
if (source === destination || destination.startsWith(source + "/")) throw new Error("Destination overlaps source");
cpSync(source, destination, { recursive: true });
let checked = 0;
function verify(dir = "") {
  for (const entry of readdirSync(join(source, dir), { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) verify(path);
    else if (entry.isFile()) {
      if (!readFileSync(join(source, path)).equals(readFileSync(join(destination, path)))) throw new Error(`Install verification failed: ${path}`);
      checked++;
    } else throw new Error(`Unexpected source entry: ${path}`);
  }
}
verify();
console.log(`Installed and verified ${checked} files in ${destination}`);
