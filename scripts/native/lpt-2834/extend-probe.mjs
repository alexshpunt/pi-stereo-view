// Extend only the harness's staged probe, never the source mod. All session content is synthetic.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [mod] = process.argv.slice(2);
if (!mod) throw new Error("Usage: node extend-probe.mjs STAGED_MOD_DIR");
const file = join(mod, "rpc-preview-view.js");
const source = readFileSync(file, "utf8");
const anchor = "dockHeight: safe(() => this.dockHeight?.()),";
if (source.split(anchor).length !== 2) throw new Error("Expected exactly one staged probe anchor.");
const extra = `
          chatLayout: safe(() => ({
            columnWidth: this.chatColumnWidth(this.chat), bodyWidth: this.bodyWidth(this.chat),
            chatWidth: this.chat.width, viewportHeight: this.viewportHeight(this.chat),
            areaHeight: this.height, footerHeight: this.splitFooterHeight, floating: this.floatingComposer,
            work: this.chat.rows.flatMap(row => (row.chatParts ?? []).filter(part => part.kind === "work")
              .map(part => ({ id: part.id, open: this.workOpen(part), hasTools: part.hasTools }))),
            rowPaintErrors: [...(this.rowPaintErrors ?? new Map()).entries()],
            blockHeights: [...this.chatBlockHeights.entries()],
            toolWidths: [...this.chatToolWidths.entries()],
            terminalWidths: [...this.chatTerminalWidths.entries()],
          })),`;
let patched = source.replace(anchor, anchor + extra);
// QuickJS stacks can omit the exception message; preserve both in the staged probe.
patched = patched.replaceAll('String(error?.stack ?? error?.message ?? error)',
  'String(error?.message ?? error) + "\\n" + String(error?.stack ?? "")');
const block = 'const measured = div().id(`rpc-chat-block-${key}`).relative().w_full().min_w(0)';
if (patched.split(block).length !== 2) throw new Error("Expected one Chat block measurement.");
patched = patched.replace(block, `${block}.role("group").accessibility_label(` + '`Native fixture block ${title}`' + `)`);
writeFileSync(file, patched);
