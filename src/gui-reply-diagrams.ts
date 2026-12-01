import { createHash } from "node:crypto";
import { Marked } from "marked";

export const DIAGRAM_SOURCE_LIMIT = 48_000;
export const DIAGRAM_MAX_SIDE = 1600;
const MAX_DIAGRAMS = 8;
const lexer = new Marked();
const OPEN = /^ {0,3}(`{3,}|~{3,})[\t ]*(mermaid|vega-lite)(?=[\t \n]|$)([^\n]*)/i;

export type DiagramKind = "mermaid" | "vega-lite";
export interface ReplyDiagramBlock {
  /** UTF-16 offsets into LF-normalized Markdown. */
  from: number;
  to: number;
  kind: DiagramKind;
  hash: string;
  closed: boolean;
  /** Optional fixed logical dimensions from the info string. */
  width?: number;
  height?: number;
}

/** Keep nested code, indented code, and every non-diagram fence with native Markdown. */
export function replyDiagrams(markdown: string): { block: ReplyDiagramBlock; text: string }[] {
  if (!/(mermaid|vega-lite)/i.test(markdown)) return [];
  const source = markdown.replace(/\r\n?/g, "\n");
  const items: { block: ReplyDiagramBlock; text: string }[] = [];
  let at = 0;
  let tokens: ReturnType<typeof lexer.lexer>;
  try { tokens = lexer.lexer(source); } catch { return []; }
  for (const token of tokens) {
    if (!source.startsWith(token.raw, at)) return [];
    const from = at;
    at += token.raw.length;
    if (token.type !== "code" || token.codeBlockStyle === "indented") continue;
    const info = OPEN.exec(token.raw);
    if (!info) continue;
    const fence = info[1]!;
    const kind = info[2]!.toLowerCase() as DiagramKind;
    const attributes = info[3]!.trim();
    const tail = token.raw.slice(info[0].length);
    const closed = new RegExp(`\\n {0,3}${fence[0]}{${fence.length},}[\\t ]*\\n*$`).test(tail);
    const text = token.text;
    // Do not hash partial text on every token; the renderer never receives an open fence.
    const hash = closed ? createHash("sha256").update(kind).update("\0").update(text).digest("hex") : "";
    const width = dimension(attributes, "width");
    const height = dimension(attributes, "height");
    items.push({ block: { from, to: at, kind, hash, closed, ...(width ? { width } : {}), ...(height ? { height } : {}) }, text });
    if (items.length >= MAX_DIAGRAMS) break;
  }
  return items;
}

function dimension(attributes: string, key: "width" | "height"): number | undefined {
  const match = new RegExp(`(?:^|\\s)${key}=(\\d+)(?:px)?(?=\\s|$)`).exec(attributes);
  return match && Number(match[1]) > 0 ? Math.min(DIAGRAM_MAX_SIDE, Number(match[1])) : undefined;
}
