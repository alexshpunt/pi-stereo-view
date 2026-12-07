import { describe, expect, it } from "vitest";
import { routeRpcInput, type RpcCommand } from "../src/rpc-input.ts";
import { RpcDialogs } from "../src/rpc-dialogs.ts";

const commands: RpcCommand[] = [
  { name: "ask", source: "extension" }, { name: "skill:work", source: "skill" }, { name: "today", source: "prompt" },
];

describe("GUI v2 input", () => {
  it("routes commands without making their text a model prompt", () => {
    expect(routeRpcInput(" /ask details", commands)).toEqual({ type: "prompt", fields: { message: "/ask details" }, command: true });
    expect(routeRpcInput("/ask\n", commands)).toEqual({ type: "prompt", fields: { message: "/ask" }, command: true });
    expect(routeRpcInput("/ask\tfirst\nsecond", commands)).toEqual({ type: "prompt", fields: { message: "/ask first\nsecond" }, command: true });
    expect(routeRpcInput("/skill:work this", commands).type).toBe("prompt");
    expect(routeRpcInput("/today", commands).type).toBe("prompt");
    expect(routeRpcInput("/compact shorter", commands)).toEqual({ type: "compact", fields: { customInstructions: "shorter" } });
    expect(routeRpcInput("!! pwd", commands)).toEqual({ type: "bash", fields: { command: "pwd", excludeFromContext: true } });
    expect(() => routeRpcInput("/tree", commands)).toThrow(/TUI/);
    expect(() => routeRpcInput("/unknown", commands)).toThrow(/TUI/);
    expect(routeRpcInput("First line\n/unknown", commands)).toEqual({ type: "prompt", fields: { message: "First line\n/unknown" } });
  });
});

describe("GUI v2 extension dialogs", () => {
  it("retains queued dialogs until the writer answers or Pi ends them", () => {
    const queue = new RpcDialogs(() => {}, () => 10);
    queue.add({ id: "one", method: "select", title: "Pick", options: ["red", "blue"] });
    queue.add({ id: "two", method: "input", title: "Name", placeholder: "Your name" });
    expect(queue.current).toMatchObject({ id: "one", options: ["red", "blue"] });
    expect(() => queue.answer("two", { value: "Ada" })).toThrow();
    expect(() => queue.answer("one", { value: "green" })).toThrow();
    expect(queue.answer("one", { value: "blue" })).toEqual({ type: "extension_ui_response", id: "one", value: "blue" });
    expect(queue.current).toMatchObject({ id: "two", placeholder: "Your name" });
    expect(queue.answer("two", { value: "Ada" })).toMatchObject({ id: "two", value: "Ada" });
    expect(queue.current).toBeUndefined();
  });

  it("does not assign a reply to a Pi request that expired", () => {
    let now = 100;
    const queue = new RpcDialogs(() => {}, () => now);
    queue.add({ id: "expired", method: "confirm", timeout: 1 });
    queue.add({ id: "open", method: "editor", prefill: "a\nb" });
    now = 103;
    expect(() => queue.answer("expired", { confirmed: true })).toThrow();
    expect(queue.current).toMatchObject({ id: "open", prefill: "a\nb" });
    queue.close();
  });
});
