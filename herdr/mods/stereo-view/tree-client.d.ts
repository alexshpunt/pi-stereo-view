import type { TreeModel } from "./tree-model.js";
import type { DiagramResult, DiagramTheme } from "../../../src/gui-diagram-service.ts";
import type { ReplyDiagramBlock } from "../../../src/gui-reply-diagrams.ts";
import type { ReplyLivePageBlock, ReplyLivePageResult, ReplyLiveSource } from "../../../src/gui-live-pages.ts";
export const RELAY: string;
export type { ReplyLivePageBlock, ReplyLivePageResult };
export interface ReplyMarkdownData {
  markdown: string;
  diagramBlocks?: ReplyDiagramBlock[];
  livePages?: ReplyLivePageBlock[];
  liveSources?: ReplyLiveSource[];
  liveSession?: string;
  liveEntry?: string;
  imageBlocks?: { from: number; to: number; alt: string; url?: string; bitmap?: { id: string; mime: string; w: number; h: number } }[];
}
export interface StreamProcess { onLine(cb: (line: string) => void): void; onExit(cb: (info?: number | null | { code?: number | null; signal?: string | null; stderr?: string; killed?: boolean; error?: string }, why?: string) => void): void; write(line: string): void; kill(): void }
export type SpawnStream = (command: string, args: string[], options?: { on?: string; cwd?: string }) => StreamProcess;
export class TreeClient {
  constructor(spawnStream: SpawnStream, target: { socket: string; pane: string; on?: string; cwd?: string }, hooks?: {
    change?(change: import("./tree-model.js").TreeChange): void;
    bodies?(loaded: string[], truncated: string[]): void; exit?(code?: number | null, why?: string): void; error?(text: string): void });
  model: TreeModel; closed: boolean;
  start(): this;
  line(line: string): void;
  get(ids: string[]): Promise<string[] | undefined>;
  counterpart(id: string): Promise<{ pane: string; id: string } | undefined>;
  sentCols?: number;
  allLoaded?: boolean;
  fetchFolded(ids: string[]): Promise<string[] | undefined>;
  fetchTransient(ids: string[], full?: boolean): Promise<Record<string, import("./tree-model.js").TreeBody | null> | undefined>;
  supportsRowsBatch?: boolean;
  supportsReplyMarkdown?: boolean;
  supportsReplyDiagrams?: boolean;
  supportsReplyLivePages?: boolean;
  replyMarkdown(id: string, livePages?: boolean): Promise<ReplyMarkdownData | null | undefined>;
  replyLivePage(id: string, block: Pick<ReplyLivePageBlock, "from" | "hash">): Promise<ReplyLivePageResult | undefined>;
  replyDiagram(id: string, block: ReplyDiagramBlock, width: number, theme: DiagramTheme): Promise<DiagramResult | undefined>;
  rowsBatch(items: { id: string; width: number }[], onItem: (item: { id: string; lines: readonly string[]; images?: unknown[] }) => void): Promise<boolean>;
  cancelRowsBatch(): void;
  focus(id: string): void;
  setCols(cols: number): void;
  rows(id: string, width: number): Promise<{ lines: readonly string[]; images: { id: string; row: number; column: number; rows: number; columns: number; mime: string }[] } | undefined>;
  close(): void;
}
