import type { ReplyMarkdownData } from "./tree-client.js";
import type { TreeView } from "./tree-view.js";

type Bitmap = NonNullable<NonNullable<ReplyMarkdownData["imageBlocks"]>[number]["bitmap"]>;

export class RichReplies {
  constructor(view: TreeView, notify: () => void);
  get(id: string): ReplyMarkdownData | null | undefined;
  reset(): boolean;
  sync(epoch: number): boolean;
}

export function replyParts(reply: ReplyMarkdownData): (string | { alt: string; bitmap: Bitmap | null })[];
export function replyMarkdown<T>(textView: { markdown(id: string, source: string): T }, id: string, source: string, fontSize: number): T;
