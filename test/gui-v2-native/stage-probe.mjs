import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [mod, mode] = process.argv.slice(2);
if (mode !== undefined && mode !== "--shared") throw new Error("Unknown probe output.");
const shared = mode === "--shared";
const file = join(mod, "rpc-preview-view.js");
const source = readFileSync(file, "utf8");
const anchor = "  tick() {";
if (source.split(anchor).length !== 2) throw new Error("Expected one GUI v2 tick method.");

const probe = `
    if (this.ready && this.activity && this.shown()) {
      const now = Date.now();
      if (now - (this.nativeFixtureProbeAt ?? 0) >= 200) {
        this.nativeFixtureProbeAt = now;
        const { rows, scroll } = this.activity;
        const tools = rows.filter(row => row.kind === "tool" && ["bash", "codemode"].includes(row.name));
        const state = {
          ${shared ? `pane: props()?.pane, activityWidth: this.splitLayout().activityWidth, typography: this.type?.revision ?? null,` : `at: now,`}
          offset: scroll.offset().y,
          hovered: Boolean(this.turnHover.owners.size),
          hoverSlots: [...this.turnHover.owners].map(([slot, owner]) => ({slot, bounded: Boolean(owner.bounds)})),
          flash: Boolean(this.goToFlash),
          tools: tools.map(row => ({
            name: row.name,
            ${shared ? "id: row.id," : ""}
            open: this.expanded.has(row.id),
            loaded: Boolean(this.tools.get(row.id)?.data),
          })),
        };
        ${shared ? `const value = JSON.stringify(state);
        if (value !== this.nativeFixtureProbeValue) {
          this.nativeFixtureProbeValue = value;
          setShared("stereo-native.fixture", value);
        }` : `console.log("stereo-native " + JSON.stringify(state));`}
      }
    }
`;
writeFileSync(file, source.replace(anchor, anchor + probe));
