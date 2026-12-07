#!/usr/bin/env node
// Install this checkout's Stereo View mod and verify every source file after copying.
import { cpSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const source = resolve(dirname(fileURLToPath(import.meta.url)), "../herdr/mods/stereo-view");
const [home, flag, pasteRoot, ...extra] = process.argv.slice(2);
if (!home || extra.length || (flag !== undefined && (flag !== "--paste" || !pasteRoot)))
  throw new Error("Usage: node scripts/install-herdr-mod.mjs <herdr-app-home> [--paste <pi-agent-paste-checkout>]");
const destination = resolve(home, "mods/stereo-view");
if (source === destination || destination.startsWith(source + "/")) throw new Error("Destination overlaps source");
cpSync(source, destination, { recursive: true });
let checked = 0;
function verify(source, destination, dir = "") {
  for (const entry of readdirSync(join(source, dir), { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) verify(source, destination, path);
    else if (entry.isFile()) {
      if (!readFileSync(join(source, path)).equals(readFileSync(join(destination, path)))) throw new Error(`Install verification failed: ${path}`);
      checked++;
    } else throw new Error(`Unexpected source entry: ${path}`);
  }
}
verify(source, destination);
if (pasteRoot) {
  // Herdr keeps every mod's JavaScript graph inside its directory. Stage the shared composer here
  // instead of importing across mod boundaries or keeping a second, diverging copy in Stereo.
  const composer = resolve(pasteRoot, "herdr/mods/paste-composer");
  if (!readFileSync(join(composer, "main.js"), "utf8").includes("export function createRpcComposer("))
    throw new Error("The Paste Composer checkout does not support RPC");
  const embedded = join(destination, "paste-composer");
  cpSync(composer, embedded, { recursive: true });
  verify(composer, embedded);
}
console.log(`Installed and verified ${checked} files in ${destination}`);
