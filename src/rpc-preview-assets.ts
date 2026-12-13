import { GuiImages } from "./gui-images.ts";
import { GuiDiagramService, diagramViewport } from "./gui-diagram-service.ts";
import { replyImageBlocks } from "./gui-reply-images.ts";
import { replyDiagrams } from "./gui-reply-diagrams.ts";
import { readReplyLivePage, replyLivePages } from "./gui-live-pages.ts";
import type { ContentBlock, HistoryRow } from "./rpc-preview-history.ts";
import { compactToolPreview, MAX_TOOL_BLOCKS } from "./rpc-tool-payload.ts";
import { previewSpecialty, requestedTool } from "./rpc-specialty-payload.ts";
import { resultBlockForGui } from "./rpc-tool-specialties.ts";
import type { NestedRow } from "./rpc-preview-nested.ts";

/** The RPC and TUI-backed views use the same parsers, workspace checks and renderer worker. */
export class RpcPreviewAssets {
  private readonly images = new GuiImages();
  private readonly diagrams = new GuiDiagramService(this.images);
  private session = "";
  private readonly cwd: string;

  constructor(cwd: string) { this.cwd = cwd; }
  setSession(id: string) { this.session = id; }
  close() { this.diagrams.close(); }

  /** Register an inline user image for the same bounded chunk transport as tool images. */
  registerUserImage(data: string) { return this.images.register(data); }

  async request(row: HistoryRow | undefined, request: Record<string, unknown>, lazyImage?: (block: ContentBlock) => unknown): Promise<unknown> {
    if (request.op === "image" && typeof request.id === "string" && typeof request.offset === "number") {
      return this.images.chunk(request.id, request.offset, 524_288);
    }
    if (request.op === "tool") {
      const tool = requestedTool(row, request.nested);
      if (!tool) return null;
      const nested = request.nested === undefined ? undefined : tool as NestedRow;
      const presentation = nested && {
        unavailable: nested.unavailable, groupedResult: nested.groupedResult, argumentsTruncated: nested.argumentsTruncated,
      };
      const specialty = previewSpecialty(tool, encoded => this.images.register(encoded), lazyImage);
      if (specialty) return { ...specialty, ...presentation };
      const blocks = tool.result?.content;
      const content = blocks?.slice(0, MAX_TOOL_BLOCKS).map(raw => {
        const { type, text, data } = resultBlockForGui(raw);
        return type === "image" ? { type, bitmap: typeof data === "string" ? this.images.register(data) : lazyImage?.(raw) }
          : { type, text };
      });
      return { ...compactToolPreview({ args: tool.args, content, details: tool.result?.details,
        truncated: (blocks?.length ?? 0) > MAX_TOOL_BLOCKS || blocks?.some(block => !!block.textSpan) }), ...presentation, originalCopy: true };
    }
    if (row?.kind !== "assistant") return null;
    const { text, entryId, streaming } = row;
    if (request.op === "reply") {
      const imageBlocks = await replyImageBlocks(text, this.cwd, this.images);
      const { pages, sources } = replyLivePages(text, streaming === true);
      return { markdown: text, imageBlocks, livePages: pages.map(({ block }) => block), liveSources: sources,
        diagramBlocks: replyDiagrams(text).map(({ block }) => block), liveSession: this.session, liveEntry: entryId };
    }
    const matches = (block: { from: number; hash: string; closed: boolean }) =>
      block.from === request.from && block.hash === request.hash && block.closed;
    if (request.op === "diagram") {
      const viewport = diagramViewport(request.width, request.theme);
      const diagram = viewport && replyDiagrams(text).find(({ block }) => matches(block));
      if (diagram && viewport) return this.diagrams.render(diagram.block, diagram.text, viewport);
    }
    if (request.op === "livePage" && entryId && !streaming) {
      const page = replyLivePages(text, false).pages.find(({ block }) => matches(block));
      // Herdr supplies the document's default font without overriding authored CSS.
      if (page) return readReplyLivePage(page, this.cwd);
    }
    return { error: "This reply asset is no longer available" };
  }
}
