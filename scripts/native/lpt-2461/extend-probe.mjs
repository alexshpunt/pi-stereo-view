// Extend the staged-only LPT-2297 probe with ordinary composer focus and draft length.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [mod] = process.argv.slice(2);
if (!mod) throw new Error("Usage: node extend-probe.mjs STAGED_MOD_DIR");
const file = join(mod, "rpc-preview-view.js");
let source = readFileSync(file, "utf8");
const anchor = "dockHeight: safe(() => this.dockHeight?.()),";
if (source.split(anchor).length !== 2) throw new Error(`Expected exactly one: ${anchor}`);
source = source.replace(anchor, `${anchor}
          composerFocus: safe(() => this.composer?.fieldFocused),
          composerLength: safe(() => this.composer?.input?.value()?.length),`);
writeFileSync(file, source);
