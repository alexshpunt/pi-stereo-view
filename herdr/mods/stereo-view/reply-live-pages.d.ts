import type { RichReplyPart } from "./rich-replies.js";
import type { ReplyLivePageBlock, ReplyMarkdownData, TreeClient } from "./tree-client.js";

export interface LivePageState {
  load(): void;
  unload(): void;
  setNear(near: boolean): void;
  height(): number | null;
  error(): string | null;
}
export interface LiveBrowser {
  LivePageState(sessionId: string, entryId: string, pageId: string, html: string): LivePageState;
  LivePage(state: LivePageState): unknown;
}

export const REPLY_PART_GAP: number;
export function livePageHeight(declared: number, reported: number | undefined, viewport: number): number;
export function livePageProximity(top: number, height: number, offset: number, viewport: number): { distance: number; near: boolean; retain: boolean };
export function liveSourceMarkdown(source: string): string;
interface LiveSlot {
  spec: ReplyLivePageBlock;
  height: number;
  error?: boolean;
  state?: LivePageState | null;
}
interface LiveRow {
  id: string;
  identity: string | null;
  slots: Map<number, LiveSlot>;
  lastPage: number;
  serial: number;
}
export class ReplyLivePages {
  constructor(client: Pick<TreeClient, "replyLivePage">, browser: LiveBrowser, notify: () => void);
  prepare(id: string, reply: ReplyMarkdownData, parts: readonly RichReplyPart[], header: number, gap?: number, geometry?: string): LiveRow | null;
  measure(row: LiveRow, index: number, height: number, serial?: number): void;
  hide(clear?: boolean): boolean;
  update(offset: number, viewport: number, placement: (id: string, reply: ReplyMarkdownData) => { top: number; streaming: boolean } | null,
    adjustAnchor?: (id: string, delta: number) => void): boolean;
}
