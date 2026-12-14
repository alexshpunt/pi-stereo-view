import type { RpcPreviewRow, RpcDeliveryRow, RpcSendActivityRow } from './rpc-gui-history.js';

/** Rows in the order returned by RpcGuiHistory.project. */
export type ChatSourceRow = (RpcPreviewRow | RpcDeliveryRow | RpcSendActivityRow) & {
  placeholder?: boolean;
  usageOnly?: boolean;
  startedAt?: number;
  durationMs?: number;
};

/** Request lifecycle supplied by the caller; timestamps are epoch milliseconds. */
export type ChatLiveContext = { active: false } | { active: true; startedAt: number };
export type ChatWorkRow = {
  id: string;
  kind: 'work';
  state: 'thinking' | 'working' | 'done';
  label: 'thinking' | 'working' | 'thought' | 'worked';
  memberIds: string[];
  hasTools: boolean;
  startedAt?: number;
  endedAt?: number;
  /** Positive finished duration in milliseconds, if known. */
  duration?: number;
};
export type ChatAgentTurn = { id: string; kind: 'agent'; parts: (ChatSourceRow | ChatWorkRow)[] };
export type ChatSequenceRow = ChatSourceRow | ChatAgentTurn;

/** Derive one agent bubble per user/steer turn and inline work groups. */
export function chatWorkGroups(rows: readonly ChatSourceRow[], live?: ChatLiveContext): ChatSequenceRow[];
