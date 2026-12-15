import { realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/** Resolve Stereo's Pi SDK peers from the exact Pi CLI, not an installed snapshot. */
export function registerPiPeerHooks(entry: string) {
  const cli = pathToFileURL(realpathSync(entry)).href;
  const sourceRoots = ["./", "../scripts/"].map(path => new URL(path, import.meta.url).href);
  return registerHooks({
    resolve(specifier, context, nextResolve) {
      const isPeer = specifier === "@earendil-works/pi-tui" || specifier === "@earendil-works/pi-coding-agent";
      if (isPeer && sourceRoots.some(root => context.parentURL?.startsWith(root))) {
        return nextResolve(specifier, { ...context, parentURL: cli });
      }
      return nextResolve(specifier, context);
    },
  });
}
