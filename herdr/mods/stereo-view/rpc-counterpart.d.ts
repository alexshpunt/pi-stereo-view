export type RpcHistoryRow = {
  id: string;
  kind: "user" | "assistant" | "notice" | "extension-notice" | "reasoning" | "tool" | "delivery" | "send-receipt";
  turn?: number;
};

export type RpcCounterpart = { column: "chat" | "activity"; id: string };

/** Select the anchor for Go to in the other pane of the ordered RPC history. */
export function rpcCounterpart(rows: readonly RpcHistoryRow[], sourceId: string): RpcCounterpart | undefined;
