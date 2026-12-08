import { readdir, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

const MAX_PREFIX = 1024;
const MAX_MATCHES = 40;

/** Complete a relative @ path in the broker's Pi workspace, without running a Pi command. */
export async function completeAnswerFiles(cwd: string, value: unknown): Promise<string[]> {
  if (typeof value !== "string" || value.length > MAX_PREFIX || /[\u0000-\u0020\u007f\\:]/u.test(value) || isAbsolute(value)) return [];
  const parts = value.split("/");
  if (parts.some(part => part === "..")) return [];
  const stem = parts.pop()!;
  const folder = parts.length ? `${parts.join("/")}/` : "";
  try {
    const root = await realpath(cwd);
    const dir = await realpath(resolve(root, folder));
    const pathFromRoot = relative(root, dir);
    if (pathFromRoot === ".." || pathFromRoot.startsWith(`..${sep}`) || isAbsolute(pathFromRoot)) return [];

    const entries = await readdir(dir, { withFileTypes: true });
    const match = stem.toLowerCase();
    return entries
      .filter(entry => (entry.isFile() || entry.isDirectory()) && !/[\u0000-\u001f\u007f]/u.test(entry.name) &&
        (stem.startsWith(".") || !entry.name.startsWith(".")) && entry.name.toLowerCase().startsWith(match))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, MAX_MATCHES)
      .map(entry => `${folder}${entry.name}${entry.isDirectory() ? "/" : ""}`);
  } catch {
    // An incomplete or inaccessible directory has no matches; do not disclose the absolute path.
    return [];
  }
}
