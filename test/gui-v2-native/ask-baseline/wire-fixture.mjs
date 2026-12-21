// Harden the pinned fixture's optional driver-probe hook in the runner snapshot.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [repo] = process.argv.slice(2);
if (!repo) throw new Error("Expected the native runner source snapshot");
const file = join(repo, "scripts/native/lpt-2297/run.sh");
const source = readFileSync(file, "utf8");
const locate = 'driver_probe=$(dirname -- "$driver_file")/extend-probe.mjs';
const optional = 'if [[ -f $driver_probe ]]; then node "$driver_probe" "$out/stage/mods/stereo-view"; fi';
const start = '"$runtime/bin/hc" server start';
for (const part of [locate, optional, start]) {
  if (source.split(part).length !== 2) throw new Error(`Unexpected pinned fixture: expected one ${part}`);
}
if (!(source.indexOf(locate) < source.indexOf(optional) && source.indexOf(optional) < source.indexOf(start))) {
  throw new Error("Unexpected fixture order: probe must run before Core and App start");
}
writeFileSync(file, source.replace(optional, 'node "$driver_probe" "$out/stage/mods/stereo-view"'));
