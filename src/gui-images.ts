import { createHash } from "node:crypto";
import { visibleWidth } from "@earendil-works/pi-tui";

export interface GuiImagePlacement {
  id: string; row: number; column: number; rows: number; columns: number; mime: string;
}
const MAX_IMAGE = 16 * 1024 * 1024;
const MAX_STORE = 64 * 1024 * 1024;
const kitty = /\x1b_G([^;]*);([A-Za-z0-9+/=]*)\x1b\\/g;
const iterm = /(?:\x1b\[(\d+)A)?\x1b\]1337;File=([^:]*):([A-Za-z0-9+/=]+)(?:\x07|\x1b\\)/g;

/** Extract terminal image placements, keeping binary data out of viewport responses. */
export class GuiImages {
  private readonly data = new Map<string, string>();
  private readonly known = new Map<string, { id: string; mime: string }>();
  private size = 0;

  page(lines: readonly string[], top: number, height: number, onlyId?: string): { lines: string[]; images: GuiImagePlacement[] } {
    const result: GuiImagePlacement[] = [];
    const end = top + height;
    const sanitized = lines.slice(top, end).map(line => line.replace(kitty, "").replace(iterm, ""));
    // Image rows may start above or end below the viewport, so inspect the full native frame.
    for (let row = 0; row < lines.length; row++) {
      const line = lines[row]!;
      if (!line.includes("\x1b_G") && !line.includes("\x1b]1337;File=")) continue;
      kitty.lastIndex = 0;
      const sequences = [...line.matchAll(kitty)];
      for (let i = 0; i < sequences.length; i++) {
        const first = sequences[i]!;
        const controls = first[1]!;
        if (!/(?:^|,)a=T(?:,|$)/.test(controls)) continue;
        const columns = numberControl(controls, "c") ?? 1;
        const rows = numberControl(controls, "r") ?? 1;
        let payload = first[2]!;
        let more = numberControl(controls, "m") === 1;
        while (more && i + 1 < sequences.length) {
          const next = sequences[++i]!;
          payload += next[2]!;
          more = numberControl(next[1]!, "m") === 1;
        }
        if (more || row >= end || row + rows <= top) continue;
        const placement = this.add(payload, row, visibleWidth(line.slice(0, first.index)), rows, columns, onlyId);
        if (placement) result.push(placement);
      }
      iterm.lastIndex = 0;
      for (const match of line.matchAll(iterm)) {
        const rows = Number(match[1] ?? 0) + 1;
        const start = row - rows + 1;
        const columns = Number(/(?:^|;)width=(\d+)/.exec(match[2]!)?.[1] ?? 1);
        if (start >= end || row < top) continue;
        const placement = this.add(match[3]!, start, visibleWidth(line.slice(0, match.index)), rows, columns, onlyId);
        if (placement) result.push(placement);
      }
    }
    return { lines: sanitized, images: result };
  }

  /** An image of a tool result or message (base64 payload): stored for `chunk`, with its pixel size for the GUI's layout. */
  register(payload: string): { id: string; mime: string; w: number; h: number } | undefined {
    const placement = this.add(payload, 0, 0, 1, 1);
    if (!placement) return undefined;
    const size = imageSize(Buffer.from(payload.slice(0, 131072), "base64"), placement.mime);
    return { id: placement.id, mime: placement.mime, w: size?.w ?? 4, h: size?.h ?? 3 };
  }

  /** Generated, validated SVG is separate from all assistant/workspace and terminal images. */
  registerDiagram(svg: string, w: number, h: number): { id: string; mime: "image/svg+xml"; w: number; h: number } {
    const bytes = Buffer.from(svg);
    const id = createHash("sha256").update(bytes).digest("hex");
    this.store(id, bytes.toString("base64"));
    return { id, mime: "image/svg+xml", w, h };
  }

  has(id: string): boolean { return this.data.has(id); }

  chunk(id: string, offset: number, length: number): { data: string; total: number } | undefined {
    const data = this.data.get(id);
    if (!data || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > 524288) return undefined;
    return { data: data.slice(offset, offset + length), total: data.length };
  }

  private add(payload: string, row: number, column: number, rows: number, columns: number, onlyId?: string): GuiImagePlacement | undefined {
    if (payload.length > MAX_IMAGE * 4 / 3 + 4 || rows < 1 || rows > 4096 || columns < 1 || columns > 4096) return;
    const cached = this.known.get(payload);
    if (cached && this.data.has(cached.id)) return !onlyId || cached.id === onlyId ? { ...cached, row, column, rows, columns } : undefined;
    const bytes = Buffer.from(payload, "base64");
    const mime = bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ? "image/png"
      : bytes[0] === 0xff && bytes[1] === 0xd8 ? "image/jpeg"
      : bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP" ? "image/webp"
      : bytes.subarray(0, 3).toString("ascii") === "GIF" ? "image/gif" : undefined;
    if (!mime) return;
    const id = createHash("sha256").update(bytes).digest("hex");
    if (onlyId && id !== onlyId) return;
    if (!this.data.has(id)) { this.known.set(payload, { id, mime }); this.store(id, payload); }
    return { id, row, column, rows, columns, mime };
  }

  private store(id: string, payload: string): void {
    if (this.data.has(id)) return;
    this.data.set(id, payload);
    this.size += payload.length;
    while (this.size > MAX_STORE && this.data.size > 1) {
      const oldest = this.data.keys().next().value!;
      const removed = this.data.get(oldest)!;
      this.size -= removed.length;
      this.known.delete(removed);
      this.data.delete(oldest);
    }
  }
}

/** Pixel size from an image header (PNG, GIF, JPEG, WebP); undefined when it cannot be read. */
export function imageSize(bytes: Buffer, mime: string): { w: number; h: number } | undefined {
  try {
    if (mime === "image/png" && bytes.length >= 24) return { w: bytes.readUInt32BE(16), h: bytes.readUInt32BE(20) };
    if (mime === "image/gif" && bytes.length >= 10) return { w: bytes.readUInt16LE(6), h: bytes.readUInt16LE(8) };
    if (mime === "image/jpeg") {
      for (let at = 2; at + 9 < bytes.length;) {
        if (bytes[at] !== 0xff) { at++; continue; }
        const marker = bytes[at + 1]!;
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { h: bytes.readUInt16BE(at + 5), w: bytes.readUInt16BE(at + 7) };
        at += 2 + bytes.readUInt16BE(at + 2);
      }
    }
    if (mime === "image/webp" && bytes.length >= 30) {
      const kind = bytes.subarray(12, 16).toString("ascii");
      if (kind === "VP8X") return { w: 1 + bytes.readUIntLE(24, 3), h: 1 + bytes.readUIntLE(27, 3) };
      if (kind === "VP8 ") return { w: bytes.readUInt16LE(26) & 0x3fff, h: bytes.readUInt16LE(28) & 0x3fff };
      if (kind === "VP8L") { const bits = bytes.readUInt32LE(21); return { w: (bits & 0x3fff) + 1, h: ((bits >> 14) & 0x3fff) + 1 }; }
    }
  } catch { /* a truncated header: the GUI falls back to a default shape */ }
  return undefined;
}

function numberControl(controls: string, key: string): number | undefined {
  const value = new RegExp(`(?:^|,)${key}=(\\d+)(?:,|$)`).exec(controls)?.[1];
  return value === undefined ? undefined : Number(value);
}
