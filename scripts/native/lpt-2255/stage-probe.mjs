// Patches the STAGED copy of the Stereo mod (never the repository) for the LPT-2255 native run:
//   1. the LPT-2253 probe (the view prints `stereo-native-dock {...}` to app.log), extended with the dock's placement;
//   2. the form fixture (test/fixtures/dock-form-occupant.js, an exclusive occupant standing in for the ask_user form of
//      LPT-2229), registered on the view's dock host. The form is asked for while the harness runs a foreground terminal
//      named `ask-fixture`, so the real bridge opens and closes it; nothing in the product knows about it.
import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../../..");
const [mod] = process.argv.slice(2);
if (!mod) throw new Error("Usage: node stage-probe.mjs STAGED_MOD_DIR");

execFileSync(process.execPath, [join(here, "../lpt-2253/stage-probe.mjs"), mod], { stdio: "inherit" });
copyFileSync(join(repo, "test/fixtures/dock-form-occupant.js"), join(mod, "native-form-fixture.js"));

const file = join(mod, "rpc-preview-view.js");
let source = readFileSync(file, "utf8");
const replaceOnce = (from, to) => {
  if (source.split(from).length !== 2) throw new Error(`Expected exactly one: ${from}`);
  source = source.replace(from, to);
};
replaceOnce('import { DockHost } from "./rpc-dock-host.js";',
  'import { DockHost } from "./rpc-dock-host.js";\nimport { FormFixtureOccupant } from "./native-form-fixture.js";\n' +
  'import { rpcRowSurface as fixtureSurface } from "./rpc-turn-colors.js";');
replaceOnce("this.dockHost.register(new TerminalDock({ store: this.terminals }));",
  "this.dockHost.register(new TerminalDock({ store: this.terminals }));\n" +
  "    this.dockHost.register(new FormFixtureOccupant({ plate: fixtureSurface, isOpen: () => this.terminals.all()\n" +
  '      .some(item => (item.name ?? "").startsWith("ask-fixture") && (item.status === "running" || item.status === "stopping")) }));');
replaceOnce("dockHeight: safe(() => this.dockHeight?.()),",
  "dockHeight: safe(() => this.dockHeight?.()),\n          placement: safe(() => this.dockPlacement?.()),\n          dockMeasuredChat: safe(() => this.dockMeasuredChat),\n" +
  "          paneHeight: safe(() => this.height),");
writeFileSync(file, source);
