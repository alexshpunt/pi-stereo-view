import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import type { Entries } from "./rpc-preview-history.ts";

export type SessionBoundary = { dev: number; ino: number; size: number };

export function sessionBoundary(file: string): SessionBoundary {
  const { dev, ino, size } = statSync(file);
  return { dev, ino, size };
}

/** Pi 1.8 appends plain custom entries without adding them to the model context. */
export function preservesStartupLeaf(file: string, boundary: SessionBoundary, originalLeaf: string | null, { entries, leafId }: Entries): boolean {
  const originalIndex = entries.findIndex(entry => entry.id === originalLeaf);
  if (originalLeaf === null ? entries.length !== 0 : originalIndex < 0) return false;
  const suffix = entries.slice(originalIndex + 1);
  const known = new Set(entries.slice(0, originalIndex + 1).map(entry => entry.id));
  if (known.size !== originalIndex + 1) return false;

  let parent = originalLeaf;
  for (const entry of suffix) {
    if (entry.type !== "custom" || !entry.id || known.has(entry.id) || entry.parentId !== parent) return false;
    known.add(entry.id);
    parent = entry.id;
  }
  if (leafId !== parent) return false;

  // Match Pi 1.8's JSONL serialization against only the bytes written since staging.
  // A pre-existing branch or an in-memory-only checkpoint cannot pass this check.
  const append = Buffer.from(suffix.map(entry => JSON.stringify(entry) + "\n").join(""));
  const fd = openSync(file, "r");
  try {
    const { dev, ino, size } = fstatSync(fd);
    if (dev !== boundary.dev || ino !== boundary.ino || size !== boundary.size + append.length) return false;
    const saved = Buffer.allocUnsafe(Math.min(append.length, 64 * 1024));
    for (let offset = 0; offset < append.length;) {
      const length = Math.min(saved.length, append.length - offset);
      const n = readSync(fd, saved, 0, length, boundary.size + offset);
      if (n === 0 || !saved.subarray(0, n).equals(append.subarray(offset, offset + n))) return false;
      offset += n;
    }
    return fstatSync(fd).size === size;
  } finally {
    closeSync(fd);
  }
}
