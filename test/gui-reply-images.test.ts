import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { GuiImages } from "../src/gui-images.ts";
import { replyImageBlocks } from "../src/gui-reply-images.ts";
import { replyParts } from "../herdr/mods/stereo-view/rich-replies.js";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4nGMUMgn7z8DAwAAACQ0BnfdmzRUAAAAASUVORK5CYII=";

async function workspace(run: (cwd: string, dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "stereo-reply-images-"));
  try {
    const cwd = join(dir, "workspace");
    await mkdir(cwd);
    await run(cwd, dir);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

test("draws embedded and workspace PNGs in place without rewriting copied Markdown", async () => {
  await workspace(async cwd => {
    const images = new GuiImages();
    await writeFile(join(cwd, "my image.png"), Buffer.from(PNG, "base64"));
    const markdown = ["# Before", `![Inline](data:image/png;base64,${PNG})`, "![Workspace](./my%20image.png)", "## After"].join("\r\n\r\n");
    const imageBlocks = await replyImageBlocks(markdown, cwd, images);
    expect(imageBlocks).toHaveLength(2);
    const bitmap = imageBlocks?.[0]?.bitmap;
    expect(bitmap).toMatchObject({ mime: "image/png", w: 2, h: 1 });
    expect(images.chunk(bitmap!.id, 0, PNG.length)?.data).toBe(PNG);
    expect(imageBlocks?.[1]?.bitmap?.id).toBe(bitmap?.id);
    const reply = { markdown, imageBlocks };
    expect(replyParts(reply)).toEqual(["# Before\n\n", { alt: "Inline", bitmap }, { alt: "Workspace", bitmap }, "\n\n## After"]);
    expect(reply.markdown).toBe(markdown);
  });
});

test("links to remote images on click and does not resolve references outside the workspace", async () => {
  await workspace(async (cwd, dir) => {
    const images = new GuiImages();
    const file = join(dir, "outside.png");
    await writeFile(file, Buffer.from(PNG, "base64"));
    await symlink(file, join(cwd, "outside.png"));
    const markdown = ["![Web](https://example.test/chart.png?x=1&y=2)", "![Parent](../outside.png)", "![Symlink](./outside.png)",
      `![Absolute](<${file}>)`, "![Wrong format](data:image/svg+xml;base64,PHN2Zz4=)"].join("\n\n");
    const imageBlocks = await replyImageBlocks(markdown, cwd, images);
    expect(imageBlocks?.map(x => x.bitmap)).toEqual([undefined, undefined, undefined, undefined, undefined]);
    const parts = replyParts({ markdown, imageBlocks });
    expect(parts[0]).toBe("[Open image: Web](<https://example.test/chart.png?x=1&amp;y=2>)");
    expect(parts.slice(1).map(block => typeof block === "object" && "bitmap" in block && block.bitmap)).toEqual([null, null, null, null]);
  });
});

test("does not replace image syntax in a code block or anywhere nested in other Markdown", async () => {
  const markdown = ["```md", "![Sample](sample.png)", "```", "", "- ![List image](list.png)", "", "Inline ![A](inline.png) image."].join("\n");
  expect(await replyImageBlocks(markdown, undefined, new GuiImages())).toBeUndefined();
  expect(replyParts({ markdown })).toEqual([markdown]);
});
