import { Marked } from "marked";
import { type GuiImages, imageSize } from "./gui-images.ts";
import { readWorkspaceFile } from "./gui-workspace-file.ts";

const MAX_IMAGES = 8;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_SIDE = 4096;
const MAX_TARGET_CHARS = 2048;
const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const DATA_IMAGE = /^data:image\/(?:png|jpe?g);base64,([A-Za-z0-9+/]+={0,2})$/i;
const markdownLexer = new Marked();

type Bitmap = NonNullable<ReturnType<GuiImages["register"]>>;
export interface ReplyImageBlock {
  /** UTF-16 offsets into LF-normalized Markdown. */
  from: number;
  to: number;
  alt: string;
  url?: string;
  bitmap?: Bitmap;
}

/** Only standalone images can replace a block without restructuring the native Markdown. */
export async function replyImageBlocks(markdown: string, cwd: string | undefined, images: GuiImages): Promise<ReplyImageBlock[] | undefined> {
  if (!markdown.includes("![")) return undefined;
  const source = markdown.replace(/\r\n?/g, "\n");
  const tokens = markdownLexer.lexer(source);
  const blocks: ReplyImageBlock[] = [];
  let at = 0;
  for (const token of tokens) {
    // Do not infer offsets when the lexer normalized its input differently.
    if (!source.startsWith(token.raw, at)) return undefined;
    const from = at;
    at += token.raw.length;
    if (token.type !== "paragraph" || !token.tokens) continue;
    const parts = token.tokens.filter(part => part.raw.trim());
    const image = parts.length === 1 && parts[0]?.type === "image" ? parts[0] : undefined;
    if (!image) continue;
    const block: ReplyImageBlock = { from, to: at, alt: image.text.replace(/\s+/g, " ").trim().slice(0, 160) };
    const { href } = image;
    const data = DATA_IMAGE.exec(href)?.[1];
    if (data) {
      block.bitmap = register(Buffer.from(data, "base64"), images);
    } else if (href.length <= MAX_TARGET_CHARS && /^https?:\/\//i.test(href)) {
      block.url = publicLink(href);
    } else if (cwd && href.length <= MAX_TARGET_CHARS) {
      const bytes = await readWorkspaceFile(cwd, href, MAX_BYTES);
      if (bytes) block.bitmap = register(bytes, images);
    }
    blocks.push(block);
    if (blocks.length === MAX_IMAGES) break;
  }
  return blocks.length ? blocks : undefined;
}

function publicLink(value: string): string | undefined {
  if (/[\s<>\\]/.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (!url.username && !url.password) return url.href;
  } catch { /* malformed destinations stay inert */ }
  return undefined;
}

function register(bytes: Buffer, images: GuiImages): Bitmap | undefined {
  const mime = bytes.subarray(0, 8).equals(PNG_SIGNATURE) ? "image/png"
    : bytes[0] === 0xff && bytes[1] === 0xd8 ? "image/jpeg" : undefined;
  if (!mime) return undefined;
  const shape = imageSize(bytes, mime);
  if (!shape || shape.w < 1 || shape.h < 1 || shape.w > MAX_SIDE || shape.h > MAX_SIDE) return undefined;
  return images.register(bytes.toString("base64"));
}
