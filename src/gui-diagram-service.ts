import { execFile } from "node:child_process";
import { dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import type { GuiImages } from "./gui-images.ts";
import { DIAGRAM_MAX_SIDE, DIAGRAM_SOURCE_LIMIT, type ReplyDiagramBlock } from "./gui-reply-diagrams.ts";

const MAX_WORKERS = 2;
const MAX_MEMO = 72;
const MAX_RENDERED_SIDE = 8192;
const DEFAULT_HEIGHT = 280;
const TIMEOUT_MS = 5000;
const svgRenderer = fileURLToPath(new URL("./reply-diagram-renderer.mjs", import.meta.url));
const packageRoot = dirname(dirname(svgRenderer));
// Packages installed into Pi's npm tree share a hoisted dependency directory.
const installation = dirname(packageRoot);
const dependencyRoot = basename(installation) === "node_modules" ? installation : packageRoot;

export interface DiagramColors { background: string; foreground: string; muted: string; border: string; accent: string; category: string[] }
interface DiagramRole { family: string; sizeDip: number; weight: number }
export interface DiagramFonts { label: DiagramRole; title: DiagramRole; legacy: boolean }
export interface DiagramTheme extends DiagramColors { fonts: DiagramFonts }
interface DiagramViewport { width: number; theme: DiagramTheme }
export type DiagramAsset = ReturnType<GuiImages["registerDiagram"]>;
export type DiagramResult = { asset: DiagramAsset } | { error: string } | { busy: true };
type Settled = Exclude<DiagramResult, { busy: true }>;

export function diagramViewport(width: unknown, colors: unknown): DiagramViewport | undefined {
  if (typeof width !== "number" || !Number.isSafeInteger(width) || width < 1 || width > DIAGRAM_MAX_SIDE ||
      !colors || typeof colors !== "object") return;
  const input = colors as Partial<DiagramTheme>;
  const role = (value: unknown): DiagramRole | undefined => {
    if (!value || typeof value !== "object") return;
    const { family, sizeDip, weight } = value as Partial<DiagramRole>;
    if (typeof family !== "string" || !family.trim() || family.length > 256 || /[\u0000-\u001f<>"&]/u.test(family) ||
        typeof sizeDip !== "number" || !Number.isFinite(sizeDip) || sizeDip < 1 || sizeDip > 200 ||
        typeof weight !== "number" || !Number.isInteger(weight) || weight < 1 || weight > 1000) return;
    return { family, sizeDip, weight };
  };
  const label = role(input.fonts?.label), title = role(input.fonts?.title);
  const legacy = input.fonts?.legacy;
  if (!label || !title || typeof legacy !== "boolean") return;
  const category = input.category;
  const isHex = (value: unknown): value is string => typeof value === "string" && /^#[\da-f]{6}$/i.test(value);
  if (!Array.isArray(category) || !category.length || category.length > 7 || !category.every(isHex)) return;
  const theme = { category: category.map(color => color.toLowerCase()), fonts: { label, title, legacy } } as DiagramTheme;
  for (const role of ["background", "foreground", "muted", "border", "accent"] as const) {
    const color = input[role];
    if (!isHex(color)) return;
    theme[role] = color.toLowerCase();
  }
  return { width, theme };
}

/** One small renderer pool for all panes of a Pi session. Never queue arbitrary work. */
export class GuiDiagramService {
  private readonly cache = new Map<string, Settled>();
  private readonly pending = new Map<string, Promise<Settled>>();
  private readonly images: GuiImages;
  private readonly lifecycle = new AbortController();
  constructor(images: GuiImages) { this.images = images; }

  close(): void {
    this.lifecycle.abort();
    this.cache.clear();
  }

  render(block: ReplyDiagramBlock, text: string, viewport: DiagramViewport): Promise<DiagramResult> {
    if (this.lifecycle.signal.aborted) return Promise.resolve({ error: "This diagram is no longer available" });
    if (!block.closed || !text.trim() || text.length > DIAGRAM_SOURCE_LIMIT) return Promise.resolve({ error: "The diagram source is empty or too large" });
    const width = Math.min(viewport.width, block.width ?? DIAGRAM_MAX_SIDE);
    const height = block.height ?? DEFAULT_HEIGHT;
    const request = { ...viewport.theme, kind: block.kind, text, width, height };
    const key = JSON.stringify([block.hash, width, height, viewport.theme]);
    const memo = this.cache.get(key);
    if (memo && (!("asset" in memo) || this.images.has(memo.asset.id))) {
      this.cache.delete(key);
      this.cache.set(key, memo);
      return Promise.resolve(memo);
    }
    const current = this.pending.get(key);
    if (current) return current;
    if (this.pending.size >= MAX_WORKERS) return Promise.resolve({ busy: true });
    const started = this.run(request).then(result => {
      if (this.lifecycle.signal.aborted) return result;
      this.cache.delete(key);
      this.cache.set(key, result);
      if (this.cache.size > MAX_MEMO) this.cache.delete(this.cache.keys().next().value!);
      return result;
    }).finally(() => this.pending.delete(key));
    this.pending.set(key, started);
    return started;
  }

  private run(request: DiagramViewport["theme"] & { kind: string; text: string; width: number; height: number }): Promise<Settled> {
    const error = { error: "Could not render this diagram" };
    return new Promise(resolve => {
      const processEnv = process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {};
      const child = execFile(process.execPath, ["--max-old-space-size=128", "--permission", `--allow-fs-read=${dependencyRoot}`, svgRenderer], {
        cwd: packageRoot, env: processEnv, timeout: TIMEOUT_MS, signal: this.lifecycle.signal,
        killSignal: "SIGKILL", maxBuffer: 1_200_000, windowsHide: true,
      }, (failure, stdout) => {
        if (failure) { resolve(error); return; }
        try {
          const parsed = JSON.parse(stdout);
          if (typeof parsed.error === "string" && parsed.error.length <= 120) { resolve({ error: parsed.error }); return; }
          if (typeof parsed.svg === "string" && parsed.svg.startsWith("<svg ") && Buffer.byteLength(parsed.svg) <= 512 * 1024 &&
              [parsed.width, parsed.height].every(side => typeof side === "number" && Number.isFinite(side) && side >= 1 && side <= MAX_RENDERED_SIDE)) {
            resolve({ asset: this.images.registerDiagram(parsed.svg, parsed.width, parsed.height) });
          } else resolve(error);
        } catch { resolve(error); }
      });
      child.stdin?.on("error", () => { /* An exited renderer is handled above. */ });
      child.stdin?.end(JSON.stringify(request));
    });
  }
}
