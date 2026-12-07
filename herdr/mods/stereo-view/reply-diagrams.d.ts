import type { DiagramAsset, DiagramTheme } from "../../../src/gui-diagram-service.ts";
import type { ReplyDiagramBlock } from "../../../src/gui-reply-diagrams.ts";
import type { TreeClient } from "./tree-client.js";

export function diagramColors(theme: Record<string, string>): DiagramTheme;
export function diagramBox(block: ReplyDiagramBlock, available: number, asset?: DiagramAsset): { width: number; height: number };
export class ReplyDiagrams {
  constructor(client: Pick<TreeClient, "supportsReplyDiagrams" | "replyDiagram">, notify: () => void);
  clear(): void;
  get(id: string, block: ReplyDiagramBlock, palette: string): { path: string; asset: DiagramAsset } | { error: string } | undefined;
  sync(jobs: { id: string; block: ReplyDiagramBlock }[], available: number, theme: Record<string, string>,
    schedule: (delay: number, notify: () => void) => void, stage: (asset: DiagramAsset) => { path?: string; retryAt?: number; failed?: boolean } | undefined, now?: number): boolean;
}
