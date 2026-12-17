import type { RpcPreviewRow, RpcDeliveryRow, RpcSendActivityRow } from './rpc-gui-history.js';

/** Rows in the order returned by RpcGuiHistory.project. */
export type ChatSourceRow = (RpcPreviewRow | RpcDeliveryRow | RpcSendActivityRow) & {
  placeholder?: boolean;
  usageOnly?: boolean;
  startedAt?: number;
  durationMs?: number;
  entryTimestamp?: number;
  messageStartTimestamp?: number;
  messageEndTimestamp?: number;
  resultTimestamp?: number;
  stopReason?: string;
  callId?: string;
  customType?: string;
  chatOnly?: true;
  parentToolCallId?: string;
  requestId?: string;
  agentKind?: 'replica' | 'sub-agent';
  sender?: { name?: string; address?: string };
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
/** A folded group uses the first member's kind and sender. Times are epoch milliseconds. */
export type ChatCommunicationRow = { id: string; kind: 'communication'; memberIds: string[];
  communicationKind: 'message' | 'replica' | 'sub-agent' | 'agents-stopped' | 'answer' | 'plannotator';
  sender?: { name?: string; address?: string }; startedAt?: number; endedAt?: number; duration?: number };
export type ChatAgentTurn = { id: string; kind: 'agent'; startedAt?: number; parts: (ChatSourceRow | ChatWorkRow | ChatCommunicationRow)[] };
export type ChatSequenceRow = ChatSourceRow | ChatAgentTurn;

/** Derive one agent bubble per user/steer turn and inline work groups. */
export function chatWorkGroups(rows: readonly ChatSourceRow[], live?: ChatLiveContext, options?: { splitAfterPause?: boolean }): ChatSequenceRow[];
export function plannotatorSubject(decision: { subject: string; targets: string[] }): string;
