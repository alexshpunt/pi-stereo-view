import { describe, expect, it } from "vitest";
import { parseStartupContext, startupContext } from "../src/rpc-startup-context.ts";

const session = "session-1";
const request = "4a34bdb1-1701-4bf1-969e-770107aaa100";

describe("loaded context snapshot", () => {
  it("exposes only the base name and loaded UTF-8 byte count", () => {
    const result = startupContext(session, request, { contextFiles: [
      { path: "/private/project/AGENTS.md", content: "héllo" },
    ] });
    expect(result).toEqual({ version: 1, sessionId: session, request, available: true, complete: true,
      entries: [{ name: "AGENTS.md", bytes: 6 }] });
    expect(JSON.stringify(result)).not.toContain("/private/project");
    expect(JSON.stringify(result)).not.toContain("héllo");
    expect(parseStartupContext(JSON.stringify(result))).toEqual(result);
  });

  it("distinguishes unavailable sources from a known empty set", () => {
    expect(startupContext(session, request, undefined)).toEqual({ version: 1, sessionId: session, request, available: false });
    expect(startupContext(session, request, { contextFiles: [] })).toEqual({ version: 1, sessionId: session, request,
      available: true, complete: true, entries: [] });
  });

  it("marks omitted invalid or excess entries as incomplete", () => {
    const files = Array.from({ length: 300 }, (_, i) => ({ path: `/p/${i}.md`, content: "x" }));
    files[0] = { path: "/p/unsafe\nname", content: "x" };
    const result = startupContext(session, request, { contextFiles: files });
    expect(result.available).toBe(true);
    if (!result.available) throw new Error("Expected available context");
    expect(result.complete).toBe(false);
    expect(result.entries.length).toBeLessThan(files.length);
  });

  it("rejects malformed, excessive or path-bearing wire records", () => {
    const invalid = { version: 1, sessionId: session, request, available: true, complete: true,
      entries: [{ name: "/private/AGENTS.md", bytes: 1 }] };
    expect(parseStartupContext(JSON.stringify(invalid))).toBeNull();
    expect(parseStartupContext("{" )).toBeNull();
    expect(parseStartupContext("x".repeat(65537))).toBeNull();
    expect(parseStartupContext(JSON.stringify({ ...invalid, request: "not-a-uuid" }))).toBeNull();
  });
});
