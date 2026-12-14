import { stripTerminalSequences } from "@earendil-works/pi-tui";
import type { HistoryRow, TextRow } from "./rpc-preview-history.ts";

export type NoticeSeverity = "info" | "warning" | "error";
export type ExtensionNoticeRow = Omit<TextRow, "kind" | "severity"> & {
  kind: "extension-notice";
  lane: "chat";
  severity: NoticeSeverity;
  timestamp: number;
};

// Keep replay bounded by event count and total text, even when Pi emits large notices.
const REPLAY_COUNT = 128;
const REPLAY_BYTES = 128 * 1024;
const MAX_NOTICE_BYTES = 16 * 1024;
const EVENT_ID = /^[\w-]{1,128}$/;

// null means before the first saved entry; undefined means the first head hasn't arrived yet.
type Position = string | null | undefined;
type Notice = {
  row: ExtensionNoticeRow;
  position: Position;
  fallback?: Position;
  serial?: number;
  fallbackCutoff?: number;
  bytes: number;
};

/** A broker-lifetime overlay. It never writes a session entry or uses a notice's text as identity. */
export class RpcNoticeReplay {
  private records = new Map<string, Notice>();
  private bytes = 0;

  receive(event: { id?: unknown; message?: unknown; notifyType?: unknown }, timestamp: number,
    position: Position, provisional?: { position: string; serial: number; fallbackCutoff: number }): boolean {
    const { id, message, notifyType = "info" } = event;
    if (typeof id !== "string" || !EVENT_ID.test(id) || typeof message !== "string" ||
        notifyType !== "info" && notifyType !== "warning" && notifyType !== "error") return false;
    const key = `notify:${id}`;
    if (this.records.has(key)) return false;
    const text = stripTerminalSequences(message);
    const bytes = Buffer.byteLength(text);
    if (!text.trim() || bytes > MAX_NOTICE_BYTES) return false;
    this.records.set(key, {
      row: { id: key, kind: "extension-notice", lane: "chat", severity: notifyType, text, timestamp },
      position: provisional?.position ?? position, fallback: position, serial: provisional?.serial,
      fallbackCutoff: provisional?.fallbackCutoff, bytes,
    });
    this.bytes += bytes;
    while (this.records.size > REPLAY_COUNT || this.bytes > REPLAY_BYTES) {
      const oldest = this.records.keys().next().value!;
      this.bytes -= this.records.get(oldest)!.bytes;
      this.records.delete(oldest);
    }
    return true;
  }

  get(id: string) { return this.records.get(id)?.row; }

  clear() {
    this.records.clear();
    this.bytes = 0;
  }

  firstHead(position: string | null) {
    for (const notice of this.records.values()) {
      if (notice.position === undefined) notice.position = position;
      if (notice.fallback === undefined) notice.fallback = position;
    }
  }

  checkpoint(cutoff: number, aliases: Readonly<Record<string, string>>, partial?: string) {
    let mapped: [number, string][] | undefined;
    for (const notice of this.records.values()) {
      if (notice.serial === undefined || notice.serial > cutoff || notice.position === partial) continue;
      const saved = typeof notice.position === "string" ? aliases[notice.position] : undefined;
      // A provisional message may not be persisted. Keep the last proven earlier position.
      if (saved) notice.position = saved;
      else {
        mapped ??= Object.entries(aliases).map(([id, entry]): [number, string] => [Number(id.slice(2)), entry])
          .sort((a, b) => b[0] - a[0]);
        notice.position = mapped.find(([serial]) => serial > (notice.fallbackCutoff ?? 0) && serial <= notice.serial!)?.[1]
          ?? notice.fallback;
      }
      notice.serial = undefined;
    }
  }

  /** Insert after the owning source entry, even when that entry has no visible row of its own. */
  merge(rows: HistoryRow[], source: readonly string[], includeRoot: boolean, initialTurn?: number): HistoryRow[] {
    if (!this.records.size) return rows;
    const ordinal = new Map<Position, number>(source.map((id, i) => [id, i]));
    if (includeRoot) ordinal.set(null, -1);
    const notices = [...this.records.values()].flatMap(notice => {
      const position = ordinal.get(notice.position);
      return position === undefined ? [] : [{ position, row: notice.row }];
    }).sort((a, b) => a.position - b.position);
    if (!notices.length) return rows;

    let i = 0;
    let turn = initialTurn;
    const result: HistoryRow[] = [];
    const insertBefore = (position: number) => {
      while (i < notices.length && notices[i]!.position < position) {
        result.push({ ...notices[i++]!.row, turn });
      }
    };
    for (const row of rows) {
      const sourceId = row.entryId ? `e:${row.entryId}` : row.id.replace(/\.(?:\d+|notice)$/, "");
      const position = ordinal.get(sourceId);
      if (position !== undefined) insertBefore(position);
      result.push(row);
      turn = row.turn ?? turn;
    }
    insertBefore(Infinity);
    return result;
  }
}
