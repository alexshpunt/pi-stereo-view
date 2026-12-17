import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { assistantMessage, PiIntegrationTest, text } from "pi-coding-agent-test";
import { expect, test } from "vitest";

test("mounts Stereo without announcing a prompt, while real dialogs still announce one", async () => {
  await mkdir(path.resolve("tmp"), { recursive: true });
  const cwd = await mkdtemp(path.resolve("tmp/startup-prompt-workspace-"));
  const agent = await mkdtemp(path.resolve("tmp/startup-prompt-agent-"));
  try {
    const result = await new PiIntegrationTest({
      testName: "startup-prompt", artifactsDir: path.resolve("tmp/test-runs"), cwd,
      piCommand: path.resolve("test/fixtures/pi-host.sh"), isolateUserResources: false,
      environment: { PI_CODING_AGENT_DIR: agent }, rawMode: false, tuiSize: { cols: 140, rows: 38 },
      extensions: [path.resolve("test/fixtures/startup-prompt-probe.ts"), path.resolve("src/index.ts")],
      tools: [], conversation: [assistantMessage([text("PROMPT CHECK COMPLETE")])],
    }).run("STARTUP PROMPT CHECK");
    const observed = JSON.parse(await readFile(path.join(cwd, "startup-prompt-events.json"), "utf8"));
    expect(observed.result).toBe("accepted");
    expect(observed.events.slice(-2)).toEqual([
      { type: "ui_prompt_start", kind: "custom" },
      { type: "ui_prompt_end", kind: "custom" },
    ]);
    expect(observed.startup).toEqual([]);
    expect(result.terminalOutput).toContain("PROMPT CHECK COMPLETE");
  } finally {
    await Promise.all([cwd, agent].map(directory => rm(directory, { recursive: true, force: true })));
  }
});
