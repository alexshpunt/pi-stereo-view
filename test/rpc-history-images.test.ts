import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { RpcHistoryImages } from "../src/rpc-history-images.ts";
import { sessionBoundary } from "../src/rpc-pane-checkpoint.ts";

it("returns content-addressed image chunks from an indexed range instead of retaining the payload", async () => {
  const folder = await mkdtemp(join(tmpdir(), "stereo-history-image-"));
  const file = join(folder, "session.jsonl");
  try {
    const raw = Buffer.alloc(550_000, 1);
    raw.set(Buffer.from("89504e470d0a1a0a", "hex"));
    raw.writeUInt32BE(64, 16);
    raw.writeUInt32BE(64, 20);
    const encoded = raw.toString("base64");
    const leading = '{"data":"';
    await writeFile(file, leading + encoded + '"}\n');
    const images = new RpcHistoryImages();
    const image = await images.register(file, sessionBoundary(file), { start: leading.length, end: leading.length + encoded.length });
    expect(image).toEqual({ mime: "image/png", w: 64, h: 64, id: createHash("sha256").update(raw).digest("hex") });
    if (!image) throw new Error("Missing registered image");
    const first = await images.chunk(image.id, 0);
    expect(first?.data.length).toBe(512 * 1024);
    expect(first?.total).toBe(encoded.length);
    const second = await images.chunk(image.id, first?.data.length);
    expect((first?.data ?? "") + (second?.data ?? "")).toBe(encoded);
    images.clear();
    expect(await images.chunk(image.id, 0)).toBeUndefined();
  } finally { await rm(folder, { recursive: true, force: true }); }
});
