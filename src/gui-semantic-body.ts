import { Box, Container, Markdown, MouseRegion, Spacer, Text, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";

/** One native-rendered logical row; continuation is the ANSI prefix used for each locally wrapped continuation. */
export interface SemanticLine { ansi: string; continuation: string; background?: string; minWidth?: number }
export type SemanticBody =
  | { kind: "logical"; lines: SemanticLine[]; widthDependent: "no" | "unknown" }
  | { kind: "unsupported"; reason: string };

// Clones only: the live renderer's caches, measured width, and mouse geometry must not change.
// A finite limit bounds both the allocations from Pi's full-width padding and the work on streamed input.
const WIDE = 2048;
const MAX_SOURCE = 65536;
const MAX_ROWS = 1024;
const MAX_LOGICAL = 1024;
const WIDTH_DEPENDENT = new Set(["table", "hr", "code", "latex", "latexBlock", "image"]);
const WRAPPERS = new Set(["Container", "AssistantMessageComponent", "UserMessageComponent", "ToolExecutionComponent"]);

/** A conservative text cap also rejects lines that might already have soft-wrapped at WIDE. */
function sourceFits(source: string): boolean {
  return source.length <= MAX_SOURCE && source.split("\n").length <= MAX_ROWS / 2 &&
    source.split("\n").every(line => visibleWidth(line) <= MAX_LOGICAL);
}

/** Retain ANSI before the last actual cell and let Pi close active styles/links when clipping padding. */
function clipped(line: string, cells: number): string {
  return cells > 0 ? truncateToWidth(line, cells, "") : "";
}
function markdownLine(line: string, kind: string, padding: number): SemanticLine {
  const plain = stripTerminalSequences(line).replace(/ +$/, "");
  const cells = visibleWidth(plain);
  const ansi = clipped(line, cells);
  if (kind !== "list" && kind !== "blockquote") return { ansi, continuation: " ".repeat(padding), minWidth: padding * 2 + 1 };
  // Pi's Markdown uses leading padding, `│ ` for quotes, and `- `/`N. ` for list markers.
  // Keep the rendered quote prefix; replace the marker with equally wide spaces on continuations.
  const match = /^(\s*(?:│ )*)(?:(?:[-+*]|\d{1,9}[.)]) +(?:\[[ xX]\] +)?)?/.exec(plain);
  const common = match?.[1] ?? "";
  const whole = match?.[0] ?? "";
  const continuation = clipped(ansi, visibleWidth(common)) + " ".repeat(Math.max(0, visibleWidth(whole) - visibleWidth(common)));
  return { ansi, continuation, minWidth: Math.max(padding * 2 + 1, visibleWidth(whole) + padding + 1) };
}

/** A token tree is already available on a warmed native Markdown, including transformed content. */
function hasWidthDependentTokens(tokens: unknown): boolean {
  const seen = new Set<object>();
  const visit = (value: unknown): boolean => {
    if (!value || typeof value !== "object" || seen.has(value)) return false;
    seen.add(value);
    if (Array.isArray(value)) return value.some(visit);
    const record = value as Record<string, unknown>;
    if (typeof record.type === "string" && WIDTH_DEPENDENT.has(record.type)) return true;
    return Object.values(record).some(visit);
  };
  return visit(tokens);
}

/**
 * Render supported native leaf components on independent clones, at a bounded wide width.
 * Unknown/custom renderers, images and width-sensitive Markdown return unsupported instead of guessed content.
 * Markdown transform callbacks are never called here: their last native transformed source is reused, with width
 * dependence marked unknown when the transformed source differs. An unchanged block wraps locally.
 */
export function semanticBody(root: Component): SemanticBody {
  const seen = new Set<Component>();
  let widthDependent: "no" | "unknown" = "no";
  let sourceSize = 0;
  let emitted = 0;
  const output = (lines: SemanticLine[]): SemanticLine[] => {
    emitted += lines.length;
    if (emitted > MAX_ROWS) throw new Error("too many native rows");
    return lines;
  };
  const source = (value: unknown): string => {
    if (typeof value !== "string") throw new Error("native text unavailable");
    sourceSize += value.length;
    if (sourceSize > MAX_SOURCE || !sourceFits(value)) throw new Error("native text exceeds logical-width limit");
    return value;
  };
  const render = (node: Component): SemanticLine[] => {
    if (seen.has(node)) throw new Error("shared native component");
    seen.add(node);
    const name = node.constructor.name;
    if (node.constructor === Text) {
      const original = source(Reflect.get(node, "text"));
      const px = Reflect.get(node, "paddingX") as number, py = Reflect.get(node, "paddingY") as number;
      const bg = Reflect.get(node as object, "customBgFn") as ((value: string) => string) | undefined;
      if (!Number.isInteger(px) || !Number.isInteger(py) || px < 0 || py < 0 || px > 64 || py > 64 || (bg !== undefined && typeof bg !== "function")) throw new Error("unsupported Text options");
      if (!original.trim()) return [];
      const wrapped = wrapTextWithAnsi(original.replace(/\t/g, "   "), WIDE - 2 * px);
      if (wrapped.length !== original.split("\n").length) throw new Error("native Text soft-wrapped at extraction width");
      const clone = new Text(original, px, py, bg);
      const rows = clone.render(WIDE);
      if (rows.length !== wrapped.length + py * 2) throw new Error("unexpected native Text layout");
      const lines = rows.map((row, i) => {
        const inside = i >= py && i < py + wrapped.length;
        const contentWidth = inside ? px + visibleWidth(wrapped[i - py]) : 0;
        return { ansi: clipped(row, contentWidth), continuation: inside ? " ".repeat(px) : "", minWidth: px * 2 + 1,
          ...(bg ? { background: bg(" ") } : {}) };
      });
      return output(lines);
    }
    if (node.constructor === Markdown) {
      const original = source(Reflect.get(node, "text"));
      const px = Reflect.get(node, "paddingX"), py = Reflect.get(node, "paddingY");
      const theme = Reflect.get(node as object, "theme") as ConstructorParameters<typeof Markdown>[3];
      const defaultStyle = Reflect.get(node as object, "defaultTextStyle") as ConstructorParameters<typeof Markdown>[4];
      const options = Reflect.get(node, "options") as { transform?: unknown; [key: string]: unknown } | undefined;
      if (!Number.isInteger(px) || !Number.isInteger(py) || px < 0 || py < 0 || px > 64 || py > 64 || !theme || !options || typeof options !== "object") throw new Error("unsupported Markdown options");
      if (!original.trim() && !options.transform) return [];
      const cachedRef = Reflect.get(node as object, "cachedTokens") as WeakRef<{ source?: unknown; tokens?: unknown }> | undefined;
      const cached = cachedRef?.deref();
      const current = Reflect.get(node as object, "cachedText") === original && Array.isArray(Reflect.get(node as object, "cachedLines"));
      if (options.transform !== undefined && (typeof options.transform !== "function" || !current || typeof cached?.source !== "string" || !cached.tokens)) throw new Error("native Markdown transform has no cached result");
      if (current && cached?.tokens && hasWidthDependentTokens(cached.tokens)) throw new Error("width-dependent Markdown");
      // Fences and display math can invoke a highlighter or create a width-dependent block. Reject before cloning.
      if (/^ {0,3}(?:```|~~~|\$\$|\\\[)/m.test(original)) throw new Error("width-dependent Markdown");
      const transformed = options.transform && typeof cached?.source === "string" ? source(cached.source) : original;
      if (options.transform && transformed !== original) widthDependent = "unknown";
      const { transform: _transform, ...safeOptions } = options;
      const clone = new Markdown(transformed, px, py, theme, defaultStyle, safeOptions);
      const rows = clone.render(WIDE);
      const cloneTokens = Reflect.get(clone, "cachedTokens")?.deref?.()?.tokens;
      if (!cloneTokens || hasWidthDependentTokens(cloneTokens)) throw new Error("width-dependent or unavailable Markdown tokens");
      const tokenList = Array.isArray(cloneTokens) ? cloneTokens : [];
      if (tokenList.some(token => typeof token?.raw === "string" && visibleWidth(token.raw) > MAX_LOGICAL)) throw new Error("Markdown block exceeds logical-width limit");
      if (rows.some(row => visibleWidth(stripTerminalSequences(row).replace(/ +$/, "")) >= WIDE - px * 2)) throw new Error("native Markdown soft-wrapped at extraction width");
      // Keep the real token-to-rendered-block association; a paragraph that merely starts with an escaped
      // list marker must not acquire a list continuation indent. Missing block mapping is not guessed.
      const blockRef = Reflect.get(clone as object, "blocks") as WeakRef<Map<string, { lines: string[] }>> | undefined;
      const blocks = blockRef?.deref();
      const kinds: string[] = [];
      for (const token of tokenList) {
        const block = typeof token?.raw === "string" ? blocks?.get(token.raw) : undefined;
        if (!block || !Array.isArray(block.lines)) { kinds.length = 0; break; }
        kinds.push(...block.lines.map(() => typeof token.type === "string" ? token.type : ""));
      }
      const needsKinds = tokenList.some(token => token?.type === "list" || token?.type === "blockquote");
      if (needsKinds && kinds.length !== rows.length - py * 2) throw new Error("native Markdown block mapping unavailable");
      const bg = defaultStyle?.bgColor;
      return output(rows.map((row, index) => ({ ...markdownLine(row, kinds[index - py] ?? "", px),
        ...(typeof bg === "function" ? { background: bg(" ") } : {}) })));
    }
    if (node.constructor === Spacer) {
      const count = Reflect.get(node, "lines");
      if (!Number.isInteger(count) || count < 0 || count > 64) throw new Error("unsupported Spacer");
      return output(Array.from({ length: count }, () => ({ ansi: "", continuation: "" })));
    }
    if (node.constructor === MouseRegion) {
      const child = Reflect.get(node, "child") as Component | undefined;
      if (!child || typeof child.render !== "function") throw new Error("native mouse child unavailable");
      return render(child);
    }
    if (node.constructor === Box) {
      const children = Reflect.get(node, "children") as Component[];
      const px = Reflect.get(node, "paddingX") as number, py = Reflect.get(node, "paddingY") as number;
      const bg = Reflect.get(node as object, "bgFn") as ((value: string) => string) | undefined;
      if (!Array.isArray(children) || !Number.isInteger(px) || !Number.isInteger(py) || px < 0 || py < 0 || px > 64 || py > 64 || (bg !== undefined && typeof bg !== "function")) throw new Error("unsupported Box options");
      const inner = children.flatMap(render);
      if (!inner.length) return [];
      const blank = () => ({ ansi: "", continuation: "", ...(bg ? { background: bg(" ") } : {}) });
      const lines = inner.map(line => ({ ansi: line.ansi ? (bg ? bg(" ".repeat(px) + line.ansi) : " ".repeat(px) + line.ansi) : "",
        continuation: line.ansi ? (bg ? bg(" ".repeat(px) + line.continuation) : " ".repeat(px) + line.continuation) : "",
        minWidth: (line.minWidth ?? 1) + px * 2,
        ...(bg ? { background: bg(" ") } : line.background ? { background: line.background } : {}) }));
      // Count only the Box's additional padding; its children were already counted.
      output(Array.from({ length: py * 2 }, blank));
      return [...Array.from({ length: py }, blank), ...lines, ...Array.from({ length: py }, blank)];
    }
    if (node instanceof Container && WRAPPERS.has(name)) {
      if (name === "ToolExecutionComponent") {
        const tool = node as Component & { argsPending?: boolean; hideComponent?: boolean; toolDefinition?: { renderShell?: string }; imageComponents?: unknown[] };
        if (tool.argsPending || tool.toolDefinition?.renderShell === "self" || tool.imageComponents?.length) throw new Error("unsupported native tool shell");
        if (tool.hideComponent) return [];
      }
      const children = Reflect.get(node, "children");
      if (!Array.isArray(children) || children.some(child => !child || typeof child.render !== "function")) throw new Error("native children unavailable");
      return children.flatMap(child => render(child as Component));
    }
    throw new Error(`unsupported native component: ${name}`);
  };
  try { return { kind: "logical", lines: render(root), widthDependent }; }
  catch (error) { return { kind: "unsupported", reason: error instanceof Error ? error.message : "native projection failed" }; }
}
