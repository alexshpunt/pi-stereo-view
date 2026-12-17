import { expect, it } from "vitest";
import { startupCatalogue } from "../src/rpc-startup-catalogue.ts";

it("exposes only bounded skill and prompt slash commands, not extension commands", () => {
  expect(startupCatalogue([
    { name: "skill:review", source: "skill", description: "Review" },
    { name: "draft", source: "prompt" },
    { name: "internal", source: "extension", description: "private" },
  ])).toEqual({ complete: true, entries: [
    { name: "skill:review", source: "skill", description: "Review" },
    { name: "draft", source: "prompt" },
  ] });
});

it("marks truncated catalogues as incomplete", () => {
  const result = startupCatalogue(Array.from({ length: 300 }, (_, i) => ({ name: `skill:${i}`, source: "skill" })));
  expect(result.complete).toBe(false);
  expect(result.entries.length).toBeLessThan(300);
});
