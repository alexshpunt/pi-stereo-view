import type { MessageChromeInput } from "./message-chrome.js";
import type { GuiTurnStyle } from "../../../src/turns.ts";
export interface TreeBody { t?: string; a?: string; o?: string; s?: import("./semantic-wrap.js").SemanticLine[]; r?: boolean; native?: boolean; nativeLines?: string[] }
export interface TreeHeader { id: string; k: string; n: number; c: number; m?: { name?: string; status?: string; description?: string; clock?: string; usage?: string; duration?: string; toolUsage?: string; turn?: number; turnStart?: boolean; depth?: number; count?: number; expanded?: boolean; projected?: boolean; replyMarkdown?: true; leadingRows?: number; headerRows?: number; bodyRows?: number; copy?: boolean; goTo?: boolean; clockAction?: boolean; images?: number; alignControl?: boolean; glyphs?: [string, number][]; styles?: { dot: string; muted: string; dim: string; accent: string }; turnStyle?: GuiTurnStyle; chrome?: MessageChromeInput }; b?: TreeBody; x?: number }
export interface TreeChange { kind: string; at: number; removed: number; inserted: number; last?: boolean; resync?: boolean }
export class TreeModel {
  epoch: number; rev: number; items: TreeHeader[]; bodies: Map<string, TreeBody>; ready: boolean; full: Set<string>; folded: Map<string, TreeBody>;
  readonly length: number;
  visualBodies: Map<string, TreeBody>;
  bodyFor(id: string): TreeBody | undefined;
  reset(): void;
  indexOf(id: string): number;
  apply(message: unknown): TreeChange | undefined;
  storeBodies(bodies: Record<string, TreeBody | null>): string[];
  readonly bodyChars: number;
  readonly expandedChars: number;
  isFolded(item: TreeHeader): boolean;
  fold(id: string): boolean;
  evictExpanded(center: number, maxChars: number): string[];
  body(at: number): TreeBody | undefined;
}
export function bodyText(body: TreeBody | undefined): string;
