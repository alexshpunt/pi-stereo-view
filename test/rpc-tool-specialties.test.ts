import { describe, expect, it } from "vitest";
import { codemodeOutput, nestedHeaders, terminalPayload, toolCallHeader, type SpecializedPart } from "../src/rpc-tool-specialties.ts";
import type { ToolRow } from "../src/rpc-preview-history.ts";

const t = (text: string) => ({ type: "text", text });
const header = t("Script completed\nWall time 0.1 seconds\nOutput:\n");
const img = { type: "image", data: "fixture", mimeType: "image/png" };
const tool = (overrides: Partial<ToolRow> = {}): ToolRow => ({
  id: "root", name: "codemode", kind: "tool", status: "completed", args: { code: "text(1)" }, ...overrides,
});

describe("specialized saved tool projections", () => {
  it("keeps image order and groups only a complete sequence of numbered text parts", () => {
    expect(codemodeOutput([header, t("==> text 1/2 <==\nalpha"), img,
      t("==> text 2/2 <==\nbeta\n<console_output>\nlogged\n</console_output>")])).toEqual([
      { kind: "text", text: "alpha" }, { kind: "image", block: img },
      { kind: "text", text: "beta" }, { kind: "console", text: "logged" },
    ] satisfies SpecializedPart[]);
    expect(codemodeOutput([header, t("==> text 1/4 <==\nambiguous")])).toEqual([
      { kind: "text", text: "==> text 1/4 <==\nambiguous" },
    ]);
  });

  it("keeps temp-file image labels out of the preview parts without mutating native content", () => {
    const label = "[Image saved to /tmp/pi-codemode-sample.png (image/png, 2.4 KB)]";
    const text = "==> text 1/2 <==\nalpha\n" + label;
    const blocks = [header, t(text), img, t("==> text 2/2 <==\nbeta")];
    expect(codemodeOutput(blocks)).toEqual([
      { kind: "text", text: "alpha" }, { kind: "image", block: img }, { kind: "text", text: "beta" },
    ]);
    expect(blocks[1]).toEqual(t(text));
  });

  it("does not interpret markers in legacy arbitrary output; displays native failures separately", () => {
    const text = "<console_output>\nnot a wrapper\n</console_output>";
    expect(codemodeOutput([t(text)])).toEqual([{ kind: "text", text }]);
    expect(codemodeOutput([t("Script failed\nWall time 0.1 seconds\nOutput:\n"),
      t("partial\nScript error:\nError: test")])).toEqual([
      { kind: "text", text: "partial" }, { kind: "error", text: "Error: test" },
    ]);
  });

  it("groups adjacent siblings by identity, not same names across other parents or runs", () => {
    const calls = [
      { id: "1", parent: "root", name: "read" },
      { id: "2", parent: "root", name: "read", durationMs: 32 },
      { id: "2/1", parent: "2", name: "read" },
      { id: "3", parent: "root", name: "write" },
      { id: "4", parent: "root", name: "read" },
    ].map(row => ({ kind: "tool" as const, status: "completed" as const, args: {}, ...row }));
    expect(nestedHeaders({ root: "root", calls })).toMatchObject([
      { id: "group:1", depth: 0, count: 2 },
      { id: "1", depth: 1, parent: "group:1" },
      { id: "2", depth: 1, parent: "group:1", durationMs: 32 },
      { id: "2/1", depth: 2, parent: "2" },
      { id: "3", depth: 0 },
      { id: "4", depth: 0 },
    ]);
  });

  it("shows the same call metadata and supplied options at either depth", () => {
    const row = tool({ id: "child", name: "powershell", args: { command: "Get-Location\nGet-Date", cwd: "C:/review", timeoutSeconds: 8 },
      result: { details: { elapsedMs: 182, exitCode: 0 } } });
    const top = toolCallHeader(row);
    expect(top).toEqual({ status: "completed", durationMs: 182, exitCode: 0, hint: "timeoutSeconds: 8 · Get-Location Get-Date" });
    expect(nestedHeaders({ root: "root", calls: [{ ...row, parent: "root" }] })[0]).toMatchObject(top);
    expect(toolCallHeader(tool({ name: "custom", args: { path: "test.ts", limit: 0, recursive: false } })).hint)
      .toBe("limit: 0 · recursive: false · test.ts");
    expect(toolCallHeader(tool({ name: "bash", status: "failed", result: { content: [t("x".repeat(16_384) + "\n\nCommand exited with code 7")] } })).exitCode).toBe(7);
    expect(toolCallHeader(tool({ name: "bash", status: "running" })).exitCode).toBeUndefined();
  });

  it("projects a bash terminal address only from result details", () => {
    const bash = tool({ name: "bash", status: "running", result: { details: { herdrTerminal: "machine/t123" } } });
    expect(toolCallHeader(bash).herdrTerminal).toBe("machine/t123");
    expect(toolCallHeader({ ...bash, status: "completed" }).herdrTerminal).toBe("machine/t123");
    expect(toolCallHeader({ ...bash, name: "read" }).herdrTerminal).toBeUndefined();
    for (const value of [undefined, "", 42, "x".repeat(1025)]) {
      expect(toolCallHeader({ ...bash, result: { details: { herdrTerminal: value } } }).herdrTerminal).toBeUndefined();
    }
  });

  it("uses real terminal metadata and exact saved output, without inventing a background exit", () => {
    const raw = "  \x1b[32mPASS\x1b[0m\t✓\r\n";
    expect(terminalPayload(tool({ name: "remote_powershell", args: { command: "Get-Date\nGet-Item ." },
      result: { content: [t("formatted scaffold")], details: { shell: "PowerShell", shellFamily: "powershell",
        status: "running", remote: { target: "test-machine" }, cwd: "ssh://test-machine/C:/review",
        elapsedMs: 213, output: raw } } }))).toEqual({
      prompt: "PS>", shell: "PowerShell", target: "test-machine", cwd: "C:/review", elapsedMs: 213,
      status: "running", command: "Get-Date\nGet-Item .", output: raw,
    });
  });

  it("removes stock Pi's exit footer from the terminal display but not the original tool content", () => {
    const source = "error\n\nCommand exited with code 7";
    const row = tool({ name: "bash", status: "failed", args: { command: "inspect" },
      result: { content: [t(source)] } });
    expect(terminalPayload(row)).toMatchObject({ output: "error", exitCode: 7 });
    expect(row.result?.content).toEqual([t(source)]);
    expect(terminalPayload(tool({ name: "bash", args: {}, result: { content: [t(source)] } })))
      .toMatchObject({ output: source });
  });
});
