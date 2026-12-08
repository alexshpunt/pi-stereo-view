import { describe, expect, it } from "vitest";
import { DENIED_VARIABLES, LAUNCH_PREFIXES, LAUNCH_VARIABLES, isLaunchVariable, launchEnvironment, looksLikeCredential,
  restoreLaunchEnvironment, storedLaunchEnvironment } from "../src/rpc-launch-env.ts";

// The list is section 2.0 of herdr-core's scripts/crash-harness/crash-report-lpt-2247.md. Change both together.
describe("GUI v2 launch environment allow-list", () => {
  it("matches the contract", () => {
    expect([...LAUNCH_VARIABLES]).toEqual(["PI_CODING_AGENT_DIR", "PI_OFFLINE", "PI_SKIP_VERSION_CHECK", "PI_TELEMETRY"]);
    expect([...LAUNCH_PREFIXES]).toEqual(["HERDR_", "PI_HERDR_"]);
    expect([...DENIED_VARIABLES]).toEqual([
      "PI_HERDR_RPC_OWNER", "PI_HERDR_PANE_FENCE", "PI_HERDR_PANE_VIEW", "PI_HERDR_PANE_ERROR", "PI_HERDR_PANE_RECOVERY",
      "HERDR_PLANNOTATOR_SOCKET", "HERDR_PLANNOTATOR_TOKEN", "HERDR_PLANNOTATOR_SESSION_ID",
      "HERDR_PI_LOGIN_EXEC", "HERDR_PI_LOGIN_SHELL",
    ]);
  });

  it("keeps launch variables and Herdr extension variables", () => {
    const env = { PI_CODING_AGENT_DIR: "/agent", PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0",
      HERDR_APP_BIN: "/app", PI_HERDR_DEBUG: "1" };
    expect(launchEnvironment(env)).toEqual(env);
  });

  it("drops what changes with a boot or a login, the runtime markers and the Core's own variables", () => {
    const env = { PATH: "/bin", XDG_SESSION_ID: "4", XDG_RUNTIME_DIR: "/run", WSL_INTEROP: "/run/WSL/1", SSH_AUTH_SOCK: "/s", DBUS_SESSION_BUS_ADDRESS: "x",
      DISPLAY: ":0", TERM: "xterm", COLUMNS: "80", LINES: "24", PWD: "/", OLDPWD: "/", _: "/x", SHLVL: "1", HC_SCOPE: "s", OSC7577_TOKEN: "t",
      HC_TERMINAL_ID: "t1", HC_TERMINAL_SOCKET: "/sock", PI_CODING_AGENT: "true", AI_AGENT: "pi", NODE_OPTIONS: "--x" };
    expect(launchEnvironment(env)).toEqual({});
  });

  it("never stores the per-process and secret variables, even under an allowed prefix", () => {
    for (const name of DENIED_VARIABLES) expect(isLaunchVariable(name)).toBe(false);
    expect(launchEnvironment({ PI_HERDR_RPC_OWNER: "1", PI_HERDR_PANE_FENCE: "f", PI_HERDR_PANE_VIEW: "gui", PI_HERDR_PANE_ERROR: "e",
      PI_HERDR_PANE_RECOVERY: "/plan", HERDR_PLANNOTATOR_SOCKET: "/s", HERDR_PLANNOTATOR_TOKEN: "t", HERDR_PLANNOTATOR_SESSION_ID: "i" })).toEqual({});
  });

  it("never stores anything that looks like a credential, even if it matches the list", () => {
    const secrets = ["HERDR_API_KEY", "PI_HERDR_TOKEN", "HERDR_CLIENT_SECRET", "PI_HERDR_PASSWORD", "HERDR_DB_PASSWORD_FILE", "PI_HERDR_APIKEY",
      "HERDR_AUTH_TOKEN", "PI_HERDR_CREDENTIALS", "herdr_secret"];
    for (const name of secrets) expect(looksLikeCredential(name), name).toBe(true);
    expect(launchEnvironment(Object.fromEntries(secrets.map(name => [name, "x"])))).toEqual({});
    for (const name of ["PI_CODING_AGENT_DIR", "HERDR_APP_BIN", "HERDR_KEYBOARD_LAYOUT", "PI_HERDR_MONKEY"]) expect(looksLikeCredential(name), name).toBe(false);
  });

  it("derives the values Pi recreates from its own flags", () => {
    expect(launchEnvironment({}, ["--offline", "--agent-dir", "/agent"])).toEqual({ PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_CODING_AGENT_DIR: "/agent" });
    expect(launchEnvironment({ PI_CODING_AGENT_DIR: "/real" }, ["--agent-dir", "/agent"])).toEqual({ PI_CODING_AGENT_DIR: "/real" });
  });

  it("reads a stored plan value again before it is applied", () => {
    expect(storedLaunchEnvironment("a hash")).toBeUndefined();
    expect(storedLaunchEnvironment(undefined)).toBeUndefined();
    expect(storedLaunchEnvironment({ PI_OFFLINE: "1", PI_API_KEY: "leak", PATH: "/evil",
      HERDR_PI_LOGIN_EXEC: "/injected/script", HERDR_PI_LOGIN_SHELL: "/injected/shell" })).toEqual({ PI_OFFLINE: "1" });
    expect(() => storedLaunchEnvironment({ PI_OFFLINE: 1 })).toThrow("Invalid pane recovery plan.");
    expect(() => storedLaunchEnvironment(["x"])).toThrow("Invalid pane recovery plan.");
  });

  it("restores over the new environment and names only what differed", () => {
    const { env, restored } = restoreLaunchEnvironment({ PATH: "/new", PI_OFFLINE: "1" }, { PI_OFFLINE: "1", PI_CODING_AGENT_DIR: "/agent" });
    expect(env).toEqual({ PATH: "/new", PI_OFFLINE: "1", PI_CODING_AGENT_DIR: "/agent" });
    expect(restored).toEqual(["PI_CODING_AGENT_DIR"]);
    expect(restoreLaunchEnvironment({ PI_OFFLINE: "0" }, { PI_OFFLINE: "1" })).toEqual({ env: { PI_OFFLINE: "1" }, restored: ["PI_OFFLINE"] });
  });
});
