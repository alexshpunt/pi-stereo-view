import { describe, expect, it } from "vitest";
import { modelPage, modelSnapshot } from "../src/rpc-model-catalogue.ts";

const alpha = { provider: "one", id: "same", name: "Alpha" };
const beta = { provider: "two", id: "same", name: "Beta" };
const snapshot = (scoped: { model: typeof alpha }[], settings: unknown = {}, argv: string[] = [], models = [alpha, beta]) =>
  modelSnapshot("session", scoped, settings, argv, () => models);

describe("effective model catalogue", () => {
  it("distinguishes all models, scoped models and configured empty scopes", () => {
    expect(modelPage(snapshot([]), 0).models.map(model => model.id)).toEqual(["one/same", "two/same"]);
    expect(modelPage(snapshot([{ model: beta }]), 0)).toMatchObject({ scope: "scoped", models: [{ id: "two/same", provider: "two", modelId: "same" }] });
    expect(modelPage(snapshot([], { enabledModels: ["nothing"] }), 0)).toMatchObject({ scope: "scoped", models: [], nextCursor: null });
    expect(modelPage(snapshot([], {}, ["--models", "nothing"]), 0)).toMatchObject({ scope: "scoped", models: [], nextCursor: null });
    expect(() => modelSnapshot("session", undefined, {}, [], () => [])).toThrow();
  });

  it("pages a large catalogue without truncation and fences changes", () => {
    const models = Array.from({ length: 3000 }, (_, i) => ({ provider: "provider", id: `model-${i}`, name: "long name ".repeat(10) }));
    const source = snapshot([], {}, [], models);
    const pages = [];
    let cursor = 0;
    do {
      const page = modelPage(source, cursor, cursor ? source.generation : undefined);
      expect(Buffer.byteLength(JSON.stringify({ type: "response", result: page }))).toBeLessThan(1024 * 1024);
      pages.push(...page.models);
      if (page.nextCursor === null) break;
      expect(page.nextCursor).toBeGreaterThan(cursor);
      cursor = page.nextCursor;
    } while (true);
    expect(pages.map(model => model.modelId)).toEqual(models.map(model => model.id));
    const changed = snapshot([], {}, [], models.slice(1));
    expect(() => modelPage(changed, cursor, source.generation)).toThrow();
    expect(() => modelPage(source, 1)).toThrow();
  });

  it("rejects ambiguous identities and oversized entries, rather than dropping them", () => {
    expect(modelPage(snapshot([{ model: alpha }, { model: alpha }]), 0).models).toHaveLength(1);
    expect(() => snapshot([], {}, [], [{ provider: "a/b", id: "c", name: "A" }, { provider: "a", id: "b/c", name: "B" }])).toThrow();
    const oversized = snapshot([], {}, [], [{ provider: "p", id: "i", name: "x".repeat(50 * 1024) }]);
    expect(() => modelPage(oversized, 0)).toThrow();
  });
});
