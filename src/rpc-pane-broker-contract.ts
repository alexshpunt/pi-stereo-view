/** Attachment version for the local port adapter. Its pi-* pipe records are local transport only,
 * not a complete network, recovery, or replay protocol. Incompatible versions must not attach. */
export const RPC_PANE_BROKER_PROTOCOL_VERSION = 1 as const;

/** Identity supplied by an authenticated stub for a Pi it already owns. */
export interface RpcPaneAttachment {
  protocolVersion: typeof RPC_PANE_BROKER_PROTOCOL_VERSION;
  childId: string;
  pid: number;
}
