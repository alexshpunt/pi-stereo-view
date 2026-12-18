import { test } from "node:test";
import assert from "node:assert/strict";
import { verifyTuiRelease } from "./verify-tui-release.mjs";

const sha = "a".repeat(40);
const good = { id: 21, run_attempt: 1, name: "tui", status: "completed", conclusion: "success" };
const push = { id: 12, event: "push", head_sha: sha, run_attempt: 1, status: "completed" };

function fixture(runs, jobs, status = 200) {
  const requests = [];
  const fetchImpl = async url => {
    requests.push(new URL(url));
    const body = url.includes("/workflows/") ? { workflow_runs: runs } : { jobs };
    return { ok: status === 200, status, json: async () => body };
  };
  return { requests, verify: () => verifyTuiRelease({ repository: "owner/repo", sha, token: "fixture", fetchImpl }) };
}

test("a successful TUI job permits a release even when GUI fails", async () => {
  const f = fixture([push], [good, { name: "gui", run_attempt: 1, status: "completed", conclusion: "failure" }]);
  assert.deepEqual(await f.verify(), { runId: 12, sha });
  assert.equal(f.requests[0].searchParams.get("head_sha"), sha);
  assert.equal(f.requests[0].searchParams.get("event"), "push");
  assert.equal(f.requests[1].searchParams.get("filter"), "all");
});

test("failed, pending, skipped or missing TUI jobs block release", async () => {
  for (const jobs of [
    [{ ...good, conclusion: "failure" }],
    [{ ...good, status: "in_progress", conclusion: null }],
    [{ ...good, conclusion: "skipped" }],
    [], [good, { ...good, id: 22, status: "queued", conclusion: null }],
  ]) await assert.rejects(fixture([push], jobs).verify());
});

test("a GUI-only rerun retains the earlier TUI result", async () => {
  const inProgress = { ...push, run_attempt: 2, status: "in_progress" };
  const partialGui = { id: 22, run_attempt: 2, name: "gui", status: "completed", conclusion: "failure" };
  await assert.rejects(fixture([inProgress], [{ ...good, run_attempt: 1 }, partialGui]).verify());
  await assert.rejects(fixture([push], [good, partialGui]).verify());
  await assert.rejects(fixture([{ ...inProgress, status: "completed" }], [{ ...good, run_attempt: 1 }]).verify());
  await assert.rejects(fixture([inProgress], [{ ...good, run_attempt: 1 }, { ...good, id: 23, run_attempt: 2, status: "queued", conclusion: null }]).verify());
  assert.deepEqual(await fixture([inProgress], [{ ...good, run_attempt: 1 }, { ...good, id: 23, run_attempt: 2 }]).verify(), { runId: 12, sha });
  const run = { ...push, run_attempt: 2 };
  const gui = { id: 22, run_attempt: 2, name: "gui", status: "in_progress", conclusion: null };
  assert.deepEqual(await fixture([run], [{ ...good, run_attempt: 1 }, gui]).verify(), { runId: 12, sha });
  await assert.rejects(fixture([run], [{ ...good, run_attempt: 1 }]).verify());
});

test("missing runs, other commits and pull request runs do not qualify", async () => {
  for (const runs of [[], [{ ...push, head_sha: "b".repeat(40) }], [{ ...push, event: "pull_request" }]]) {
    await assert.rejects(fixture(runs, [good]).verify());
  }
});

test("a newer pending run is not bypassed by an older successful run", async () => {
  const f = fixture([push, { ...push, id: 13 }], []);
  await assert.rejects(f.verify());
  assert.match(f.requests[1].pathname, /\/runs\/13\/jobs$/);
});

test("API errors fail closed", async () => {
  await assert.rejects(fixture([push], [good], 403).verify());
});
