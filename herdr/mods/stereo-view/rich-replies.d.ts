import type { ReplyLivePageBlock, ReplyMarkdownData } from "./tree-client.js";
import type { TreeView } from "./tree-view.js";

type Bitmap = NonNullable<NonNullable<ReplyMarkdownData["imageBlocks"]>[number]["bitmap"]>;

export class RichReplies {
  constructor(view: TreeView, notify: () => void, livePages?: boolean);
  get(id: string): ReplyMarkdownData | null | undefined;
  reset(): boolean;
  sync(epoch: number): boolean;
}

type Diagram = NonNullable<ReplyMarkdownData["diagramBlocks"]>[number];
export const LIVE_PAGE_FONT_STYLE: string;
export type RichReplyPart = string | { alt: string; bitmap: Bitmap | null } | { diagram: Diagram; source: string } | { livePage: ReplyLivePageBlock; source: string } | { liveSource: string };
export function replyParts(reply: ReplyMarkdownData): RichReplyPart[];
export function replyMarkdown<T>(textView: { markdown(id: string, source: string): T }, id: string, source: string, fontSize: number, fontFamily?: string, inheritSize?: boolean, opticalCodeSize?: number, codeStyle?: true | "panel"): T;
