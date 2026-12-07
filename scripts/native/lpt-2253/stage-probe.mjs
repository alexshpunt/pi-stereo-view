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
          dockHeight: safe(() => this.dockHeight?.()),
          viewportHeight: safe(() => this.activity ? this.viewportHeight?.(this.activity) : undefined),
        }));
      }
    }
`;
writeFileSync(file, source.replace(anchor, anchor + probe));
