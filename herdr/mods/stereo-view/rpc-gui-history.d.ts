import type { RpcHistoryRow } from "./rpc-counterpart.js";
import type { PendingSend, SendReceipt } from "../../../src/rpc-preview-send-queue.ts";

type PreviewFields = Omit<RpcHistoryRow, "kind"> & {
  text?: string;
  timestamp?: number;
};

export type RpcPreviewRow = PreviewFields & {
  kind: Exclude<RpcHistoryRow["kind"], "delivery" | "send-receipt"> | "session-card";
  title?: string;
  caption?: string;
  herdr?: true;
  pendingSend?: PendingSend;
  sendReceipt?: SendReceipt;
  receiptClock?: string;
  [key: string]: unknown;
};

export type RpcDelivery = { address?: string; name?: string; body: string; title?: string; caption?: string; herdr?: true };
export type RpcDeliveryRow = PreviewFields & {
  kind: "delivery";
  turn: number;
  delivery: RpcDelivery;
  [key: string]: unknown;
};

export type RpcSendActivityRow = PreviewFields & {
  kind: "send-receipt";
  turn: number;
  sendReceipt: SendReceipt;
  clock?: string;
};

export class RpcGuiHistory {
  /** Derive the split history without rewriting the broker's rows or IDs. */
  project(rows: readonly RpcPreviewRow[]): (RpcPreviewRow | RpcDeliveryRow | RpcSendActivityRow)[];
}
