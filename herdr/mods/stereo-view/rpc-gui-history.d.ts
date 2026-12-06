import type { RpcHistoryRow } from "./rpc-counterpart.js";

type PreviewFields = Omit<RpcHistoryRow, "kind"> & {
  text?: string;
  timestamp?: number;
};

export type RpcPreviewRow = PreviewFields & {
  kind: Exclude<RpcHistoryRow["kind"], "delivery">;
  [key: string]: unknown;
};

export type RpcDelivery = { address: string; name?: string; body: string };
export type RpcDeliveryRow = PreviewFields & {
  kind: "delivery";
  turn: number;
  delivery: RpcDelivery;
  [key: string]: unknown;
};

export class RpcGuiHistory {
  /** Derive the split history without rewriting the broker's rows or IDs. */
  project(rows: readonly RpcPreviewRow[]): (RpcPreviewRow | RpcDeliveryRow)[];
}
