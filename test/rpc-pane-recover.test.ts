import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recoverPane, rpcChildArgs, type Host } from "../src/rpc-pane-runtime.ts";
import { keepRecovery } from "../src/rpc-pane-keep.ts";

class Exec { constructor(readonly program: string, readonly args: string[], readonly env: NodeJS.ProcessEnv) {} }
class Reopen { constructor(readonly mode: string, readonly reason: string) {} }

let dir: string;
let session: string;
const entry = "/usr/bin/true";

beforeEach(() => {
  process.env.HC_TERMINAL_ID = "t9";
  dir = mkdtempSync(join(tmpdir(), "pane-recover-"));
  mkdirSync(join(dir, "plans"), { mode: 0o700 });
  session = join(dir, "session.jsonl");
  writeFileSync(session, [{ type: "session", id: "s" }, { type: "message", id: "e1", parentId: null }, { type: "message", id: "e2", parentId: "e1" }]
    .map(line => JSON.stringify(line)).join("\n") + "\n");
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function writePlan(overrides: Record<string, unknown> = {}, name = "plan.json"): string {
  const file = join(dir, "plans", name);
  writeFileSync(file, JSON.stringify({ version: 2, entry, args: ["--session", session, "--model", "fake/fake-1", "--thinking", "off"], cwd: dir,
    terminal: "t9", hc: "/usr/bin/hc", env: {}, lock: join(dir, "plans", "x.lock"), fence: "f", sessionFile: session, sessionId: "s",
    leafId: "old", model: "fake/fake-1", thinking: "off", sessionBoundary: { dev: 0, ino: 0, size: 0 }, ...overrides }), { mode: 0o600 });
  return file;
}

const fallback = () => JSON.stringify({ hc: "/usr/bin/hc", cwd: dir, entry, args: ["--session", session], env: { PI_CODING_AGENT_DIR: "/agent" } });
const login = { HERDR_PI_LOGIN_EXEC: "/installed/login exec.sh", HERDR_PI_LOGIN_SHELL: "/usr/bin/bash" };

function host(options: { env?: NodeJS.ProcessEnv; serve?: Host["serve"]; checkEntry?: Host["checkEntry"]; keep?: Host["keep"]; exec?: Host["exec"] } = {}) {
  const calls = { labels: [] as Record<string, string>[], keeps: [] as unknown[], served: [] as { view: string; recovery: Parameters<Host["serve"]>[3] }[], execs: [] as Exec[], waited: 0, chdir: [] as string[] };
  const value: Host = {
    env: options.env ?? { PATH: "/new/login/path", HC_TERMINAL_ID: "t9" },
    exec: options.exec ?? ((program, args, env) => { const call = new Exec(program, args, env); calls.execs.push(call); throw call; }),
    chdir: path => { calls.chdir.push(path); },
    labels: (_hc, _terminal, fields) => { calls.labels.push(fields); },
    waitForWriter: () => { calls.waited++; },
    keep: options.keep ?? (async (_terminal, record) => { calls.keeps.push(record); }),
    serve: options.serve ?? (async (_plan, _file, view, recovery) => { calls.served.push({ view, recovery }); }),
    reopen: (_plan, reason) => { throw new Reopen("tui", reason); },
    checkEntry: options.checkEntry ?? (() => {}),
  };
  return { host: value, calls };
}

describe("the recovery flag of the RPC child (LPT-2249)", () => {
  const args = ["--session", "/s.jsonl", "--model", "fake/fake-1", "--thinking", "off"];

  it("is passed to the child only when the Core's recovery command started the pane", () => {
    expect(rpcChildArgs({ args }, true)).toEqual(["--mode", "rpc", ...args, "--herdr-workflow-recovery"]);
  });

  it("is never passed by a switch from the terminal or a plain start", () => {
    expect(rpcChildArgs({ args }, false)).toEqual(["--mode", "rpc", ...args]);
    expect(rpcChildArgs({ args }, false)).not.toContain("--herdr-workflow-recovery");
  });

  it("leaves the plan's own arguments alone, so a return to the terminal or a second broker start has no flag", () => {
    const plan = { args: [...args] };
    rpcChildArgs(plan, true);
    expect(plan.args).toEqual(args);
  });

  it("recoverPane starts the broker as a recovery, and a failed start reopens the terminal without it", async () => {
    const { host: h, calls } = host();
    await recoverPane(writePlan(), "tui", fallback(), h);
    expect(calls.served).toMatchObject([{ view: "tui", recovery: { position: { leafId: "e2" } } }]);
    const failing = host({ serve: async () => { throw new Error("no"); } });
    await expect(recoverPane(writePlan(), "tui", fallback(), failing.host)).rejects.toBeInstanceOf(Reopen);
  });
});

describe("recovering a GUI v2 pane", () => {
  it("restores the stored launch environment over the new Core's and reopens GUI v2", async () => {
    const file = writePlan({ env: { PI_CODING_AGENT_DIR: "/agent", PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" } });
    const { host: h, calls } = host();
    await recoverPane(file, "tui", fallback(), h);
    expect(h.env).toMatchObject({ PI_CODING_AGENT_DIR: "/agent", PI_OFFLINE: "1", PATH: "/new/login/path" });
    expect(calls.served).toHaveLength(1);
    expect(calls.execs).toHaveLength(0);
    expect(calls.waited).toBe(1);
    expect(calls.served[0].recovery.note).toBe("Restored launch settings: PI_CODING_AGENT_DIR, PI_OFFLINE, PI_SKIP_VERSION_CHECK.");
  });

  it("does not report anything when the environment already matches", async () => {
    const file = writePlan({ env: { PI_OFFLINE: "1" } });
    const { host: h, calls } = host({ env: { PI_OFFLINE: "1", HC_TERMINAL_ID: "t9" } });
    await recoverPane(file, "tui", fallback(), h);
    expect(calls.served).toHaveLength(1);
    expect(calls.served[0].recovery.note).toBe("");
  });

  it("opens the broker on the session as it is now, not as it was when the plan was staged", async () => {
    const file = writePlan();
    const { host: h, calls } = host();
    await recoverPane(file, "tui", fallback(), h);
    const { position } = calls.served[0].recovery;
    expect(position.leafId).toBe("e2");
    expect(position.sessionBoundary.size).toBeGreaterThan(0);
  });

  it("re-arms the recovery record before anything else, with the command, folder and stored environment", async () => {
    const file = writePlan({ env: { PI_OFFLINE: "1" } });
    const order: string[] = [];
    const { host: h, calls } = host({ keep: async (_terminal, record) => { order.push("keep"); calls.keeps.push(record); },
      serve: async () => { order.push("serve"); } });
    await recoverPane(file, "tui", fallback(), h);
    expect(order).toEqual(["keep", "serve"]);
    expect(calls.keeps).toEqual([{ command: [process.execPath, expect.stringContaining("rpc-pane-runtime.ts"), "recover", file, "tui", fallback()], folder: dir, env: { PI_OFFLINE: "1" } }]);
  });

  it("re-arms cold GUI recovery through the target login launcher without storing its live markers", async () => {
    const file = writePlan({ env: { PI_OFFLINE: "1" } });
    const { host: h, calls } = host({ env: { ...login, HC_TERMINAL_ID: "t9", PATH: "/login/bin" } });
    await recoverPane(file, "tui", fallback(), h);
    expect(calls.keeps).toEqual([{
      command: ["/bin/sh", login.HERDR_PI_LOGIN_EXEC, login.HERDR_PI_LOGIN_SHELL,
        process.execPath, expect.stringContaining("rpc-pane-runtime.ts"), "recover", file, "tui", fallback()],
      folder: dir, env: { PI_OFFLINE: "1" },
    }]);
    expect(calls.served).toHaveLength(1);
    expect(calls.execs).toEqual([]);
    expect(calls.chdir).toEqual([dir]);
  });

  it.each([
    { HERDR_PI_LOGIN_EXEC: login.HERDR_PI_LOGIN_EXEC },
    { ...login, HERDR_PI_LOGIN_SHELL: "bash" },
    { ...login, HERDR_PI_LOGIN_EXEC: "login-exec.sh" },
  ])("keeps a direct recovery when the login paths are incomplete or relative (%j)", async env => {
    const file = writePlan();
    const { host: h, calls } = host({ env: { ...env, HC_TERMINAL_ID: "t9" } });
    await recoverPane(file, "tui", fallback(), h);
    expect(calls.keeps).toEqual([{
      command: [process.execPath, expect.stringContaining("rpc-pane-runtime.ts"), "recover", file, "tui", fallback()],
      folder: dir, env: {},
    }]);
  });

  it("goes on when the Core cannot be re-armed", async () => {
    const { host: h, calls } = host({ keep: async () => { throw new Error("Core did not answer."); } });
    await recoverPane(writePlan(), "tui", fallback(), h);
    expect(calls.served).toHaveLength(1);
  });

  it("reopens a version 1 plan, which stored a hash, without restoring anything", async () => {
    const { host: h, calls } = host();
    await recoverPane(writePlan({ version: 1, env: "0".repeat(64) }), "tui", fallback(), h);
    expect(calls.served).toHaveLength(1);
    expect(h.env.PI_CODING_AGENT_DIR).toBeUndefined();
  });

  it("never applies a credential or a boot-varying value from an edited plan", async () => {
    const file = writePlan({ env: { PI_OFFLINE: "1", PI_API_KEY: "leak", PATH: "/evil", PI_HERDR_PANE_FENCE: "x" } });
    const { host: h } = host();
    await recoverPane(file, "tui", fallback(), h);
    expect(h.env).toMatchObject({ PI_OFFLINE: "1", PATH: "/new/login/path" });
    expect(h.env.PI_API_KEY).toBeUndefined();
    expect(h.env.PI_HERDR_PANE_FENCE).toBeUndefined();
  });

  it("falls back to a TUI on the same session and folder when GUI v2 cannot start", async () => {
    const { host: h, calls } = host({ serve: async () => { throw new Error("The managed Pi did not establish its Herdr RPC controls."); } });
    const error = await recoverPane(writePlan(), "tui", fallback(), h).catch(value => value);
    expect(error).toBeInstanceOf(Reopen);
    expect(error.mode).toBe("tui");
    expect(error.reason).toContain("GUI v2 could not start. The saved terminal session was reopened.");
    expect(calls.execs).toHaveLength(0);
  });

  describe("without a usable plan", () => {
    const reopened = async (h: Host) => {
      const call = await recoverPane(join(dir, "plans", "gone.json"), "tui", fallback(), h).catch(value => value);
      return call as Exec;
    };

    it("opens the Pi TUI on the saved session and folder with the stored environment, never a shell", async () => {
      const { host: h, calls } = host();
      const call = await reopened(h);
      expect(call).toBeInstanceOf(Exec);
      expect(call.program).toBe(process.execPath);
      // The recovery flag: this TUI replaces a recovery that could not start GUI v2, so it continues an interrupted turn.
      expect(call.args).toEqual([entry, "--session", session, "--herdr-workflow-recovery"]);
      expect(calls.chdir).toEqual([dir]);
      expect(call.env).toMatchObject({ PI_CODING_AGENT_DIR: "/agent", PATH: "/new/login/path", PI_HERDR_PANE_VIEW: "tui" });
      expect(call.env.PI_HERDR_PANE_ERROR).toContain("GUI v2 could not reopen: The saved GUI v2 launch plan is missing or unreadable.");
      expect(call.env.PI_HERDR_PANE_RECOVERY).toBeUndefined();
      expect(call.env.PI_HERDR_PANE_FENCE).toBeUndefined();
      expect(calls.labels.at(-1)).toMatchObject({ "herdr.view": "tui", "herdr.rpc": "", "herdr.pi": "" });
      expect(calls.labels.at(-1)!["herdr.rpc.error"]).toContain("missing or unreadable");
      expect(calls.served).toHaveLength(0);
    });

    it("reuses the cold login environment to open the saved TUI without running the profile again", async () => {
      const { host: h } = host({ env: { ...login, PATH: "/login/bin", HC_TERMINAL_ID: "t9" } });
      const call = await reopened(h);
      expect(call.program).toBe(process.execPath);
      expect(call.args).toEqual([entry, "--session", session, "--herdr-workflow-recovery"]);
      expect(call.env).toMatchObject({ ...login, PATH: "/login/bin" });
    });

    it("does the same for an unknown plan version", async () => {
      const { host: h, calls } = host();
      const call = await recoverPane(writePlan({ version: 99 }), "tui", fallback(), h).catch(value => value) as Exec;
      expect(call).toBeInstanceOf(Exec);
      expect(call.env.PI_HERDR_PANE_ERROR).toContain("unknown version");
      expect(calls.served).toHaveLength(0);
    });

    it("does the same when the Pi entry is gone", async () => {
      const { host: h } = host({ checkEntry: () => { throw new Error("ENOENT /private/path"); } });
      const call = await recoverPane(writePlan(), "tui", fallback(), h).catch(value => value) as Exec;
      expect(call).toBeInstanceOf(Exec);
      // The error text of the file system, with its path, is never shown.
      expect(call.env.PI_HERDR_PANE_ERROR).not.toContain("/private/path");
    });

    it("does the same when the saved session cannot be read", async () => {
      const { host: h } = host();
      const call = await recoverPane(writePlan({ sessionFile: join(dir, "missing.jsonl") }), "tui", fallback(), h).catch(value => value) as Exec;
      expect(call).toBeInstanceOf(Exec);
    });

    it("rejects, so the Core's backoff applies, only when even the TUI cannot start", async () => {
      const { host: h } = host({ exec: () => { throw new Error("ENOENT"); } });
      await expect(recoverPane(join(dir, "plans", "gone.json"), "tui", fallback(), h)).rejects.toThrow("ENOENT");
      const { host: bare } = host();
      await expect(recoverPane(join(dir, "plans", "gone.json"), "tui", "not json", bare)).rejects.toThrow("No saved Pi launch is left to reopen.");
    });

    it("rejects a fallback whose paths are not absolute", async () => {
      const { host: h } = host();
      const bad = JSON.stringify({ hc: "hc", cwd: dir, entry, args: [], env: {} });
      await expect(recoverPane(join(dir, "plans", "gone.json"), "tui", bad, h)).rejects.toThrow("No saved Pi launch is left to reopen.");
    });
  });
});

describe("keeping the recovery record", () => {
  const record = { command: ["node", "runtime", "recover"], folder: "/work", env: { PI_OFFLINE: "1" } };

  it("sends the whole record with expect_revision to a Core that has recovery_record", async () => {
    const calls: [string, Record<string, unknown>][] = [];
    const core = async (method: string, params: Record<string, unknown>) => {
      calls.push([method, params]);
      if (method === "hello") return { features: ["recovery_record"] };
      if (method === "terminal.get") return { recovery: { revision: 7 } };
    };
    expect(await keepRecovery(core, "t9", record)).toBe("record");
    expect(calls.at(-1)).toEqual(["terminal.keep", { terminal: "t9", keep: true, recover: record, expect_revision: 7 }]);
  });

  it("reads the revision again once after a conflict", async () => {
    let revision = 1;
    const sent: unknown[] = [];
    const core = async (method: string, params: Record<string, unknown>) => {
      if (method === "hello") return { features: ["recovery_record"] };
      if (method === "terminal.get") return { recovery: { revision: revision++ } };
      sent.push(params.expect_revision);
      if (sent.length === 1) throw Object.assign(new Error("conflict"), { kind: "conflict" });
    };
    expect(await keepRecovery(core, "t9", record)).toBe("record");
    expect(sent).toEqual([1, 2]);
  });

  it("sends the argv alone to a Core without the record", async () => {
    const calls: [string, Record<string, unknown>][] = [];
    const core = async (method: string, params: Record<string, unknown>) => { calls.push([method, params]); return method === "hello" ? { features: [] } : undefined; };
    expect(await keepRecovery(core, "t9", record)).toBe("legacy");
    expect(calls.at(-1)).toEqual(["terminal.keep", { terminal: "t9", keep: true, recover: record.command }]);
  });
});
