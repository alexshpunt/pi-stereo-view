import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hasTeleportContinuation, reconcileTeleport } from "../src/rpc-pane-teleport-plan.ts";
import type { Plan } from "../src/rpc-pane-shared-runtime.ts";
import { readTeleportRecord } from "../src/rpc-pane-teleport-record.ts";

let dir: string;
let source: string;
let target: string;
let operation: string;
let planFile: string;
let plan: Plan;
const id = "2eb4db1c-825b-4a43-92a1-90c0f120977e";

function session(file: string, cwd: string, entries: object[] = []) {
  writeFileSync(file, [{ type: "session", id: "session", cwd }, ...entries].map(entry => JSON.stringify(entry)).join("\n") + "\n");
}
function record(state: "prepared" | "committed" | "failed") {
  writeFileSync(operation, JSON.stringify({ version: 1, id, state,
    source: { cwd: dir, session: source }, target: { cwd: dir, session: target } }), { mode: 0o600 });
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "teleport-plan-"));
  source = join(dir, "source.jsonl"); target = join(dir, "target.jsonl");
  operation = join(dir, "operation.json"); planFile = join(dir, "plan.json");
  session(source, dir); session(target, dir); record("prepared");
  plan = { cwd: dir, sessionFile: source, sessionId: "session", args: ["--session", source], teleport: operation } as Plan;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("Teleport crash recovery", () => {
  it.each(["prepared", "failed", "committed"] as const)("chooses the durable %s side", async state => {
    record(state);
    const recovered = await reconcileTeleport(planFile, plan);
    const expected = state === "committed" ? target : source;
    expect(recovered.sessionFile).toBe(expected);
    expect(recovered.args).toEqual(["--session", expected]);
    expect(JSON.parse(readFileSync(planFile, "utf8")).sessionFile).toBe(expected);
    expect(readTeleportRecord(operation).state).toBe(state === "prepared" ? "failed" : state);
  });

  it.each(["prepared", "failed", "committed"] as const)("recovers the %s runtime selection", async state => {
    record(state);
    plan.entry = "/new/pi.js";
    plan.node = "/new/node";
    plan.teleportSourceLaunch = { entry: "/old/pi.js", node: "/old/node" };
    const recovered = await reconcileTeleport(planFile, plan);
    const expected = state === "committed" ? { entry: "/new/pi.js", node: "/new/node" }
      : { entry: "/old/pi.js", node: "/old/node" };
    expect(recovered).toMatchObject(expected);
    expect(JSON.parse(readFileSync(planFile, "utf8"))).toMatchObject(expected);
  });

  it("only resumes a matching continuation on the active branch", () => {
    record("committed");
    plan.sessionFile = target;
    const continuation = { type: "custom_message", id: "continued", parentId: "base",
      customType: "pi-agent-teleport-continuation", details: { brokerOperationId: id } };
    session(target, dir, [{ type: "message", id: "base", parentId: null }, continuation,
      { type: "message", id: "other-branch", parentId: "base" }]);
    expect(hasTeleportContinuation(plan)).toBe(false);
    session(target, dir, [{ type: "message", id: "base", parentId: null }, continuation,
      { type: "message", id: "next", parentId: "continued" }]);
    expect(hasTeleportContinuation(plan)).toBe(true);
    record("failed");
    expect(hasTeleportContinuation(plan)).toBe(false);
  });
});
