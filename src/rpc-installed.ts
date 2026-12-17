import { createHash } from "node:crypto";
import { accessSync, constants, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Version 1 accepts the stageRpcPane v2 recovery plan, launch envelope, supervisor
// input and fence semantics emitted here. A later revision must change this version
// before making any incompatible change to those inputs.
const CONTRACT = 1;
const RELOAD = "Reload Pi to update GUI v2: run /reload in the terminal.";

/** Hash runtime inputs, not the independently hot-reloaded Herdr mod or snapshot metadata. */
export function runtimeFingerprint(runtimeUrl: string): string {
  const root = dirname(dirname(fileURLToPath(runtimeUrl)));
  const hash = createHash("sha256");
  const visit = (relative: string): void => {
    const path = join(root, relative);
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      for (const name of readdirSync(path).sort()) visit(`${relative}/${name}`);
    } else if (stat.isFile()) {
      const bytes = readFileSync(path);
      hash.update(`${relative}\0${bytes.length}\0`);
      hash.update(bytes);
    } else {
      throw new Error(`Unsupported runtime input: ${relative}`);
    }
  };
  visit("src");
  visit("scripts/serve-herdr-rpc-preview.ts");
  visit("package.json");
  // Published packages may not contain the lockfile; record absence distinctly.
  if (lstatSync(join(root, "package-lock.json"), { throwIfNoEntry: false })) visit("package-lock.json");
  else hash.update("package-lock.json\0absent\0");
  return hash.digest("hex");
}
/** Resolve the active profile's managed snapshot at switch time, even from a checkout. */
export function installedRuntime(loadedUrl: string, agentDir: string): { runtime: string; supervisor: URL; watchdog: URL } {
  let selected: string;
  try {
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
    } else {
      selected = dirname(realpathSync(fileURLToPath(loadedUrl)));
    }
  } catch { throw new Error(RELOAD); }
  return { runtime: pathToFileURL(join(selected, "rpc-pane-runtime.ts")).href,
    supervisor: pathToFileURL(join(selected, "rpc-pane-supervisor.mjs")),
    watchdog: pathToFileURL(join(selected, "rpc-pane-writer-watchdog.mjs")) };
}
