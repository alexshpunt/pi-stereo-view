import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { realpath, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it } from "vitest";
import {
  connectRoute, coreBinary, diagnosticLines, handoffTuiToGui, hooksExtension, modelExtension,
  orchestrationExtension, pasteExtension, piEntry, realCoreAvailable, recordedArgv, startRealCore, until,
  type PiLabel, type RealCore, type Route, type TerminalRecord,
} from "./real-core-support.ts";

const available = realCoreAvailable(coreBinary, pasteExtension, orchestrationExtension);
let current: RealCore | undefined;
let counter = 0;

afterEach(async () => {
  await current?.cleanup();
  current = undefined;
});

async function setup(options: Parameters<typeof startRealCore>[0] = {}) {
  current = await startRealCore({ prefix: "switch", shared: false, ...options });
  await current.start();
  return current;
}

async function waitTuiReady(app: RealCore, terminal: Awaited<ReturnType<typeof launchTui>>) {
  const { record, pi } = await app.waitPi(terminal.name, value => !!value.socket && !!value.token && !value.rpcOwner);
  const label = JSON.parse(record.labels["herdr.pi"] ?? "{}") as { rpcRefusal?: string };
  if (label.rpcRefusal) throw new Error(`Pi TUI refused GUI v2: ${label.rpcRefusal}`);
  return pi;
}

async function switchTuiToGui(app: RealCore, terminal: Awaited<ReturnType<typeof launchTui>>) {
  await waitTuiReady(app, terminal);
  return await handoffTuiToGui(terminal.name, app);
}

async function launchTui(app: RealCore, options: { sessionId?: string; sessionFile?: string } = {}) {
  const name = `switch-${++counter}`;
  const sessionId = options.sessionId ?? randomUUID();
  const sessionFile = options.sessionFile ?? join(app.work, `session-${sessionId}.jsonl`);
  if (!existsSync(sessionFile)) {
    const timestamp = "2026-01-01T00:00:00.000Z";
    await writeFile(sessionFile, [
      { type: "session", version: 3, id: sessionId, timestamp, cwd: app.work },
      { type: "message", id: "seed-message", parentId: null, timestamp,
        message: { role: "user", content: [{ type: "text", text: "Saved TUI history" }], timestamp: Date.parse(timestamp) } },
    ].map(entry => JSON.stringify(entry)).join("\n") + "\n", { mode: 0o600 });
  }
  const extension = join(dirname(app.runtime()), "index.ts");
  const args = ["--session", sessionFile, "-ne", "-ns", "-np",
    "-e", hooksExtension, "-e", extension, "-e", modelExtension, "-e", pasteExtension!, "-e", orchestrationExtension!,
    "--model", "offline/fixture", "--thinking", "off"];
  await app.run(name, [process.execPath, await realpath(piEntry), ...args], { cwd: app.work });
  return { name, sessionId, sessionFile, args };
}

async function returnToTui(app: RealCore, name: string, route: Route, sessionId: string, oldRpcPid: number) {
  const client = await connectRoute(route.socket);
  try {
    const result = await client.request("handoff", { mode: "tui", draft: false, owner: route.owner, session: route.session });
    expect(result).toEqual({ outcome: "switching" });
  } finally { client.close(); }
  return await until(async () => {
    const record = await app.get(name);
    if (!record || record.state !== "live" || record.labels["herdr.view"] !== "tui" || record.labels["herdr.rpc"]) return;
    let pi: PiLabel;
    try { pi = JSON.parse(record.labels["herdr.pi"] ?? "") as PiLabel; } catch { return; }
    if (!pi || pi.rpcOwner || !pi.socket || !pi.token || pi.session !== sessionId || pi.pid === oldRpcPid) return;
    return { record, pi };
  }, "reopened TUI Pi", 60_000) as { record: TerminalRecord; pi: PiLabel };
}

const OPENING_NOTICE = "Pi stopped. Opening the saved session in TUI…";
const OPENED_NOTICE = "Pi stopped. Opened the saved session in TUI.";

type SafePaneFields = {
  present: boolean; live?: boolean; state?: string | null; address?: string | null; pid?: number | null;
  view?: string | null; routePresent?: boolean; notice?: string; noticeMatchesExpected?: boolean;
  noticeMatchesOpened?: boolean; piLabelPresent?: boolean; piLabelParseOk?: boolean; piLabelTruthy?: boolean;
  piLabelChanged?: boolean; piRpcOwnerPresent?: boolean; piSocketPresent?: boolean; piTokenPresent?: boolean;
  piSessionMatches?: boolean; piPid?: number | null; piPidEqualsPanePid?: boolean;
};

type WaitObservation = {
  stateChanges: Array<{ at: string; firstFailedPredicate: string; fields: SafePaneFields }>;
  lastAddress?: string;
};

function noticeClass(note: string | undefined) {
  if (note === OPENING_NOTICE) return "opening";
  if (note === OPENED_NOTICE) return "opened";
  if (!note) return "none";
  return "other";
}

function safePaneFields(record: TerminalRecord | undefined, terminal: Awaited<ReturnType<typeof launchTui>>, oldLabel: string): SafePaneFields {
  if (!record) return { present: false };
  const rawPi = record.labels["herdr.pi"];
  const note = record.labels["herdr.rpc.error"];
  let parsedPi: PiLabel | undefined;
  let parseOk = false;
  try { parsedPi = JSON.parse(rawPi ?? "") as PiLabel; parseOk = true; } catch { /* Record only a boolean. */ }
  const piPid = typeof parsedPi?.pid === "number" && Number.isSafeInteger(parsedPi.pid) ? parsedPi.pid : null;
  const view = record.labels["herdr.view"];
  return {
    present: true,
    live: record.state === "live",
    state: typeof record.state === "string" ? record.state.slice(0, 32) : null,
    address: typeof record.address === "string" ? record.address : null,
    pid: typeof record.pid === "number" && Number.isSafeInteger(record.pid) ? record.pid : null,
    view: typeof view === "string" ? view.slice(0, 32) : null,
    routePresent: !!record.labels["herdr.rpc"],
    notice: noticeClass(note),
    noticeMatchesExpected: note === OPENING_NOTICE,
    noticeMatchesOpened: note === OPENED_NOTICE,
    piLabelPresent: typeof rawPi === "string" && rawPi.length > 0,
    piLabelParseOk: parseOk,
    piLabelTruthy: !!parsedPi,
    piLabelChanged: typeof rawPi === "string" && rawPi !== oldLabel,
    piRpcOwnerPresent: !!parsedPi?.rpcOwner,
    piSocketPresent: !!parsedPi?.socket,
    piTokenPresent: !!parsedPi?.token,
    piSessionMatches: parsedPi?.session === terminal.sessionId,
    piPid,
    piPidEqualsPanePid: piPid !== null && piPid === record.pid,
  };
}

function firstFailedPredicate(fields: SafePaneFields) {
  if (!fields.present) return "pane-absent";
  if (!fields.live) return "state-not-live";
  if (fields.view !== "tui") return "view-not-tui";
  if (fields.routePresent) return "route-still-present";
  if (!fields.noticeMatchesExpected) return `notice-mismatch:${fields.notice ?? "unknown"}`;
  if (!fields.piLabelPresent || !fields.piLabelParseOk || !fields.piLabelTruthy) return "pi-label-absent-or-invalid";
  if (fields.piRpcOwnerPresent) return "pi-rpc-owner";
  if (!fields.piSocketPresent) return "pi-socket-absent";
  if (!fields.piTokenPresent) return "pi-token-absent";
  if (!fields.piSessionMatches) return "pi-session-mismatch";
  if (!fields.piLabelChanged) return "pi-label-unchanged";
  return "pass";
}

function observeFailedSwitchWaiter(terminal: Awaited<ReturnType<typeof launchTui>>, oldLabel: string, observation: WaitObservation) {
  let lastSignature = "";
  let changes = 0;
  return (record: TerminalRecord | undefined) => {
    try {
      const fields = safePaneFields(record, terminal, oldLabel);
      if (fields.address) observation.lastAddress = fields.address;
      const signature = JSON.stringify([fields.present, fields.live, fields.state, fields.address, fields.pid, fields.view, fields.routePresent,
        fields.notice, fields.piLabelPresent, fields.piLabelParseOk, fields.piLabelTruthy, fields.piLabelChanged, fields.piRpcOwnerPresent,
        fields.piSocketPresent, fields.piTokenPresent, fields.piSessionMatches, fields.piPid]);
      if (signature === lastSignature) return;
      lastSignature = signature;
      if (changes >= 128) return;
      changes++;
      observation.stateChanges.push({ at: new Date().toISOString(), firstFailedPredicate: firstFailedPredicate(fields), fields });
    } catch { /* Observation must not alter the waiter. */ }
  };
}

function containsNotice(value: string, notice: string) {
  return value.includes(notice) || value.includes(notice.replace("…", "\\u2026"));
}

async function probeSameSessionTui(fields: SafePaneFields, terminal: Awaited<ReturnType<typeof launchTui>>, record: TerminalRecord | undefined) {
  if (!record || !fields.piLabelPresent || !fields.piLabelParseOk || !fields.piLabelTruthy) return { attempted: false, ok: false };
  let pi: PiLabel;
  try { pi = JSON.parse(record.labels["herdr.pi"] ?? "") as PiLabel; } catch { return { attempted: true, ok: false, errorClass: "invalid-label" }; }
  if (!pi?.socket || !pi.token || !pi.pid || !pi.session) return { attempted: true, ok: false, errorClass: "incomplete-label" };
  try {
    const response = await new Promise<{ outcome?: string; error?: string }>((resolve, reject) => {
      const socket = createConnection(pi.socket!);
      const lines = createInterface({ input: socket });
      const timer = setTimeout(() => { lines.close(); socket.destroy(); reject(new Error("timeout")); }, 5_000);
      socket.on("error", reject);
      socket.once("connect", () => socket.write(JSON.stringify({ token: pi.token, pid: pi.pid, session: pi.session, action: "inspect", assignment: false }) + "\n"));
      lines.on("line", line => {
        clearTimeout(timer);
        lines.close();
        socket.destroy();
        try { resolve(JSON.parse(line) as { outcome?: string; error?: string }); } catch { reject(new Error("invalid-reply")); }
      });
    });
    if (response.outcome === "inspected") return { attempted: true, ok: true, sameSession: pi.session === terminal.sessionId };
    return { attempted: true, ok: false, errorClass: response.error ? "refused" : "unexpected-outcome" };
  } catch {
    return { attempted: true, ok: false, errorClass: "transport" };
  }
}

async function checkVisibleNotices(app: RealCore, terminal: Awaited<ReturnType<typeof launchTui>>) {
  try {
    const output = await app.hc("read", terminal.name, "--json");
    return {
      readOk: true,
      openingNoticeVisible: containsNotice(output, OPENING_NOTICE),
      openedNoticeVisible: containsNotice(output, OPENED_NOTICE),
    };
  } catch {
    return { readOk: false, openingNoticeVisible: false, openedNoticeVisible: false };
  }
}

async function installSupervisorObservation(runtime: string) {
  const supervisorPath = join(dirname(runtime), "rpc-pane-supervisor.mjs");
  let source = await readFile(supervisorPath, "utf8");
  const replacements: Array<[string, string]> = [
    [
      "function captureStderr(stream, source) {",
      `function lpt2793Marker(marker) {\n  try { diagnostic("lpt2793-stage", \`marker=\${marker}\`); } catch { /* observation only */ }\n}\nfunction captureStderr(stream, source) {`,
    ],
    [
      `async function reopen(mode, reason = "", runtime, continueTurn = false, waitForStartupShutdown = false) {\n  if (closing) return;\n  closing = true;\n  clearStartupTimer();\n  try {\n    if (await stop(false, continueTurn, waitForStartupShutdown)) {\n      const stopped = "Timed out waiting for Pi to exit; it was killed.";\n      diagnostic("pane-failure", stopped);\n      if (launch.headless || reason !== FALLBACK_NOTICE) reason = \`\${reason} \${stopped}\`.trim();\n    }\n    cleanSocketDirectory();\n    if (!launch.headless) {\n      await waitForStoppedWorker();\n      reconcileFallback();\n    }\n    publishWait("waiting for the writer lock");\n    await run("/usr/bin/flock", ["-x", launch.lock, "/usr/bin/true"], "the writer lock");\n    waitLabel?.abort();`,
      `async function reopen(mode, reason = "", runtime, continueTurn = false, waitForStartupShutdown = false) {\n  if (closing) return;\n  closing = true;\n  clearStartupTimer();\n  lpt2793Marker("reopen-entry");\n  let lptStage = "stop";\n  try {\n    const stopTimedOut = await stop(false, continueTurn, waitForStartupShutdown);\n    lpt2793Marker(stopTimedOut ? "stage-stop-timed-out" : "stage-stop-ok");\n    if (stopTimedOut) {\n      const stopped = "Timed out waiting for Pi to exit; it was killed.";\n      diagnostic("pane-failure", stopped);\n      if (launch.headless || reason !== FALLBACK_NOTICE) reason = \`\${reason} \${stopped}\`.trim();\n    }\n    cleanSocketDirectory();\n    if (!launch.headless) {\n      lptStage = "worker-check";\n      await waitForStoppedWorker();\n      lpt2793Marker("stage-worker-check-ok");\n      lptStage = "reconcile";\n      reconcileFallback();\n      lpt2793Marker("stage-reconcile-ok");\n    }\n    lptStage = "lock";\n    publishWait("waiting for the writer lock");\n    await run("/usr/bin/flock", ["-x", launch.lock, "/usr/bin/true"], "the writer lock");\n    lpt2793Marker("stage-lock-ok");\n    waitLabel?.abort();`,
    ],
    [
      `    try {\n      const openingNotice = reason === FALLBACK_NOTICE\n        ? "Pi stopped. Opening the saved session in TUI…" : reason;\n      await run(launch.hc, ["label", launch.terminal, "--json", "herdr.rpc=", "herdr.pi=",\n        "herdr.rpc.transition=", "herdr.rpc.wait=", \`herdr.view=\${mode}\`, \`herdr.rpc.error=\${openingNotice}\`, \`herdr.rpc.attempt=\${attempt ?? ""}\`], "the Core label update");\n    } catch { /* The returning Pi publishes its own labels and acknowledges the fence. */ }\n    cleanSocketDirectory();\n    process.chdir(launch.cwd);`,
      `    lptStage = "label-update";\n    try {\n      const openingNotice = reason === FALLBACK_NOTICE\n        ? "Pi stopped. Opening the saved session in TUI…" : reason;\n      await run(launch.hc, ["label", launch.terminal, "--json", "herdr.rpc=", "herdr.pi=",\n        "herdr.rpc.transition=", "herdr.rpc.wait=", \`herdr.view=\${mode}\`, \`herdr.rpc.error=\${openingNotice}\`, \`herdr.rpc.attempt=\${attempt ?? ""}\`], "the Core label update");\n      lpt2793Marker("stage-label-update-ok");\n    } catch {\n      lpt2793Marker("stage-label-update-error");\n      /* The returning Pi publishes its own labels and acknowledges the fence. */\n    }\n    cleanSocketDirectory();\n    lptStage = "exec";\n    process.chdir(launch.cwd);`,
    ],
    [
      `    process.execve(launch.node ?? process.execPath, [launch.node ?? process.execPath, launch.entry, ...args, ...(continueTurn ? ["--herdr-workflow-recovery"] : [])], env);\n  } catch (error) {\n    if (cancellation.signal.aborted) return;\n    console.error(error instanceof Error ? error.message : "Could not reopen the saved Pi terminal safely.");\n    process.exit(1);\n  }`,
      `    lpt2793Marker("stage-exec-attempt");\n    process.execve(launch.node ?? process.execPath, [launch.node ?? process.execPath, launch.entry, ...args, ...(continueTurn ? ["--herdr-workflow-recovery"] : [])], env);\n  } catch (error) {\n    lpt2793Marker(\`stage-error-\${lptStage}\`);\n    if (cancellation.signal.aborted) return;\n    console.error(error instanceof Error ? error.message : "Could not reopen the saved Pi terminal safely.");\n    process.exit(1);\n  }`,
    ],
    [
      `function failed(reason) {\n  const note = launch.recovery?.note;`,
      `function failed(reason) {\n  lpt2793Marker("failed");\n  const note = launch.recovery?.note;`,
    ],
    [
      `    worker.once("exit", code => {\n      workerExited = true;\n      lostBroker(\`The GUI v2 broker exited (\${code})\${returning ? " during return to Pi" : ""}.\`);\n    });`,
      `    worker.once("exit", code => {\n      workerExited = true;\n      lpt2793Marker(\`worker-exit code=\${Number.isSafeInteger(code) ? code : "non-integer"}\`);\n      lostBroker(\`The GUI v2 broker exited (\${code})\${returning ? " during return to Pi" : ""}.\`);\n    });`,
    ],
  ];
  for (const [before, after] of replacements) {
    const parts = source.split(before);
    if (parts.length !== 2) throw new Error("Supervisor observation anchor is missing or not unique");
    source = parts[0] + after + parts[1];
  }
  await writeFile(supervisorPath, source);
}

async function writeReceipt(receipt: unknown, path: string) {
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, (JSON.stringify(receipt, null, 2) + "\n").slice(0, 262_144), { mode: 0o600 });
  } catch { /* Diagnostics must not replace the real test result. */ }
}

async function waitFailedSwitchTui(app: RealCore, name: string, terminal: Awaited<ReturnType<typeof launchTui>>, oldLabel: string,
  observe?: (record: TerminalRecord | undefined) => void) {
  return await until(async () => {
    const record = await app.get(name);
    if (observe) { try { observe(record); } catch { /* observation only */ } }
    if (!record || record.state !== "live") return;
    const note = record.labels["herdr.rpc.error"];
    if (record.labels["herdr.view"] !== "tui" || record.labels["herdr.rpc"] || note !== "Pi stopped. Opening the saved session in TUI…") return;
    let pi: PiLabel;
    try { pi = JSON.parse(record.labels["herdr.pi"] ?? "") as PiLabel; } catch { return; }
    if (!pi || pi.rpcOwner || !pi.socket || !pi.token || pi.session !== terminal.sessionId || record.labels["herdr.pi"] === oldLabel) return;
    return { record, pi };
  }, "reopened TUI after failed switch", 60_000) as { record: TerminalRecord; pi: PiLabel };
}

const copyRuntimeBroker = (runtime: string) => join(dirname(dirname(runtime)), "scripts/serve-herdr-rpc-preview.ts");

describe.skipIf(!available)("switching a real Pi TUI to GUI v2 on real Core and Pi", () => {
  it("runs !ls as a real shell command after switching a visible pane to GUI v2", async () => {
    const app = await setup();
    const terminal = await launchTui(app);
    const switched = await switchTuiToGui(app, terminal);
    expect(switched.pid).toBeGreaterThan(0);
    const { record, route } = await app.waitRoute(terminal.name);
    expect(record.labels["herdr.view"]).toBe("gui-v2");
    expect(route.socket).toMatch(/^\/tmp\/pi-rpc-preview-[A-Za-z0-9]{6}\/s$/);
    const client = await connectRoute(route.socket);
    try {
      expect(await client.request("prompt", { message: "!ls" })).toMatchObject({ exitCode: 0 });
    } finally { client.close(); }
    const entry = await until(() => {
      const text = readFileSync(terminal.sessionFile, "utf8");
      if (!text.includes('"role":"bashExecution"')) return;
      const entries = text.trim().split("\n").map(line => JSON.parse(line) as { type?: string; message?: { role?: string; command?: string; output?: string; exitCode?: number } });
      return entries.find(item => item.type === "message" && item.message?.role === "bashExecution");
    }, "real Pi bash execution", 30_000);
    expect(entry.message?.command).toBe("ls");
    expect(entry.message?.exitCode).toBe(0);
    expect(entry.message?.output).toContain(`session-${terminal.sessionId}.jsonl`);
  }, 90_000);

  it("returns to the same real Pi TUI with the selected model and thinking after GUI v2", async () => {
    const app = await setup();
    const terminal = await launchTui(app);
    await switchTuiToGui(app, terminal);
    const { route } = await app.waitRoute(terminal.name);
    const client = await connectRoute(route.socket);
    try {
      const catalogue = await client.request("model-catalogue", { session: terminal.sessionId }) as { generation: string };
      await client.request("control", { request: { action: "scoped-model", model: "new/second", sessionId: terminal.sessionId, generation: catalogue.generation } });
      await client.request("control", { request: { action: "thinking", level: "high" } });
    } finally { client.close(); }
    const returned = await returnToTui(app, terminal.name, route, terminal.sessionId, route.pid);
    expect(returned.record.pid).toBe(route.owner);
    expect(returned.pi.session).toBe(terminal.sessionId);
    const argv = recordedArgv(app.agent, returned.pi.pid);
    expect(argv.slice(-4)).toEqual(["--model", "new/second", "--thinking", "high"]);
    expect(argv).toContain("--session");
    expect(argv[argv.indexOf("--session") + 1]).toBe(terminal.sessionFile);
  }, 90_000);

  it("reopens the saved real Pi TUI when the GUI v2 broker module cannot load", async () => {
    const app = await setup({
      copyRuntime: true,
      runtimeMutations: [async ({ runtime }) => { await rm(copyRuntimeBroker(runtime)); }],
    });
    const terminal = await launchTui(app);
    await waitTuiReady(app, terminal);
    const initialLabel = (await app.get(terminal.name))!.labels["herdr.pi"];
    await handoffTuiToGui(terminal.name, app);
    const returned = await waitFailedSwitchTui(app, terminal.name, terminal, initialLabel);
    expect(returned.record.labels["herdr.rpc.error"]).toBe("Pi stopped. Opening the saved session in TUI…");
    expect(diagnosticLines(app.agent, returned.record.address).some(line => /broker.*load/i.test(line.message))).toBe(true);
  }, 90_000);

  it("reopens the saved real Pi TUI when the GUI v2 broker exits during startup", async () => {
    const startedAt = Date.now();
    const observation: WaitObservation = { stateChanges: [] };
    const receiptPath = process.env.LPT2793_RECEIPT_PATH ?? join(process.cwd(), ".tmp", "lpt2793-switch-startup-exit-receipt.json");
    let app: RealCore | undefined;
    let terminal: Awaited<ReturnType<typeof launchTui>> | undefined;
    let initialPiLabel = "";
    let passed = false;
    let failure: unknown;
    try {
      app = await setup({
        copyRuntime: true,
        runtimeMutations: [async ({ runtime }) => {
          await writeFile(copyRuntimeBroker(runtime), "export function serveRpcPane() { process.exit(23); }\n");
          await installSupervisorObservation(runtime);
        }],
      });
      terminal = await launchTui(app);
      await waitTuiReady(app, terminal);
      const initialRecord = (await app.get(terminal.name))!;
      initialPiLabel = initialRecord.labels["herdr.pi"] ?? "";
      await handoffTuiToGui(terminal.name, app);
      const returned = await waitFailedSwitchTui(app, terminal.name, terminal, initialPiLabel,
        observeFailedSwitchWaiter(terminal, initialPiLabel, observation));
      expect(returned.record.labels["herdr.rpc.error"]).toBe("Pi stopped. Opening the saved session in TUI…");
      expect(diagnosticLines(app.agent, returned.record.address).some(line => /broker.*23/i.test(line.message))).toBe(true);
      passed = true;
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      const finalApp = app;
      const finalTerminal = terminal;
      let finalRecord: TerminalRecord | undefined;
      if (finalApp && finalTerminal) {
        try { finalRecord = await finalApp.get(finalTerminal.name); } catch { /* final read only */ }
      }
      const finalFields = finalTerminal
        ? safePaneFields(finalRecord, finalTerminal, initialPiLabel)
        : { present: false } as SafePaneFields;
      const diagnosticAddress = finalRecord?.address ?? observation.lastAddress;
      const markers: Array<{ at?: string; marker: string; code?: number | string }> = [];
      const workerExitCodes: number[] = [];
      let broker23DiagnosticPresent = false;
      let brokerLoadDiagnosticPresent = false;
      let paneFailureDiagnosticPresent = false;
      let diagnosticLineCount = 0;
      if (finalApp && diagnosticAddress) {
        try {
          const lines = diagnosticLines(finalApp.agent, diagnosticAddress);
          diagnosticLineCount = lines.length;
          for (const line of lines) {
            if (line.source === "lpt2793-stage" && typeof line.message === "string") {
              const match = /^marker=([a-z0-9-]+)(?: code=(-?\d+|non-integer))?$/.exec(line.message);
              if (!match) continue;
              const marker = match[1]!;
              if (match[2] !== undefined) {
                const code = match[2] === "non-integer" ? "non-integer" : Number(match[2]);
                markers.push({ at: line.at, marker, code });
                if (marker === "worker-exit" && typeof code === "number") workerExitCodes.push(code);
              } else {
                markers.push({ at: line.at, marker });
              }
            }
            if (line.source === "broker-load") brokerLoadDiagnosticPresent = true;
            if (line.source === "pane-failure" && typeof line.message === "string") {
              paneFailureDiagnosticPresent = true;
              if (/^The GUI v2 broker exited \(23\)/.test(line.message)) broker23DiagnosticPresent = true;
            }
          }
        } catch { /* Diagnostic read only. */ }
      }
      const tuiProbe = !passed && finalTerminal
        ? await probeSameSessionTui(finalFields, finalTerminal, finalRecord)
        : { attempted: false, ok: false };
      const visibleNotices = !passed && finalApp && finalTerminal
        ? await checkVisibleNotices(finalApp, finalTerminal)
        : { readOk: false, openingNoticeVisible: false, openedNoticeVisible: false };
      const errorMessage = failure instanceof Error ? failure.message : "";
      const errorClass = failure === undefined ? null
        : errorMessage === "Timed out waiting for reopened TUI after failed switch" ? "waiter-timeout"
        : failure instanceof Error ? failure.name : typeof failure;
      const stageOrder = ["stop", "worker-check", "reconcile", "lock", "label-update", "exec"];
      let furthestFallbackStage = "none";
      let stageError: string | null = null;
      for (const item of markers) {
        if (item.marker.startsWith("stage-")) {
          const stage = item.marker.slice("stage-".length).replace(/-(ok|timed-out|error|attempt)$/, "").replace(/^error-/, "");
          if (item.marker === "stage-exec-attempt") furthestFallbackStage = "exec";
          else if (item.marker.startsWith("stage-error-")) { stageError = stage; if (furthestFallbackStage === "none") furthestFallbackStage = stage; }
          else if (stageOrder.includes(stage) && stageOrder.indexOf(stage) > stageOrder.indexOf(furthestFallbackStage)) furthestFallbackStage = stage;
        }
      }
      await writeReceipt({
        schema: 1,
        case: "reopens the saved real Pi TUI when the GUI v2 broker exits during startup",
        caseExecuted: true,
        executedCaseCount: 1,
        result: passed ? "passed" : "failed",
        errorClass,
        durationMs: Date.now() - startedAt,
        waiterStateChanges: observation.stateChanges,
        finalPane: finalFields,
        supervisor: {
          markers, workerExitCodes, furthestFallbackStage, stageError,
          broker23DiagnosticPresent, brokerLoadDiagnosticPresent, paneFailureDiagnosticPresent, diagnosticLineCount,
        },
        tuiProbe,
        visibleNotices,
        receiptPath,
      }, receiptPath);
    }
  }, 90_000);
});
