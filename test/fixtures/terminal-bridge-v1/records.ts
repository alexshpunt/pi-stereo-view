// Terminal bridge v1 fixtures: builders for the records of the contract (pierdr docs/background-terminals/terminal-bridge-v1.md).
//
// The slices after LPT-2253 (popup, adaptive dock, completion) build on these shapes. Synthetic text only. A record built here
// is exactly what the hub sends a view: the plugin's record, `v: 1`, and the hub's `at`.

export type Item = {
  id: string; source: string; name?: string; shell: string; cwd: string; command: string; clipped?: true;
  background: boolean; status: string; startedAt: number; endedAt?: number; exitCode?: number; signal?: number;
  tail: string[]; size: number; origin?: { toolCallId: string; parentToolCallId: string };
};

/** The fields every item of the contract carries, and the optional ones. A new field is a contract change. */
export const ITEM_FIELDS = {
  required: ["id", "source", "shell", "cwd", "command", "background", "status", "startedAt", "tail", "size"],
  optional: ["name", "clipped", "endedAt", "exitCode", "signal", "origin"],
} as const;

export const STATUSES = ["running", "stopping", "completed", "failed", "stopped", "cancelled", "lost"] as const;

export function item(overrides: Partial<Item> & { id: string }): Item {
  return {
    source: `shell:${overrides.name ?? overrides.id}`, shell: "bash", cwd: "/workspace/preview", command: "npm run dev",
    background: true, status: "running", startedAt: 1_000, tail: [], size: 0, ...overrides,
  };
}

const at = 1_700_000_000_000;
export const state = (connected: boolean) => ({ v: 1, at, type: "terminal.state", connected });
export const snapshot = (generation: string, seq: number, items: Item[], owner: string | null = "session-1") =>
  ({ v: 1, at, type: "terminal.snapshot", generation, seq, owner, items });
export const changed = (generation: string, seq: number, changedItem: Item) =>
  ({ v: 1, at, type: "terminal.changed", generation, seq, item: changedItem });
export const removed = (generation: string, seq: number, id: string) =>
  ({ v: 1, at, type: "terminal.removed", generation, seq, id });
export const output = (id: string, from: number, to: number, text: string, gap?: true) =>
  ({ v: 1, at, type: "terminal.output", id, from, to, text, ...(gap ? { gap } : {}) });

/** One terminal's life as the plugin reports it: start, output, Ctrl+C, end. */
export function lifecycle(generation = "bridge.inst.1") {
  const running = item({ id: "a1b2c3d4e5f6", name: "dev-server", startedAt: 1_700_000_000_000 - 95_000 });
  return [
    state(true),
    snapshot(generation, 0, [running]),
    changed(generation, 1, { ...running, tail: ["> preview@1.2.0 dev", "  Local: http://127.0.0.1:5173/"], size: 52 }),
    changed(generation, 2, { ...running, status: "stopping", tail: ["  Local: http://127.0.0.1:5173/"], size: 52 }),
    changed(generation, 3, { ...running, status: "completed", exitCode: 0, signal: 2, endedAt: at, size: 60 }),
    removed(generation, 4, running.id),
  ];
}
