// LPT-2299: also adds `kit` (window kit snapshot: kinds, rectangles, counts), `askUi` (form size dock|sheet|max, remembered height,
// own height, the occupant probe with the focused control: also while the sheet shows the form), `formBox`, `paneWidth`.
// Patches the STAGED copy of the Stereo mod (never the repository) for the LPT-2297 native run: the LPT-2253 probe (the view prints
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
const openTerminal = "    openTerminalPopup(id, opener);";
if (source.split(openTerminal).length !== 2) throw new Error(`Expected exactly one: ${openTerminal}`);
source = source.replace(openTerminal, `    this.probeTerminalOpens = (this.probeTerminalOpens ?? 0) + 1;\n${openTerminal}`);
const from = "dockHeight: safe(() => this.dockHeight?.()),";
if (source.split(from).length !== 2) throw new Error(`Expected exactly one: ${from}`);
source = source.replace(from, `${from}
          asks: safe(() => this.asks?.snapshotForProbe?.()),
          placement: safe(() => this.dockPlacement?.()),
          dockMeasuredChat: safe(() => this.dockMeasuredChat),
          paneHeight: safe(() => this.height),
          paneWidth: safe(() => this.width),
          kit: safe(() => windowKit.snapshot()),
          terminalOpens: this.probeTerminalOpens ?? 0,
          kitTitleFocus: safe(() => windowKit.openKinds().find(kind => windowKit.shared.copies.get(windowKit.shared.wins[kind].overlay)?.title.is_focused()) ?? null),
          formBox: safe(() => this.formBox?.size),
          focusedAsk: safe(() => [...this.dockFocus].find(([id, handle]) => id.startsWith("rpc-ask-") && handle.is_focused())?.[0]),
          scrollPage: safe(() => this.askOccupant?.pageScroll?.offset()?.y),
          scrollOutline: safe(() => this.askOccupant?.outlineScroll?.offset()?.x),
          askUi: safe(() => ({
            size: this.askOccupant?.size?.(), memory: this.askOccupant?.ui?.height ?? null, formHeight: this.askOccupant?.formHeight,
            handleHover: this.askOccupant?.handleHover, probe: this.askOccupant?.probe?.(),
          })),`);
writeFileSync(file, source);
