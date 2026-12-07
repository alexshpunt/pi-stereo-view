import { NestedCalls, type NestedCall } from "./nested-calls.ts";
import type { Entry, ToolResult, ToolRow, ToolStatus, RpcEvent } from "./rpc-preview-history.ts";

export type NestedRow = ToolRow & { parent: string; unavailable?: boolean; argumentsTruncated?: boolean; groupedResult?: boolean };
export type ToolTree = { root: string; calls: readonly NestedRow[]; incomplete?: boolean };
type SavedPanel = {
  id: string;
  name: string;
  args?: unknown;
  renderArgs?: unknown;
  durationMs?: number;
  result?: ToolResult & { isError?: boolean };
  argumentsTruncated?: boolean;
  groupedResult?: boolean;
  omitted?: boolean;
  resultOmitted?: boolean;
};
type SavedGroup = {
  parentToolCallId: string;
  calls: SavedPanel[];
  complete?: boolean;
  retention?: { callsOmitted?: boolean };
};
const MAX_CALLS = 256;
const LIVE_RESULT_BUDGET = 8 * 1024 * 1024;

const status = (call: NestedCall): ToolStatus => call.status === "running" ? "running"
  : call.status === "success" ? "completed" : call.status === "error" ? "failed" : "no-result";

function panelGroup(entry: Entry): SavedGroup | undefined {
  if (entry.type !== "custom" || entry.customType !== "ide-nested-results" || !entry.data || typeof entry.data !== "object") return;
  const data = entry.data as Partial<SavedGroup>;
  if (typeof data.parentToolCallId !== "string" || !Array.isArray(data.calls)) return;
  return { ...data, parentToolCallId: data.parentToolCallId, calls: data.calls.slice(0, MAX_CALLS).filter(panel =>
    panel && typeof panel.id === "string"), ...(data.calls.length > MAX_CALLS ? { complete: false } : {}) };
}

/** Join only entries from the active branch. The native manifest owns execution order and status. */
export function savedNested(branch: readonly Entry[]): ReadonlyMap<string, ToolTree> {
  const metadata = new NestedCalls();
  metadata.restore(branch);
  const groups = new Map<string, SavedGroup>();
  for (const entry of branch) {
    const group = panelGroup(entry);
    if (group) groups.set(group.parentToolCallId, group);
  }
  const roots = new Set(groups.keys());
  const legacy = new Map<string, unknown[]>();
  for (const { message } of branch) {
    if (message?.role !== "toolResult" || !message.toolCallId) continue;
    if (Array.isArray(message.nestedCalls?.calls)) {
      roots.add(message.toolCallId);
    } else if (message.toolName === "codemode" && message.details && typeof message.details === "object") {
      const calls = (message.details as { calls?: unknown }).calls;
      if (Array.isArray(calls)) legacy.set(message.toolCallId, calls);
    }
  }
  const trees = new Map<string, ToolTree>();
  for (const root of roots) {
    const records = metadata.entries(root);
    const group = groups.get(root);
    const panels = new Map(group?.calls.map(panel => [panel.id, panel]));
    const rows: NestedRow[] = [];
    const ids = new Set(records.map(call => call.id));
    const put = (call: { id: string; parent: string; name: string; args?: unknown; durationMs?: number }, state: ToolStatus) => {
      const panel = panels.get(call.id);
      const result = panel?.resultOmitted || panel?.omitted ? undefined : panel?.result;
      rows.push({ id: call.id, kind: "tool", parent: call.parent, name: call.name, status: state,
        args: panel?.renderArgs ?? panel?.args ?? call.args ?? {},
        durationMs: panel?.groupedResult ? undefined : call.durationMs ?? panel?.durationMs,
        result, unavailable: !result, argumentsTruncated: panel?.argumentsTruncated, groupedResult: panel?.groupedResult,
        originalArgs: panel?.args ?? call.args });
    };
    for (const call of records.slice(0, MAX_CALLS)) put(call, status(call));
    // Older Pi versions saved only IDE panels. Their ordinal IDs still describe the tree.
    for (const panel of panels.values()) {
      if (rows.length >= MAX_CALLS) break;
      if (ids.has(panel.id) || typeof panel.name !== "string") continue;
      const parent = panel.id.slice(0, panel.id.lastIndexOf("/"));
      put({ ...panel, parent: panels.has(parent) || ids.has(parent) ? parent : root },
        panel.result ? panel.result.isError ? "failed" : "completed" : "no-result");
    }
    trees.set(root, { root, calls: rows, incomplete: metadata.isIncomplete(root) || group?.complete === false ||
      group?.retention?.callsOmitted || records.length + [...panels.keys()].filter(id => !ids.has(id)).length > MAX_CALLS || undefined });
  }
  // Older codemode results keep a summary in details.calls. A pending
  // placeholder (root/?) never identified a real call and cannot own a panel.
  for (const [root, records] of legacy) {
    if (roots.has(root)) continue;
    const calls: NestedRow[] = [];
    const ids = new Set<string>();
    let incomplete = records.length > MAX_CALLS;
    for (const value of records.slice(0, MAX_CALLS)) {
      const call = value && typeof value === "object" ? value as Record<string, unknown> : {};
      if (typeof call.id !== "string" || !call.id.startsWith(root + "/") || call.id === root + "/?" ||
          ids.has(call.id) || typeof call.name !== "string") {
        incomplete = true;
        continue;
      }
      ids.add(call.id);
      calls.push({ id: call.id, kind: "tool", parent: root, name: call.name, args: call.args ?? {},
        durationMs: typeof call.durationMs === "number" && Number.isFinite(call.durationMs) ? call.durationMs : undefined,
        status: call.status === "ok" ? "completed" : call.status === "error" ? "failed" : "no-result", unavailable: true });
    }
    trees.set(root, { root, calls, incomplete: incomplete || undefined });
  }
  return trees;
}

/** Bounded, ephemeral result bodies used while a turn is live. Saved results are read from Pi. */
export class LiveNested {
  private metadata = new NestedCalls();
  private roots = new Map<string, string>();
  private trees = new Map<string, ToolTree>();
  private results = new Map<string, { bytes: number; result: ToolResult }>();
  private bytes = 0;
  private truncated = new Set<string>();

  get treesByRoot(): ReadonlyMap<string, ToolTree> { return this.trees; }

  receive(event: RpcEvent & { toolCallId: string; toolName: string }): boolean {
    const { type, toolCallId: id, parentToolCallId: parent } = event;
    const root = this.roots.get(id) ?? (parent && (this.roots.get(parent) ?? parent));
    if (!root) return false;
    if (type === "tool_execution_start" && parent) {
      if (!this.roots.has(id) && this.roots.size >= MAX_CALLS) {
        this.truncated.add(root);
        this.project(root);
        return true;
      }
      this.roots.set(id, root);
      this.metadata.start({ ...event, args: event.args });
    }
    if (!this.roots.has(id)) return true;
    if (type === "tool_execution_end") this.metadata.end({ ...event, result: undefined, isError: event.isError === true });
    const result = event.result ?? event.partialResult;
    if (result) {
      this.bytes -= this.results.get(id)?.bytes ?? 0;
      this.results.delete(id);
      // The response is already JSON. Bound memory held past event delivery as well as wire size.
      const bytes = JSON.stringify(result).length * 2;
      if (bytes <= LIVE_RESULT_BUDGET - this.bytes) {
        this.bytes += bytes;
        this.results.set(id, { bytes, result });
      }
    }
    this.project(root);
    return true;
  }

  private project(root: string) {
    this.trees.set(root, { root, incomplete: this.truncated.has(root), calls: this.metadata.entries(root).map(call => {
      const result = this.results.get(call.id)?.result;
      const state = status(call);
      return { id: call.id, kind: "tool", parent: call.parent, name: call.name, args: call.args,
        status: state, durationMs: call.durationMs, result, unavailable: !result && state !== "running" };
    }) });
  }
}
