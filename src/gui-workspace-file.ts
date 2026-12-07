import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

function isInside(root: string, file: string): boolean {
  const path = relative(root, file);
  return !!path && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

/** Interpret a reply's relative file reference, never a URL, drive path, or parent escape. */
export function workspaceFilePath(href: string): string | undefined {
  try {
    const path = decodeURIComponent(href);
    if (path && !isAbsolute(path) && !/[\0\\:#?]/.test(path) && !path.split("/").includes("..")) return path;
  } catch { /* malformed percent escapes */ }
  return undefined;
}

/** Bounded, regular-file reads on the Pi machine. Check the opened file, not just its name. */
export async function readWorkspaceFile(cwd: string, href: string, maxBytes: number,
  acceptsPath: (path: string) => boolean = () => true): Promise<Buffer | undefined> {
  const path = workspaceFilePath(href);
  if (!path || !acceptsPath(path)) return undefined;
  try {
    const root = await realpath(cwd);
    const file = await realpath(resolve(root, path));
    if (!isInside(root, file) || !acceptsPath(file)) return undefined;
    const expected = await stat(file);
    if (!expected.isFile() || !expected.size || expected.size > maxBytes) return undefined;
    // Never block on a special file if the last path component was replaced after stat.
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino || opened.size !== expected.size) return undefined;
      const actual = await realpath(process.platform === "linux" ? `/proc/self/fd/${handle.fd}` : file);
      if (!isInside(root, actual) || !acceptsPath(actual) || (process.platform !== "linux" && actual !== file)) return undefined;
      // A file that grows during the read cannot make this request exceed its budget.
      const buffer = Buffer.alloc(opened.size);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return bytesRead === buffer.length ? buffer : undefined;
    } finally { await handle.close(); }
  } catch { return undefined; }
}
