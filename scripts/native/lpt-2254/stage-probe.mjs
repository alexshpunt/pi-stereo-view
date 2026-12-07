// Patches the STAGED copy of the Stereo mod (never the repository) so the real view reports what it holds.
//
// Once per 200 ms the view prints one line `stereo-native-dock {...}` to the App's stdout (the case's app.log). The
// probe reads only what the view already keeps; it works before and after the dock exists:
//   - `terminals` is `this.terminals.snapshotForProbe()` when the view has a terminal store (null otherwise):
//       { connected, generation, items: [{ id, name, status, tail, startedAt }] }
//   - `dock` is `this.dockHost.snapshotForProbe()` when the view has a dock host (null otherwise):
//       { occupants: [{ id, mode, visible, height }] }
// Terminal text appears only as the tail lines of synthetic terminals of this harness.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [mod] = process.argv.slice(2);
const file = join(mod, "rpc-preview-view.js");
const source = readFileSync(file, "utf8");
const anchor = "  tick() {";
if (source.split(anchor).length !== 2) throw new Error("Expected one GUI v2 tick method.");

const probe = `
    if (this.ready && this.shown()) {
      const now = Date.now();
      if (now - (this.nativeDockProbeAt ?? 0) >= 200) {
        this.nativeDockProbeAt = now;
        const safe = read => { try { return read() ?? null; } catch (error) { return { error: String(error?.message ?? error).slice(0, 120) }; } };
        const column = this.activity ?? this.chat;
        console.log("stereo-native-dock " + JSON.stringify({
          at: now,
          ready: this.ready,
          generation: this.generation,
          activity: !!this.activity,
          offset: safe(() => column.scroll.offset().y),
          rows: safe(() => column.rows.length),
          tools: safe(() => column.rows.filter(row => row.kind === "tool").map(row => ({ id: row.id, name: row.name, status: row.status }))),
          terminals: safe(() => this.terminals?.snapshotForProbe?.()),
          dock: safe(() => this.dockHost?.snapshotForProbe?.()),
          focusDock: safe(() => [...(this.dockItemFocus ?? [])].filter(([, handle]) => handle.is_focused()).map(([id]) => id)),
          focusControls: safe(() => [...this.activityControlFocus].filter(([, handle]) => handle.is_focused()).map(([id]) => id)),
          focusToggle: safe(() => this.splitToggleFocus?.is_focused()),
          dockHeight: safe(() => this.dockHeight?.()),
          viewportHeight: safe(() => this.activity ? this.viewportHeight?.(this.activity) : undefined),
        }));
      }
    }
`;
writeFileSync(file, source.replace(anchor, anchor + probe));

// The terminal popup (LPT-2254): the overlay copy prints `stereo-native-popup {...}` (at most one line per 200 ms) with the
// popup's own report: status, follow state, rows, scroll, focus, notices (fixed sentences, never terminal text).
const popupFile = join(mod, "rpc-terminal-popup.js");
const popupSource = readFileSync(popupFile, "utf8");
const popupAnchor = "  #tick(cx) {\n    if (!this.open) return;\n";
if (popupSource.split(popupAnchor).length !== 2) throw new Error("Expected one popup tick method.");
const popupProbe = `
    const nativeNow = Date.now();
    if (nativeNow - (this.nativeProbeAt ?? 0) >= 200) {
      this.nativeProbeAt = nativeNow;
      try { console.log("stereo-native-popup " + JSON.stringify({ at: nativeNow, ...this.snapshot(), loaded: this.loaded })); } catch {}
    }
`;
const disposeAnchor = "  dispose() {\n    if (!this.open) return;\n    this.open = false;\n";
if (popupSource.split(disposeAnchor).length !== 2) throw new Error("Expected one popup dispose method.");
const closedProbe = `    console.log("stereo-native-popup " + JSON.stringify({ at: Date.now(), open: false, closed: true }));\n`;
writeFileSync(popupFile, popupSource.replace(popupAnchor, popupAnchor + popupProbe).replace(disposeAnchor, disposeAnchor + closedProbe));
