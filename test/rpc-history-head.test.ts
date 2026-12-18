import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { parseHistoryHead, startupHistoryProof, verifyStartupHistory } from "../src/rpc-history-head.ts";
import { sessionBoundary } from "../src/rpc-pane-checkpoint.ts";

const header = { type: "session", id: "session" };
const root = { type: "message", id: "root", parentId: null };
const custom = { type: "custom", id: "note", parentId: "root", data: { ready: true } };
const next = { ...custom, id: "later", parentId: "note" };
const jsonl = (...entries: object[]) => entries.map(entry => JSON.stringify(entry) + "\n").join("");
let dir: string;
let file: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "stereo-history-head-"));
  file = join(dir, "session.jsonl");
});
afterEach(async () => rm(dir, { recursive: true, force: true }));

it("proves exact saved custom startup appends with a metadata-only packet", async () => {
  await writeFile(file, jsonl(header, root));
  const base = sessionBoundary(file);
  await writeFile(file, jsonl(header, root, custom, next));
  const head = {
    version: 1, sequence: 1, phase: "requested", sessionId: "session", leafId: next.id, boundary: sessionBoundary(file),
    proof: startupHistoryProof(root.id, next.id, id => id === next.id ? next : id === custom.id ? custom : root),
  } as const;
  expect(head.proof?.count).toBe(2);
  expect(JSON.stringify(head)).not.toContain('"ready"');
  expect(parseHistoryHead(JSON.stringify(head))).toEqual(head);
  expect(await verifyStartupHistory(file, base, root.id, head)).toBe(true);

  await writeFile(file, jsonl(header, root, { ...custom, data: { ready: null } }, next));
  expect(await verifyStartupHistory(file, base, root.id, head)).toBe(false);
});

it("accepts only unchanged Pi selection metadata appended on reopening an empty session", async () => {
  const model = { type: "model_change", id: "model", parentId: null, provider: "fixture-provider", modelId: "fixture-model" };
  const thinking = { type: "thinking_level_change", id: "think", parentId: model.id, thinkingLevel: "high" };
  const modelAgain = { ...model, id: "model-again", parentId: thinking.id };
  const thinkingAgain = { ...thinking, id: "think-again", parentId: modelAgain.id };
  const selection = { model: { provider: "fixture-provider", id: "fixture-model" }, stagedModel: "fixture-provider/fixture-model", thinking: "high" };
  await writeFile(file, jsonl(header, model, thinking));
  const base = sessionBoundary(file);
  const check = async (suffix: object[]) => {
    await writeFile(file, jsonl(header, model, thinking, ...suffix));
    const entries = [model, thinking, ...suffix] as (typeof model | typeof thinking)[];
    const leaf = entries.at(-1)!;
    const head = { version: 1, sequence: 1, phase: "requested", sessionId: "session", leafId: leaf.id,
      boundary: sessionBoundary(file), proof: startupHistoryProof(thinking.id, leaf.id, id => entries.find(entry => entry.id === id)) } as const;
    return verifyStartupHistory(file, base, thinking.id, head, false, selection);
  };
  expect(await check([modelAgain, thinkingAgain])).toBe(true);
  expect(await check([{ ...modelAgain, provider: "other" }, thinkingAgain])).toBe(false);
  expect(await check([{ ...modelAgain, modelId: "other" }, thinkingAgain])).toBe(false);
  expect(await check([{ ...modelAgain, provider: "fixture-provider/fixture", modelId: "model" }, thinkingAgain])).toBe(false);
  expect(await check([modelAgain, { ...thinkingAgain, thinkingLevel: "low" }])).toBe(false);
  const changed = { ...modelAgain, provider: "other" };
  const reverted = { ...modelAgain, id: "reverted", parentId: changed.id };
  expect(await check([changed, reverted, { ...thinkingAgain, parentId: reverted.id }])).toBe(false);
  expect(await check([modelAgain, { ...thinkingAgain, type: "message" }])).toBe(false);
});

it("rejects ambiguous staged model keys even when the appended record matches the reopened model", async () => {
  const staged = { provider: "fixture", id: "vendor/model" };
  const reopened = { provider: "fixture/vendor", id: "model" };
  const key = `${staged.provider}/${staged.id}`;
  expect(`${reopened.provider}/${reopened.id}`).toBe(key);
  const baseModel = { type: "model_change", id: "model", parentId: null, provider: staged.provider, modelId: staged.id };
  const appended = { type: "model_change", id: "next", parentId: baseModel.id, provider: reopened.provider, modelId: reopened.id };
  await writeFile(file, jsonl(header, baseModel));
  const base = sessionBoundary(file);
  const selection = { model: reopened, thinking: "high", stagedModel: key };
  const unchanged = { version: 1, sequence: 1, phase: "requested", sessionId: "session", leafId: baseModel.id,
    boundary: base, proof: startupHistoryProof(baseModel.id, baseModel.id, () => baseModel) } as const;
  expect(await verifyStartupHistory(file, base, baseModel.id, unchanged, false, selection)).toBe(true);
  const customEntry = { type: "custom", id: "custom", parentId: baseModel.id };
  await writeFile(file, jsonl(header, baseModel, customEntry));
  const customHead = { ...unchanged, leafId: customEntry.id, boundary: sessionBoundary(file),
    proof: startupHistoryProof(baseModel.id, customEntry.id, id => id === customEntry.id ? customEntry : baseModel) };
  expect(await verifyStartupHistory(file, base, baseModel.id, customHead, false, selection)).toBe(true);
  await writeFile(file, jsonl(header, baseModel, appended));
  const head = { version: 1, sequence: 1, phase: "requested", sessionId: "session", leafId: appended.id,
    boundary: sessionBoundary(file), proof: startupHistoryProof(baseModel.id, appended.id, id => id === appended.id ? appended : baseModel) } as const;
  expect(await verifyStartupHistory(file, base, baseModel.id, head, false,
    selection)).toBe(false);
  expect(await verifyStartupHistory(file, base, baseModel.id, head, true, selection)).toBe(true);
});

it("accepts the model, reasoning level and name Pi saves at start only for a headless pane", async () => {
  await writeFile(file, jsonl(header, root));
  const base = sessionBoundary(file);
  const model = { type: "model_change", id: "model", parentId: root.id, modelId: "fixture" };
  const thinking = { type: "thinking_level_change", id: "think", parentId: "model", thinkingLevel: "off" };
  const name = { type: "session_info", id: "name", parentId: "think", name: "helper" };
  await writeFile(file, jsonl(header, root, model, thinking, name));
  const entries: Record<string, object> = { root, model, think: thinking, name };
  const lookup = (id: string) => entries[id] as typeof root;
  const head = {
    version: 1, sequence: 1, phase: "requested", sessionId: "session", leafId: name.id, boundary: sessionBoundary(file),
    proof: startupHistoryProof(root.id, name.id, lookup, true),
  } as const;
  expect(head.proof?.count).toBe(3);
  expect(await verifyStartupHistory(file, base, root.id, head, true)).toBe(true);
  // A terminal switch still refuses session info and startup messages.
  expect(startupHistoryProof(root.id, name.id, lookup)).toBeNull();
  expect(startupHistoryProof(root.id, root.id, lookup, true)?.count).toBe(0);
  expect(startupHistoryProof(null, root.id, () => root)).toBeNull();
});

it("proves a headless pane's new session, whose first entries are Pi's own setup", async () => {
  await writeFile(file, jsonl(header));
  const base = sessionBoundary(file);
  const model = { type: "model_change", id: "model", parentId: null, modelId: "fixture" };
  const thinking = { type: "thinking_level_change", id: "think", parentId: "model", thinkingLevel: "off" };
  await writeFile(file, jsonl(header, model, thinking));
  const entries: Record<string, object> = { model, think: thinking };
  const head = {
    version: 1, sequence: 1, phase: "requested", sessionId: "session", leafId: thinking.id, boundary: sessionBoundary(file),
    proof: startupHistoryProof(null, thinking.id, id => entries[id] as typeof model, true),
  } as const;
  expect(head.proof?.count).toBe(2);
  expect(await verifyStartupHistory(file, base, null, head, true)).toBe(true);
});

it("proves a headless startup turn without accepting a different saved position", async () => {
  await writeFile(file, jsonl(header));
  const base = sessionBoundary(file);
  const model = { type: "model_change", id: "model", parentId: null };
  const system = { type: "message", id: "system", parentId: model.id, message: { role: "system", content: "x".repeat(200_000) } };
  const notice = { type: "custom_message", id: "notice", parentId: system.id, customType: "startup-notice" };
  const answer = { type: "message", id: "answer", parentId: notice.id, message: { role: "assistant", content: [] } };
  const entries = { model, system, notice, answer };
  const lookup = (id: string) => entries[id as keyof typeof entries];
  await writeFile(file, jsonl(header, model, system, notice, answer));
  const head = { version: 1, sequence: 1, phase: "requested", sessionId: "session", leafId: answer.id,
    boundary: sessionBoundary(file), proof: startupHistoryProof(null, answer.id, lookup, true) } as const;
  expect(head.proof?.count).toBe(4);
  expect(await verifyStartupHistory(file, base, null, head, true)).toBe(true);
  expect(await verifyStartupHistory(file, base, null, head)).toBe(false);
  expect(startupHistoryProof(null, answer.id, lookup)).toBeNull();
  await writeFile(file, jsonl(header, model, { ...system, message: { ...system.message, content: "y".repeat(200_000) } }, notice, answer));
  expect(await verifyStartupHistory(file, base, null, head, true)).toBe(false);
  await writeFile(file, jsonl(header, model, system, { ...notice, parentId: model.id }, answer));
  expect(await verifyStartupHistory(file, base, null, head, true)).toBe(false);
});

it("rejects an unpublished head, noncustom append, trailing bytes, unknown ancestor and a cycle", async () => {
  await writeFile(file, jsonl(header, root));
  const boundary = sessionBoundary(file);
  const head = {
    version: 1, sequence: 1, phase: "requested", sessionId: "session", leafId: custom.id, boundary,
    proof: startupHistoryProof(root.id, custom.id, () => custom),
  } as const;
  expect(await verifyStartupHistory(file, boundary, root.id, head)).toBe(false);
  expect(startupHistoryProof(root.id, custom.id, () => ({ ...custom, type: "compaction" }))).toBeNull();
  expect(startupHistoryProof(root.id, custom.id, () => ({ ...custom, parentId: null }))).toBeNull();
  expect(startupHistoryProof(root.id, custom.id, () => ({ ...custom, parentId: custom.id }))).toBeNull();
  await writeFile(file, jsonl(header, root, custom) + "\n");
  expect(await verifyStartupHistory(file, boundary, root.id, { ...head, boundary: sessionBoundary(file) })).toBe(false);
});

it("does not mistake the physical tail for Pi's active leaf", async () => {
  await writeFile(file, jsonl(header, root, custom));
  const boundary = sessionBoundary(file);
  const head = { version: 1, sequence: 1, phase: "requested", sessionId: "session", leafId: root.id, boundary,
    proof: startupHistoryProof(custom.id, root.id, () => root) } as const;
  expect(await verifyStartupHistory(file, boundary, custom.id, head)).toBe(false);
});

it("accepts an unchanged, verified position and rejects malformed status packets", async () => {
  await writeFile(file, jsonl(header, root));
  const boundary = sessionBoundary(file);
  const head = { version: 1, sequence: 1, phase: "requested", sessionId: "session", leafId: root.id, boundary,
    proof: startupHistoryProof(root.id, root.id, () => root) } as const;
  expect(await verifyStartupHistory(file, boundary, root.id, head)).toBe(true);
  expect(parseHistoryHead(JSON.stringify({ ...head, sequence: -1 }))).toBeNull();
  expect(parseHistoryHead(JSON.stringify({ ...head, proof: { ...head.proof, digest: "invalid" } }))).toBeNull();
});
