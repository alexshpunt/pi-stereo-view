import { accessSync, constants, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Version 1 accepts the stageRpcPane v2 recovery plan, launch envelope, supervisor
// input and fence semantics emitted here. A later revision must change this version
// before making any incompatible change to those inputs.
const CONTRACT = 1;
const RELOAD = "Reload Pi to update GUI v2: run /reload in the terminal.";

/** Resolve the active profile's managed snapshot at switch time, even from a checkout. */
export function installedRuntime(loadedUrl: string, agentDir: string): { runtime: string; supervisor: URL; watchdog: URL } {
  let selected: string;
  try {
    selected = dirname(realpathSync(fileURLToPath(loadedUrl)));
    const root = join(agentDir, "pierdr-packages", "pi-stereo-view");
    // Standalone Stereo profiles have no managed package and keep their own runtime.
    // lstat also detects a broken symlink, which must not fall back silently.
    if (lstatSync(root, { throwIfNoEntry: false })) {
      const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
      const pin = manifest.pierdrManaged;
      if (pin?.owner !== "pierdr/curated-package-v1" || !/^[a-f0-9]{40}$/.test(pin.revision)) throw new Error();
      selected = join(root, "revisions", pin.revision, "src");
      const contract = JSON.parse(readFileSync(join(selected, "rpc-switch-contract.json"), "utf8"));
      if (contract.version !== CONTRACT) throw new Error();
      for (const name of ["rpc-pane-runtime.ts", "rpc-pane-supervisor.mjs", "rpc-pane-writer-watchdog.mjs"]) {
        accessSync(join(selected, name), constants.R_OK);
      }
    }
  } catch { throw new Error(RELOAD); }
  return { runtime: pathToFileURL(join(selected, "rpc-pane-runtime.ts")).href,
    supervisor: pathToFileURL(join(selected, "rpc-pane-supervisor.mjs")),
    watchdog: pathToFileURL(join(selected, "rpc-pane-writer-watchdog.mjs")) };
}
