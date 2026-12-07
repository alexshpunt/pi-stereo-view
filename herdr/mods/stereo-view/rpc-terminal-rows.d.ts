import type { TerminalEnd } from "../../../src/rpc-terminal-notices.ts";
import type { TerminalItem } from "./rpc-terminal-store.js";

export interface RowTerminal {
  id: string;
  status: string;
  exitCode?: number;
  signal?: number;
  ms?: number;
}

export interface TerminalRowState {
  label: string;
  tone: "ok" | "bad" | "muted";
  status: string;
  durationMs?: number;
  running: boolean;
  count: number;
  openId: string;
}

export interface TerminalRowLike {
  kind?: string;
  status?: string;
  callId?: string;
  terminals?: TerminalEnd[];
  [key: string]: unknown;
}

export interface TerminalCallSource { forCall(callId: string): TerminalItem[] }

export function signalName(signal: number): string;
export function rowTerminals(row: TerminalRowLike, store: TerminalCallSource): RowTerminal[];
export function terminalRowState(entries: RowTerminal[]): TerminalRowState | null;
export function shownRow<Row extends TerminalRowLike>(row: Row, store: TerminalCallSource):
  Row | (Row & { terminal: Pick<TerminalRowState, "label" | "tone" | "running" | "count" | "openId"> });
export function shownRowKey(row: TerminalRowLike, store: TerminalCallSource): string;
