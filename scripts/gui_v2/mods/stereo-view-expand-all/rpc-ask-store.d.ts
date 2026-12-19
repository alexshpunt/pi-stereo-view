/** One option of a question as the view keeps it. */
export interface AskOption {
  value: string;
  label: string;
  description?: string;
  recommended?: true;
}

export interface AskQuestionView {
  id: string;
  prompt: string;
  label: string;
  type: "single" | "multi";
  presentedType?: "single" | "multi";
  options: AskOption[];
  /** The inline part of the context; when `contextClipped` is set the rest is read with the `context` call. */
  context?: string;
  /** Basename only, from the extension's file resolver. */
  contextSource?: { kind: "file"; name: string };
  contextClipped?: true;
  contextLength?: number;
}

/** An answer image the extension has staged (bridge v1 "Images"): facts about it, never its bytes. */
export interface AskStagedImage {
  id: string;
  mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  bytes: number;
  sha256: string;
  width?: number;
  height?: number;
}

/** A flow as the view keeps it: the extension's record, checked and bounded. */
export interface AskFlow {
  flowId: string;
  toolCallId: string;
  revision: number;
  createdAt: number;
  questions: AskQuestionView[];
  title?: string;
  /** The images the extension holds for this flow, in the order they were staged. */
  images?: AskStagedImage[];
  draft?: unknown;
  draftOmitted?: true;
  /** A form of the extension's background queue (LPT-2300), with the queue's request id. */
  background?: true;
  requestId?: string;
  /** The place at the surface: the lowest number owns it. */
  order?: number;
}

export type AskOperationStatus = "sending" | "done" | "refused" | "uncertain" | "not-sent" | "not-applied";
export type AskOperationKind = "draft" | "submit" | "cancel" | "state" | "context" | "image" | "image-read" | "image-drop" | "image-paste";
export interface AskOperation {
  kind: AskOperationKind;
  flowId: string;
  status: AskOperationStatus;
  at: number;
  baseRevision?: number;
  error?: { code?: string; message?: string };
}

export function sanitizeFlow(raw: unknown): AskFlow | null;
export function sanitizeImages(raw: unknown): AskStagedImage[];

export class AskStore {
  constructor(hooks?: { onChange?: () => void; onResync?: () => void; now?: () => number });
  hubConnected: boolean;
  subscribed: boolean;
  epoch: string;
  seq: number;
  session: string | null;
  /** The background queue is put aside: its forms stay, but they do not take the surface. */
  aside: boolean;
  desynced: boolean;
  revision: number;
  readonly stale: boolean;
  readonly ready: boolean;
  reset(): void;
  receive(record: unknown): boolean;
  /** The open flows, oldest first: the first one owns the surface. */
  open(): AskFlow[];
  get(flowId: string): AskFlow | undefined;
  begin(kind: AskOperationKind, flowId: string, extra?: { baseRevision?: number }): string;
  settle(opId: string, reply: unknown): "done" | "refused" | "uncertain" | "not-sent" | "unknown-op";
  resolve(opId: string, stateReply: unknown): string;
  op(opId: string): AskOperation | undefined;
  uncertain(): (AskOperation & { opId: string })[];
  snapshotForProbe(): {
    connected: boolean; stale: boolean; epoch: string; seq: number; revision: number; aside: boolean;
    flows: { flowId: string; revision: number; questions: number; hasDraft: boolean; background: boolean; order?: number }[];
    closed: { flowId: string; outcome: string; opId?: string }[];
    ops: { opId: string; kind: string; status: string }[];
  };
}
