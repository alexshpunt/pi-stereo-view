import { expect, test } from "vitest";
// @ts-expect-error The mod is plain JavaScript.
import { HistoryText } from "../herdr/mods/stereo-view/rpc-history-text.js";

type Row = { id: string; kind: string; text: string; textVersion: number; truncated: boolean; streaming: boolean };
function harness() {
  const requests: { version: number; resolve: (value: object) => void; reject: (error: Error) => void }[] = [];
  const errors: string[] = [];
  let current = true;
  const loader = new HistoryText({
    request: ({ version }: { version: number }) => new Promise((resolve, reject) => requests.push({ version, resolve, reject })),
    serialize: (run: () => Promise<string>) => run(), isCurrent: () => current,
    changed: () => {}, failed: (message: string) => errors.push(message), key: (row: Row) => row.id,
  });
  const row = (version: number, text: string, streaming = true): Row => ({ id: "thought", kind: "reasoning", text, textVersion: version, truncated: true, streaming });
  const finish = async (version: number, text: string) => {
    const request = requests.shift()!;
    expect(request.version).toBe(version);
    request.resolve({ text, total: text.length, version });
    await new Promise(resolve => setTimeout(resolve, 0));
  };
  return { loader, row, requests, errors, finish, close: () => { current = false; } };
}

test("keeps the previous streaming snapshot until the exact new version arrives, including rewrites and shrink", async () => {
  const h = harness();
  const first = h.row(1, "common…");
  h.loader.rows([first]);
  await h.finish(1, "common original long text");
  expect(h.loader.rows([first])[0].text).toBe("common original long text");

  const second = h.row(2, "common…");
  const pending = h.loader.rows([second])[0];
  expect(pending.text).toBe("common original long text");
  expect(pending.textVersion).toBe(1);
  await h.finish(2, "common rewritten");
  expect(h.loader.rows([second])[0].text).toBe("common rewritten");
  expect(h.loader.rows([second])[0].textVersion).toBe(2);

  const complete = { ...h.row(3, "short", false), truncated: false };
  expect(h.loader.rows([complete])[0]).toEqual(complete);
});

test("drops stale responses and exposes the current excerpt on an actual request failure", async () => {
  const h = harness();
  const first = h.row(1, "prefix…");
  h.loader.rows([first]);
  await h.finish(1, "prefix old full text");
  const second = h.row(2, "prefix…");
  h.loader.rows([second]);
  const third = h.row(3, "prefix…");
  expect(h.loader.rows([third])[0].text).toBe("prefix old full text");
  await h.finish(2, "prefix stale");
  expect(h.loader.rows([third])[0].text).toBe("prefix old full text");
  h.requests.shift()!.reject(new Error("offline"));
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(h.errors).toHaveLength(1);
  expect(h.loader.rows([third])[0]).toEqual(third);
  h.close();
});

test("keeps the previous streaming snapshot when the broker has already advanced", async () => {
  const h = harness();
  const first = h.row(1, "prefix…");
  h.loader.rows([first]);
  await h.finish(1, "prefix old full text");

  const second = h.row(2, "prefix…");
  expect(h.loader.rows([second])[0].text).toBe("prefix old full text");
  h.requests.shift()!.resolve({ error: "changed", code: "changed" });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(h.loader.rows([second])[0].text).toBe("prefix old full text");
  expect(h.errors).toHaveLength(0);

  const third = h.row(3, "prefix…");
  expect(h.loader.rows([third])[0].text).toBe("prefix old full text");
  await h.finish(3, "prefix latest full text");
  expect(h.loader.rows([third])[0].text).toBe("prefix latest full text");
});

test("does not reuse a snapshot for a different row or after it leaves the history", async () => {
  const h = harness();
  const first = h.row(1, "prefix…");
  h.loader.rows([first]);
  await h.finish(1, "prefix full text");
  const other = { ...h.row(2, "different…"), id: "other" };
  expect(h.loader.rows([other])[0]).toEqual(other);
  h.loader.rows([]);
  const returned = h.row(3, "prefix…");
  expect(h.loader.rows([returned])[0]).toEqual(returned);
  h.close();
});
