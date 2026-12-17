import { describe, expect, it } from "vitest";
import { parseStartupState, startupState } from "../src/rpc-startup-state.ts";

describe("startup state", () => {
  it("projects only the effective startup setting and resolved model scope", () => {
    const settings = { quietStartup: "header", secret: "not projected" };
    const state = startupState("session", settings, [
      { model: { provider: "a", id: "one" }, thinkingLevel: "high" },
      { model: { provider: "b", id: "two" } },
    ]);
    expect(state).toEqual({ version: 1, sessionId: "session", quiet: "header", scope: [
      { provider: "a", id: "one", thinking: "high" }, { provider: "b", id: "two" },
    ], configured: { complete: false, entries: [] } });
    expect(parseStartupState(JSON.stringify(state))).toEqual(state);
  });

  it("keeps unavailable settings distinct from an empty scope", () => {
    expect(startupState("session", undefined, undefined)).toEqual({ version: 1, sessionId: "session" });
    expect(startupState("session", { quietStartup: false }, [], false)).toEqual({ version: 1, sessionId: "session", quiet: false, scope: [], configured: { complete: true, entries: [] } });
  });

  it("projects configured package and extension names without raw sources", () => {
    const settings = { packages: ["npm:@team/example@1.2.3", { source: "https://user:pass@example.org/team/repo.git?token=hidden#main" }, "/private/user/work/local-package"],
      extensions: ["~/private/first.ts", "-builtin:example"] };
    const state = startupState("session", settings, [], false);
    expect(state.configured).toEqual({ complete: true, entries: [
      "package: @team/example", "package: repo", "package: local-package", "extension: first.ts", "extension: disabled example",
    ] });
    const wire = JSON.stringify(state);
    for (const value of ["user:pass", "token=hidden", "/private/", "example.org", "1.2.3"]) expect(wire).not.toContain(value);
    expect(parseStartupState(wire)).toEqual(state);
  });

  it("does not claim complete configured lists for trusted or unknown projects", () => {
    const settings = { packages: ["npm:example"], extensions: [] };
    expect(startupState("session", settings, [], true).configured?.complete).toBe(false);
    expect(startupState("session", settings, []).configured?.complete).toBe(false);
    expect(startupState("session", settings, [], false).configured?.complete).toBe(true);
  });

  it("marks excluded unsafe and excessive entries incomplete without exposing them", () => {
    const settings = { packages: ["/private/secrets", "https://example.org/", "npm:bad%20name", ...Array.from({ length: 140 }, (_, i) => `npm:item-${i}`)],
      extensions: ["/private/ghp_AbCdEfGhIjKlMnOpQrStUvWxYz", "/private/.env"] };
    const state = startupState("session", settings, [], false);
    expect(state.configured?.complete).toBe(false);
    expect(state.configured?.entries.length).toBe(128);
    expect(JSON.stringify(state)).not.toContain("ghp_");
    expect(JSON.stringify(state)).not.toContain("/private/");
    expect(parseStartupState(JSON.stringify(state))).toEqual(state);
  });

  it("keeps unavailable configured settings distinct from an empty list", () => {
    expect(startupState("session", undefined, [], false).configured).toBeUndefined();
    expect(startupState("session", { packages: "invalid" }, [], false).configured).toBeUndefined();
    expect(startupState("session", { packages: [], extensions: [] }, [], false).configured).toEqual({ complete: true, entries: [] });
  });

  it("rejects invalid configured wire records", () => {
    for (const configured of [
      { complete: true, entries: ["/private/extension.ts"] },
      { complete: true, entries: ["package: token-value"] },
      { complete: "yes", entries: [] },
      { complete: true, entries: Array.from({ length: 129 }, () => "package: item") },
    ]) expect(parseStartupState(JSON.stringify({ version: 1, sessionId: "session", configured }))).toBeNull();
  });

  it("rejects malformed, oversized and unknown-version status records", () => {
    expect(parseStartupState('{')).toBeNull();
    expect(parseStartupState(JSON.stringify({ version: 2, sessionId: "session" }))).toBeNull();
    expect(parseStartupState(JSON.stringify({ version: 1, sessionId: "session", quiet: "invalid" }))).toBeNull();
    expect(parseStartupState(JSON.stringify({ version: 1, sessionId: "session", scope: [{ provider: 1, id: "m" }] }))).toBeNull();
    expect(parseStartupState("x".repeat(65537))).toBeNull();
  });
});
