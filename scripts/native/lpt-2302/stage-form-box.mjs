// Diagnostic only. Slice W wires this tracker in the product; the answer + Q scratch integration predates W.
// Keep this optional so a native acceptance run never silently claims the combined W geometry was tested.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [mod] = process.argv.slice(2);
if (!mod) throw new Error("Usage: node stage-form-box.mjs STAGED_MOD_DIR");

const file = join(mod, "rpc-ask-form.js");
const source = readFileSync(file, "utf8");
const anchor = '.on_size_change(measured => { this.formHeight = measured.height; })';
if (source.split(anchor).length !== 2) throw new Error("The scratch form's size observer changed.");
writeFileSync(file, source.replace(anchor, `${anchor}
      .when(Boolean(base.formBox), el => base.formBox.track(el))`));
console.log("DIAGNOSTIC BUILD ONLY: scratch form wired to the existing FormBox tracker; combined W + Q not tested.");
