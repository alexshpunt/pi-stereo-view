import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [mod] = process.argv.slice(2);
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
        console.log("stereo-native " + JSON.stringify({
          at: now,
          offset: scroll.offset().y,
          hovered: Boolean(this.turnHover.owners.size),
          hoverSlots: [...this.turnHover.owners].map(([slot, owner]) => ({slot, bounded: Boolean(owner.bounds)})),
          flash: Boolean(this.goToFlash),
          tools: tools.map(row => ({
            name: row.name,
            open: this.expanded.has(row.id),
            loaded: Boolean(this.tools.get(row.id)?.data),
          })),
        }));
      }
    }
`;
writeFileSync(file, source.replace(anchor, anchor + probe));
