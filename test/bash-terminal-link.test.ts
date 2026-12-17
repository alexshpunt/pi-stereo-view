import { describe, expect, it } from "vitest";
import { RpcPreviewHistory, type ToolRow } from "../src/rpc-preview-history.ts";
import { toolCallHeader } from "../src/rpc-tool-specialties.ts";
// @ts-expect-error The mod runs in the native JavaScript host.
import { bashTerminalAddress } from "../herdr/mods/stereo-view/bash-terminal-link.js";

describe("bash terminal link", () => {
  it("carries partial and settled bash details through the history projection", () => {
    const history = new RpcPreviewHistory();
    const assistant = { role: "assistant", content: [{ type: "toolCall", id: "call", name: "bash", arguments: { command: "sleep 10" } }] };
    history.receive({ type: "message_end", message: assistant });
    history.receive({ type: "tool_execution_start", toolCallId: "call", toolName: "bash" });
    history.receive({ type: "tool_execution_update", toolCallId: "call", toolName: "bash",
      partialResult: { details: { herdrTerminal: "machine/t123" } } });
    expect(toolCallHeader(history.rows().at(-1) as ToolRow).herdrTerminal).toBe("machine/t123");
    history.receive({ type: "message_end", message: { role: "toolResult", toolCallId: "call", isError: false,
      content: [], details: { herdrTerminal: "machine/t123" } } });
    expect(toolCallHeader(history.rows().at(-1) as ToolRow).herdrTerminal).toBe("machine/t123");
  });

  it("resolves a Core-local terminal id within the pane's machine", () => {
    const row = { kind: "tool", name: "bash", herdrTerminal: "t123" };
    const terminals = [{ address: "other/t123", state: "live" }, { address: "machine/t123", state: "live" }];
    expect(bashTerminalAddress(row, terminals, "machine")).toBe("machine/t123");
    expect(bashTerminalAddress(row, terminals, "missing")).toBeUndefined();
    expect(bashTerminalAddress(row, [{ address: "t123", state: "live" }], "")).toBe("t123");
    expect(bashTerminalAddress(row, [{ address: "machine/t123", state: "finished" }], "machine")).toBeUndefined();
  });

  it("only offers an exact live App terminal match", () => {
    const row = { kind: "tool", name: "bash", herdrTerminal: "machine/t123" };
    expect(bashTerminalAddress(row, [{ address: "machine/t123", state: "live" }])).toBe("machine/t123");
    expect(bashTerminalAddress(row, [{ address: "machine/t123", state: "live" }], "another-machine")).toBe("machine/t123");
    expect(bashTerminalAddress(row, [])).toBeUndefined();
    expect(bashTerminalAddress(row, [{ address: "machine/t123", state: "finished" }])).toBeUndefined();
    expect(bashTerminalAddress(row, [{ address: "other/t123", state: "live" }])).toBeUndefined();
    expect(bashTerminalAddress({ ...row, name: "read" }, [{ address: "machine/t123", state: "live" }])).toBeUndefined();
  });
});
