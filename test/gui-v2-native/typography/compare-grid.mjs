// Compare the native cell region only. No thresholds, masks, or resampling.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [before, after, receipt] = process.argv.slice(2);
if (!before || !after || !receipt) {
  throw new Error("Usage: node compare-grid.mjs BEFORE_RUN AFTER_RUN NEW_RECEIPT");
}
const load = (root, name) => JSON.parse(readFileSync(join(root, name), "utf8"));
const pin = root => {
  const { kind, appRevision, appSha256, stereoCommit, pasteCommit, fontSpecimenSha256, scales } = load(root, "captured.json");
  if (kind !== "pierdr-typography-private-v1" || JSON.stringify(scales) !== "[100,150]" ||
      ![appRevision, stereoCommit, pasteCommit].every(value => /^[0-9a-f]{40}$/.test(value)) ||
      ![appSha256, fontSpecimenSha256].every(value => /^[0-9a-f]{64}$/.test(value))) {
    throw new Error("Expected a complete private native-run receipt with source and executable pins.");
  }
  return { appRevision, appSha256, stereoCommit, pasteCommit, fontSpecimenSha256 };
};
const left = pin(before), right = pin(after);
if (left.fontSpecimenSha256 !== right.fontSpecimenSha256) throw new Error("Font specimens differ.");
if (JSON.stringify(left) === JSON.stringify(right)) throw new Error("Before and after must represent different builds.");

function image(root, name, scale) {
  const { frame, extra } = load(root, `native/${name}.json`);
  if (frame.file !== name + ".png" || frame.size.length !== 2 ||
      extra.window.scale !== scale || !extra.gridCrop) {
    throw new Error(`Invalid native grid capture: ${name}`);
  }
  const bytes = readFileSync(join(root, "native", name + ".png"));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (frame.sha256 !== sha256) throw new Error(`Native original changed: ${name}`);
  const { x, y, width, height } = extra.gridCrop;
  // The pane-only rectangle excludes the editor-group tab strip while retaining
  // every specimen row; reject old or accidentally expanded capture metadata.
  const expected = [24, 80, 760, 398].map(value => value * scale);
  if (JSON.stringify([x, y, width, height]) !== JSON.stringify(expected)) {
    throw new Error(`Unexpected terminal pane rectangle: ${name}`);
  }
  if (![x, y, width, height].every(Number.isSafeInteger) ||
      x < 0 || y < 0 || width < 1 || height < 1 ||
      x + width > frame.size[0] || y + height > frame.size[1]) {
    throw new Error(`Grid rectangle is not contained in the client frame: ${name}`);
  }
  const crop = `${width}x${height}+${x}+${y}`;
  const pixels = execFileSync("convert", ["png:-", "-crop", crop, "+repage", "-depth", "8", "rgba:-"],
    { input: bytes, maxBuffer: width * height * 4 + 4096 });
  if (pixels.length !== width * height * 4) throw new Error(`Unexpected raster dimensions: ${name}`);
  // The colored PTY specimen must be visible. A uniformly empty crop is not proof.
  const colors = new Set();
  for (let i = 0; i < pixels.length && colors.size < 8; i += 4) colors.add(pixels.readUInt32BE(i));
  if (colors.size < 8) throw new Error(`Grid specimen is missing from crop: ${name}`);
  return { crop, pixels, sha256 };
}

function equal(a, b, name) {
  if (a.crop !== b.crop || !a.pixels.equals(b.pixels)) throw new Error(`Grid raster mismatch: ${name}`);
}

const frames = [];
for (const theme of ["paper", "ink"]) for (const scale of [100, 150]) {
  const name = `${theme}-wide-${scale}-grid`;
  const a = image(before, name, scale / 100), b = image(after, name, scale / 100);
  equal(a, image(before, name + "-repeat", scale / 100), `${name} (before stability repeat)`);
  equal(b, image(after, name + "-repeat", scale / 100), `${name} (after stability repeat)`);
  equal(a, b, name);
  frames.push({ name, crop: a.crop, beforeSha256: a.sha256, afterSha256: b.sha256, differingPixels: 0 });
}
writeFileSync(receipt, JSON.stringify({ kind: "pierdr-typography-grid-v1", before: left, after: right, frames }, null, 2) + "\n", { flag: "wx" });
console.log("Four stable terminal grid pairs matched exactly.");
