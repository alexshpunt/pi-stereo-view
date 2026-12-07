// Patches the STAGED copy of the Stereo mod (never the repository) so the real view reports what it holds (LPT-2256).
//
// Once per 200 ms the view prints one line `stereo-native-dock {...}` to the App's stdout (the case's app.log):
//   - `tools`: every tool row as the view SHOWS it (`shownRow`): { id, callId, name, status, label, tone, ms }
//   - `terminals`: the terminal store's snapshotForProbe(); `dock`: the dock host's snapshotForProbe()
// and one line `stereo-native-stop {...}` when it stops a terminal.
//
// A GUI Stop needs the composer-owning view (the broker refuses it from anyone else), and the dock has no Stop button until
// the popup of LPT-2254 lands. So the staged view stops a terminal itself, driven by the terminal's own output: when a
// running terminal named `stopme` prints a line containing `STOP-NOW`, the view calls the same bridge `stop` the popup will call.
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
        for (const item of safe(() => this.terminals?.all?.()) ?? []) {
          if (item.name !== "stopme" || item.status !== "running" || !(item.tail ?? []).some(line => line.includes("STOP-NOW"))) continue;
          this.nativeStopped ??= new Set();
          if (this.nativeStopped.has(item.id)) continue;
          this.nativeStopped.add(item.id);
          const note = fields => console.log("stereo-native-stop " + JSON.stringify({ at: Date.now(), id: item.id, ...fields }));
          Promise.resolve(this.client.terminal("stop", { id: item.id })).then(result => note({ result }), error => note({ error: String(error?.message ?? error) }));
        }
        console.log("stereo-native-dock " + JSON.stringify({
          at: now,
          ready: this.ready,
          generation: this.generation,
          activity: !!this.activity,
          offset: safe(() => column.scroll.offset().y),
          rows: safe(() => column.rows.length),
          tools: safe(() => column.rows.filter(row => row.kind === "tool").map(row => {
            const shown = shownRow(row, this.terminals);
            return { id: row.id, callId: row.callId, name: row.name, status: shown.status, label: shown.terminal?.label, tone: shown.terminal?.tone, ms: shown.durationMs };
          })),
          terminals: safe(() => this.terminals?.snapshotForProbe?.()),
          dock: safe(() => this.dockHost?.snapshotForProbe?.()),
          dockHeight: safe(() => this.dockHeight?.()),
          viewportHeight: safe(() => this.activity ? this.viewportHeight?.(this.activity) : undefined),
        }));
      }
    }
`;
writeFileSync(file, source.replace(anchor, anchor + probe));
