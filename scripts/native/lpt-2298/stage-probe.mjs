// Patches the STAGED copy of the Stereo mod (never the repository) for the LPT-2298 native run: the LPT-2253 probe (the view prints
// `stereo-native-dock {...}` to the App's stdout, the case's app.log) extended with what the ask form needs to be asserted:
//   - `asks`: the ask store's `snapshotForProbe()` (connected, ready, stale, flow ids and statuses; never question or answer text)
//   - `dock.occupants[]`: the terminals occupant and the `ask` occupant (mode, visible, step, phase, answered count, guard)
//   - `placement`, `dockMeasuredChat`, `paneHeight`
// Nothing here clicks or answers: the real form is driven by the harness's window messages like a reader would.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const [mod] = process.argv.slice(2);
if (!mod) throw new Error("Usage: node stage-probe.mjs STAGED_MOD_DIR");

execFileSync(process.execPath, [join(here, "../lpt-2253/stage-probe.mjs"), mod], { stdio: "inherit" });

const file = join(mod, "rpc-preview-view.js");
let source = readFileSync(file, "utf8");
const from = "dockHeight: safe(() => this.dockHeight?.()),";
if (source.split(from).length !== 2) throw new Error(`Expected exactly one: ${from}`);
source = source.replace(from, `${from}
          asks: safe(() => this.asks?.snapshotForProbe?.()),
          placement: safe(() => this.dockPlacement?.()),
          dockMeasuredChat: safe(() => this.dockMeasuredChat),
          paneHeight: safe(() => this.height),`);
writeFileSync(file, source);
