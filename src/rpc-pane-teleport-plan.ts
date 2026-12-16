import { randomUUID } from "node:crypto";
import { closeSync, constants, fsyncSync, lstatSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { savedSessionPosition } from "./rpc-pane-checkpoint.ts";
import { readTeleportRecord, writeTeleportRecord, type TeleportLocation } from "./rpc-pane-teleport-record.ts";
import type { Plan } from "./rpc-pane-shared-runtime.ts";
/** Replace a plan atomically and durably; recovery uses it as the operation's stable pointer. */
export function savePlan(file: string, plan: Plan): void {
  const directory = dirname(file);
  const temporary = join(directory, `.plan-${randomUUID()}.tmp`);
  let renamed = false;
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try { writeFileSync(fd, JSON.stringify(plan)); fsyncSync(fd); }
    finally { closeSync(fd); }
    renameSync(temporary, file);
    renamed = true;
    const dir = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(dir); } finally { closeSync(dir); }
  } finally {
    if (!renamed) rmSync(temporary, { force: true });
  }
}

function sessionHeader(file: string): { id: string; cwd: string } {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const bytes = Buffer.alloc(64 * 1024);
    const size = readSync(fd, bytes, 0, bytes.length, 0);
    const end = bytes.indexOf(10, 0);
    if (end < 0 || end >= size) throw new Error("Invalid teleport session header.");
    const value: unknown = JSON.parse(bytes.subarray(0, end).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid teleport session header.");
    const header = value as Record<string, unknown>;
    if (header.type !== "session" || typeof header.id !== "string" || typeof header.cwd !== "string") {
      throw new Error("Invalid teleport session header.");
    }
    return { id: header.id, cwd: header.cwd };
  } finally { closeSync(fd); }
}

export function validateLocation(location: TeleportLocation, sessionId: string): void {
  if (realpathSync(location.cwd) !== location.cwd || !lstatSync(location.cwd).isDirectory() ||
      realpathSync(location.session) !== location.session || !lstatSync(location.session).isFile()) {
    throw new Error("Teleport destination is not a canonical directory and session.");
  }
  const header = sessionHeader(location.session);
  if (header.id !== sessionId || header.cwd !== location.cwd) throw new Error("Teleport destination session identity does not match.");
}

export function sessionArgs(args: string[], oldFile: string, newFile: string): string[] {
  if (args[0] !== "--session" || args[1] !== oldFile) throw new Error("The pane launch does not identify its saved session.");
  return [args[0], newFile, ...args.slice(2)];
}

export function selectionArgs(args: string[], selection: { model: string; thinking: string }): string[] {
  const slash = selection.model.indexOf("/");
  if (slash < 1 || slash === selection.model.length - 1 || !selection.thinking) throw new Error("Pi has no current model selection.");
  const suffix = args.length >= 6 && args.at(-6) === "--provider" && args.at(-4) === "--model" && args.at(-2) === "--thinking" ? 6 : 0;
  return [...args.slice(0, args.length - suffix), "--provider", selection.model.slice(0, slash),
    "--model", selection.model.slice(slash + 1), "--thinking", selection.thinking];
}

export async function planAt(plan: Plan, location: TeleportLocation): Promise<Plan> {
  validateLocation(location, plan.sessionId);
  const position = await savedSessionPosition(location.session);
  return { ...plan, ...position, cwd: location.cwd, sessionFile: location.session,
    args: sessionArgs(plan.args, plan.sessionFile, location.session),
    ...(plan.resumeArgs ? { resumeArgs: sessionArgs(plan.resumeArgs, plan.sessionFile, location.session) } : {}) };
}

export function hasTeleportContinuation(plan: Plan): boolean {
  if (!plan.teleport) return true;
  const operation = readTeleportRecord(plan.teleport);
  const customType = operation.state === "committed" ? "pi-agent-teleport-continuation" : "pi-agent-teleport-failure";
  const text = readFileSync(plan.sessionFile, "utf8");
  if (!text.endsWith("\n")) throw new Error("Teleport recovery session is incomplete.");
  const lines = text.slice(0, -1).split("\n");
  const header: unknown = JSON.parse(lines.shift() ?? "");
  if (!header || typeof header !== "object" || !("type" in header) || header.type !== "session" ||
      !("id" in header) || header.id !== plan.sessionId) throw new Error("Teleport recovery session identity changed.");
  const entries = new Map<string, { parentId: string | null; type?: unknown; customType?: unknown; details?: unknown }>();
  let leaf: string | null = null;
  for (const line of lines) {
    const value: unknown = JSON.parse(line);
    if (!value || typeof value !== "object" || !("id" in value) || typeof value.id !== "string" || !value.id || entries.has(value.id) ||
        !("parentId" in value) || (value.parentId !== null && (typeof value.parentId !== "string" || !entries.has(value.parentId)))) {
      throw new Error("Teleport recovery session has an invalid branch.");
    }
    entries.set(value.id, value as { parentId: string | null; type?: unknown; customType?: unknown; details?: unknown });
    leaf = value.id;
  }
  while (leaf !== null) {
    const entry = entries.get(leaf)!;
    if (entry.type === "custom_message" && entry.customType === customType && entry.details && typeof entry.details === "object" &&
        "brokerOperationId" in entry.details && entry.details.brokerOperationId === operation.id) return true;
    leaf = entry.parentId;
  }
  return false;
}

/** A crash chooses the target only when the durable operation says it committed. */
export async function reconcileTeleport(file: string, plan: Plan): Promise<Plan> {
  if (!plan.teleport) return plan;
  const record = readTeleportRecord(plan.teleport);
  const matches = (location: TeleportLocation) => location.cwd === plan.cwd && location.session === plan.sessionFile;
  if (!matches(record.source) && !matches(record.target)) throw new Error("Teleport recovery does not match the saved pane.");
  const destination = record.state === "committed" ? record.target : record.source;
  if (record.state === "prepared") writeTeleportRecord(plan.teleport, { ...record, state: "failed", error: "The move was interrupted before it committed." });
  const recovered = { ...await planAt(plan, destination),
    ...(record.state !== "committed" ? plan.teleportSourceLaunch : undefined) };
  savePlan(file, recovered);
  return recovered;
}

