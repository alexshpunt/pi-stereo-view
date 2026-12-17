import { describe, expect, test } from "vitest";
import { toolCopyParts, formatToolCopy, formatWorkCopy } from "../herdr/mods/stereo-view/chat-work-copy-model.js";

describe("copying work", () => {
  test("extracts complete shell command and output from the original payload, not the row preview", () => {
    const command = "printf '%s' '" + "x".repeat(5000) + "'";
    const output = "line\n".repeat(2000);
    const payload = JSON.stringify({ args: { command }, content: [{ type: "text", text: output }] });
    const parts = toolCopyParts("bash", payload);
    expect(parts.command).toBe(command);
    expect(parts.output).toBe(output);
    expect(formatToolCopy(parts, "command")).toBe(command);
    expect(formatToolCopy(parts, "output")).toBe(output);
  });

  test("preserves embedded fences and non-text result blocks in Markdown", () => {
    const parts = toolCopyParts("read", JSON.stringify({ args: { path: "a.md" },
      content: [{ type: "text", text: "before\n```\nafter" }, { type: "image", mimeType: "image/png", data: "abc" }] }));
    const markdown = formatToolCopy(parts, "markdown");
    expect(markdown).toContain("before\n```\nafter");
    expect(markdown).toContain('"data":"abc"');
    expect(markdown).toContain("````");
    expect(parts.command).toContain('"path"');
  });

  test("serializes reasoning and tool copies in chronological order", async () => {
    const reads: string[] = [];
    const members = [{ id: "r1", kind: "reasoning" }, { id: "t1", kind: "tool", name: "bash" },
      { id: "r2", kind: "reasoning" }, { id: "t2", kind: "tool", name: "bash" }];
    const read = async (member: { id: string; kind: string; name?: string }) => {
      reads.push(member.id);
      if (member.kind === "reasoning") return `thought-${member.id}`;
      return JSON.stringify({ args: { command: `command-${member.id}` }, content: [{ type: "text", text: `output-${member.id}` }] });
    };
    const markdown = await formatWorkCopy(members, "markdown", read);
    expect(reads).toEqual(["r1", "t1", "r2", "t2"]);
    expect(markdown.indexOf("thought-r1")).toBeLessThan(markdown.indexOf("command-t1"));
    expect(markdown.indexOf("output-t1")).toBeLessThan(markdown.indexOf("thought-r2"));
    expect(markdown).toContain("output-t2");
    reads.length = 0;
    const commands = await formatWorkCopy(members, "commands", read);
    expect(reads).toEqual(["t1", "t2"]);
    expect(commands).toBe("command-t1\n\ncommand-t2");
  });

  test("rejects malformed or unavailable payload instead of copying a preview", () => {
    expect(() => toolCopyParts("bash", "not JSON")).toThrow();
    expect(() => toolCopyParts("bash", "null")).toThrow();
  });
});
