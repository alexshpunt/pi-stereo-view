import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { strict as assert } from "node:assert";
import { test } from "vitest";

// Exercise the decision used by cancelStartup without starting a fake Pi or Core.
const source = readFileSync(new URL("../src/rpc-pane-supervisor.mjs", import.meta.url), "utf8");
const start = source.indexOf("function sameStartupRoute(");
const end = source.indexOf("\nfunction startupCore(", start);
assert.ok(start >= 0 && end > start);
const decision = source.slice(start, end);
const descriptor = { owner: 100, session: "12345678-1234-4234-8234-123456789abc" };
const oldRoute = { version: 1, owner: 90, pid: 91, session: descriptor.session, socket: "/tmp/pi-rpc-preview-Abc123/s" };

function accepts(raw: unknown, child: { pid: number } | undefined): boolean {
  const sameStartupRoute = runInNewContext(`${decision}\nsameStartupRoute`, { child, directory: "/tmp/pi-rpc-preview-Def456", join });
  return sameStartupRoute({ labels: { "herdr.rpc": raw } }, descriptor);
}

test("a valid previous-root route does not block the fresh startup before its child exists", () => {
  assert.equal(accepts(JSON.stringify(oldRoute), undefined), true);
  assert.equal(accepts(JSON.stringify(oldRoute), { pid: 101 }), true);
});

test("only a structurally valid old-owner route may be ignored", () => {
  const invalid = [
    "not json", "null", "[]", "{}", " ", null, 42,
    ...[undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "90"].map(owner => JSON.stringify({ ...oldRoute, owner })),
    ...[undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, 90].map(pid => JSON.stringify({ ...oldRoute, pid })),
    ...[undefined, 0, 2, "1"].map(version => JSON.stringify({ ...oldRoute, version })),
    ...["", "not-a-uuid", "12345678-1234-4234-8234-123456789abC", `${descriptor.session}\n`].map(session => JSON.stringify({ ...oldRoute, session })),
    ...["", "/tmp/pi-rpc-preview-Abc12/s", "/tmp/pi-rpc-preview-Abc123/e", "/tmp/pi-rpc-preview-abc12_/s", `${oldRoute.socket}\n`].map(socket => JSON.stringify({ ...oldRoute, socket })),
  ];
  for (const raw of invalid) assert.equal(accepts(raw, undefined), false, String(raw));
});

test("an absent route remains pre-route; a current route must match the child and startup", () => {
  assert.equal(accepts(undefined, undefined), true);
  assert.equal(accepts("", undefined), true);
  const current = { ...oldRoute, owner: descriptor.owner, pid: 101, socket: "/tmp/pi-rpc-preview-Def456/s" };
  assert.equal(accepts(JSON.stringify(current), { pid: 101 }), true);
  assert.equal(accepts(JSON.stringify(current), undefined), false);
  for (const changed of [
    { ...current, session: "other" }, { ...current, session: "abcdefab-cdef-4abc-8def-abcdefabcdef" },
    { ...current, socket: oldRoute.socket }, { ...current, pid: 102 },
    { ...current, version: 2 }, { ...current, version: undefined }, { ...current, pid: descriptor.owner },
  ]) assert.equal(accepts(JSON.stringify(changed), { pid: 101 }), false);
});
