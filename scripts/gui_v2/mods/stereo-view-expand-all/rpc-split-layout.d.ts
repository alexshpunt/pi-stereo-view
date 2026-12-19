export const MIN_CHAT_WIDTH: number;
export const MIN_ACTIVITY_WIDTH: number;
export const DIVIDER_WIDTH: number;

export type RpcSplitState = { open: boolean; lastActivityWidth?: number };
export type RpcSplitStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
};
export type RpcSplitLayout = {
  open: boolean;
  canOpen: boolean;
  chatWidth: number;
  activityWidth: number;
  crossedActivityMinimum: boolean;
};

export function rpcSplitLayout(width: number, state: RpcSplitState, dragChatWidth?: number): RpcSplitLayout;
export function readRpcSplitState(storage: RpcSplitStorage | null | undefined, paneId: string | null | undefined): RpcSplitState;
export function saveRpcSplitState(storage: RpcSplitStorage | null | undefined, paneId: string | null | undefined, state: RpcSplitState): void;
