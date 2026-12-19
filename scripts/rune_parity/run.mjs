#!/usr/bin/env node
// LPT-3061 common numeric parity harness for plain Rune vs JS-driven Rune.
// Runs inside an admitted native job on the Windows worker, on the job's private desktop.
// It never opens/reads the session file, never takes screenshots, and prints
// only a compact numeric summary. Raw numeric JSONL lives only in job scratch
// and is deleted before exit. No artifacts are written to git or result dirs.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const scripts = path.join(repo, "scripts/rune_parity");
const args = parseArgs(process.argv.slice(2));
const env = process.env;
const mode = args.mode || "synthetic";
const synthetic = mode === "synthetic";
const uiaTextProof = args["uia-text-proof"] === true;
if (uiaTextProof && !synthetic) throw new Error("--uia-text-proof is synthetic-only");
if (!synthetic && mode !== "real") throw new Error("mode must be synthetic or real");
if (!synthetic && !args["allow-real"] && args.allowReal !== "true") {
  throw new Error("real mode requires explicit --allow-real after manager GO");
}
const desktop = env.PI_NATIVE_DESKTOP || args.desktop;
const desktopTool = env.PI_NATIVE_DESKTOP_TOOL;
if (!desktop || !desktopTool) throw new Error("set PI_NATIVE_DESKTOP and PI_NATIVE_DESKTOP_TOOL in a private native job");
if (!env.PI_NATIVE_WINDOWS_TMP) throw new Error("must run in a native job with PI_NATIVE_WINDOWS_TMP");
const winTmpWsl = toWsl(env.PI_NATIVE_WINDOWS_TMP);
const winTmpWin = toWin(winTmpWsl);
const PS_WIN = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const PS_WSL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";

const variantAlias = {
  rune: "plain-rune",
  "plain-rune": "plain-rune",
  "quickjs-rune": "quickjs-rune",
  "quickjs-rune-jit": "quickjs-rune-jit",
  "quickjs-jit": "quickjs-rune-jit",
  "jit-on": "quickjs-rune-jit",
  "quickjs-rune-jit-off": "quickjs-rune-jit-off",
  "quickjs-jit-off": "quickjs-rune-jit-off",
  "jit-off": "quickjs-rune-jit-off",
};
const requestedVariants = String(args.variants || "plain-rune,quickjs-rune")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => variantAlias[s] || s);
const variantDefs = {
  "plain-rune": { exe: "lpt3057-rune.exe", args: [], jit: null },
  "quickjs-rune": { exe: "lpt3061-quickjs-rune.exe", args: [], jit: "on" },
  "quickjs-rune-jit": { exe: "lpt3061-quickjs-rune.exe", args: [], jit: "on" },
  "quickjs-rune-jit-off": {
    exe: "lpt3061-quickjs-rune.exe",
    args: ["--jit=off"],
    jit: "off",
  },
};
for (const v of requestedVariants) {
  if (!variantDefs[v]) throw new Error(`unknown variant: ${v}`);
}
const streamMs = Number(args.streamMs || 3500);
const wheelIntervalMs = Number(args.wheelIntervalMs || 15);
const resizeW = Number(args.resizeWidth || 1120);
const resizeH = Number(args.resizeHeight || 720);
const suffix = String(env.PI_NATIVE_RUN_ID || `local-${Date.now()}`)
  .replace(/[^A-Za-z0-9_-]/g, "")
  .slice(-20);
const runRootWsl = path.join(winTmpWsl, "parity", suffix);
fs.mkdirSync(runRootWsl, { recursive: true, mode: 0o700 });

let activeApp = null;
const scratchDirs = [runRootWsl];

function parseArgs(list) {
  const out = {};
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (!a.startsWith("--")) continue;
    const k = a.slice(2);
    const next = list[i + 1];
    if (next === undefined || next.startsWith("--")) out[k] = true;
    else {
      out[k] = next;
      i++;
    }
  }
  return out;
}

function runSync(cmd, argv, opts = {}) {
  const r = spawnSync(cmd, argv, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...opts,
  });
  if (r.error) throw r.error;
  return r;
}
function runAsync(cmd, argv, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, argv, { stdio: ["ignore", "pipe", "pipe"], ...opts });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d) => (stdout += d));
    child.stderr?.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("exit", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function toWin(p) {
  if (/^[A-Za-z]:[\\/]/.test(p)) return p.replace(/\//g, "\\");
  const r = runSync("wslpath", ["-w", p]);
  if (r.status !== 0) throw new Error("wslpath -w failed");
  return r.stdout.trim();
}
function toWsl(p) {
  if (p.startsWith("/")) return p;
  const r = runSync("wslpath", ["-u", p]);
  if (r.status !== 0) throw new Error("wslpath -u failed");
  return r.stdout.trim();
}
function redact(s) {
  return String(s)
    .replace(/[A-Za-z]:\\[^\s"']+/g, "<path>")
    .replace(/\/mnt\/[A-Za-z]\/[^\s"']+/g, "<path>")
    .replace(/\/home\/[^\s"']+/g, "<path>")
    .replace(/\/tmp\/[^\s"']+/g, "<path>")
    .slice(0, 300);
}
function sha256File(p) {
  return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}
function sanitizeTag(s) {
  return String(s).replace(/[^A-Za-z0-9._-]/g, "_");
}
function appendWslEnv(prev, name) {
  if (!prev) return name;
  const parts = prev.split(":");
  return parts.includes(name) || parts.includes(`${name}/w`) ? prev : `${prev}:${name}`;
}

function desktopCmd(sub, argv, opts = {}) {
  const r = runSync("bash", [desktopTool, sub, ...argv], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...opts,
  });
  if (r.status !== 0) throw new Error(`private desktop ${sub} failed`);
  const text = r.stdout.trim();
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}
function desktopWindows() {
  const r = runSync("bash", [desktopTool, "windows", "--desktop", desktop], { encoding: "utf8" });
  if (r.status !== 0) return [];
  try {
    const parsed = JSON.parse(r.stdout);
    return Array.isArray(parsed.windows) ? parsed.windows : [];
  } catch {
    return [];
  }
}
async function waitWindow(pid, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const wins = desktopWindows().filter(
      (w) => Number(w.pid) === Number(pid) && w.visible && w.width > 200 && w.height > 200 && !w.iconic,
    );
    if (wins.length) {
      wins.sort((a, b) => b.width * b.height - a.width * a.height);
      return wins[0];
    }
    await sleep(100);
  }
  throw new Error("window not found");
}
function killPid(pid) {
  if (!pid) return true;
  try {
    const r = runSync(PS_WSL, [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$p = Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue; if ($p) { try { $p.Kill() } catch {} }; for ($i = 0; $i -lt 30; $i++) { if (-not (Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue)) { exit 0 }; Start-Sleep -Milliseconds 100 }; exit 1`,
    ]);
    return r.status === 0;
  } catch {
    return false;
  }
}
async function runOnDesktop(scriptName, argv, extraEnv = {}) {
  const scriptWin = toWin(path.join(scripts, scriptName));
  const r = await runAsync("bash", [
    desktopTool,
    "run",
    "--desktop",
    desktop,
    "--join",
    "--timeout",
    "60s",
    "--propagate-exit",
    "--",
    PS_WIN,
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    scriptWin,
    ...argv,
  ], { env: { ...env, ...extraEnv } });
  if (r.code !== 0) throw new Error(`${scriptName} failed`);
  return r;
}
function scratchFile(name) {
  return toWin(path.join(runRootWsl, sanitizeTag(`${suffix}-${name}`)));
}
function readJsonFile(file) {
  return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
}

const privateInputDirWsl = path.join(winTmpWsl, "private-input");
const privateInputFileWsl = path.join(privateInputDirWsl, "input.jsonl");
async function waitPrivateInput(timeoutMs = 180000) {
  if (synthetic) return resolveSession();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const st = fs.lstatSync(privateInputFileWsl);
      if (st.isSymbolicLink()) throw new Error("private input must not be a symlink");
      if (st.isFile() && st.size > 0) {
        // Also require the neutral directory itself to be a real directory.
        const dir = fs.lstatSync(privateInputDirWsl);
        if (!dir.isDirectory() || dir.isSymbolicLink()) throw new Error("private input dir invalid");
        return privateInputFileWsl;
      }
    } catch (e) {
      if (e?.message?.includes("private input")) throw e;
    }
    await sleep(100);
  }
  throw new Error("timeout waiting for private ephemeral input");
}
function cleanupPrivateInput() {
  if (synthetic) return true;
  try {
    fs.rmSync(privateInputDirWsl, { recursive: true, force: true });
    return !fs.existsSync(privateInputDirWsl);
  } catch {
    return false;
  }
}

function resolveSession() {
  if (synthetic) {
    if (!args.session) throw new Error("synthetic mode requires --session");
    return fs.realpathSync(toWsl(args.session));
  }
  if (args.session) throw new Error("real mode forbids --session on the command line");
  let p = "";
  if (env.LPT3061_SESSION_POINTER_VALUE) {
    p = String(env.LPT3061_SESSION_POINTER_VALUE).trim();
  } else if (env.LPT3061_SESSION_POINTER_STDIN === "1") {
    p = fs.readFileSync(0, "utf8").split(/\r?\n/, 1)[0].trim();
  } else {
    const pointer = env.LPT3061_SESSION_POINTER || args["session-pointer"] || "";
    if (pointer) {
      try {
        p = fs.readFileSync(toWsl(pointer), "utf8").trim();
      } catch {
        throw new Error("cannot read session pointer");
      }
    } else if (env.LPT3061_SESSION_FILE || env.LPT3061_SESSION) {
      p = env.LPT3061_SESSION_FILE || env.LPT3061_SESSION;
    }
  }
  if (!p) throw new Error("real session path not provided by private pointer");
  return p;
}

function makeParsedAccumulator(file) {
  const wslFile = toWsl(file);
  return () => {
    let text = "";
    try {
      text = fs.readFileSync(wslFile, "utf8");
    } catch {
      return { events: [], malformed: 0 };
    }
    const events = [];
    let malformed = 0;
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        events.push(JSON.parse(line));
      } catch {
        malformed++;
      }
    }
    return { events, malformed };
  };
}
async function waitFor(readEvents, predicate, timeoutMs = 25000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const parsed = readEvents();
    if (predicate(parsed.events)) return parsed;
    await sleep(80);
  }
  throw new Error(`timeout waiting for ${label}`);
}

async function launchVariant(variant, scenario, speed, sessionPath, fixturesDir) {
  const def = variantDefs[variant];
  const exeWsl = path.join(winTmpWsl, "bin", def.exe);
  if (!fs.existsSync(exeWsl)) throw new Error(`missing built binary for ${variant}`);
  const exeWin = toWin(exeWsl);
  const tag = `${variant}-${scenario}`;
  const dirWsl = path.join(runRootWsl, sanitizeTag(tag));
  fs.mkdirSync(dirWsl, { recursive: true, mode: 0o700 });
  scratchDirs.push(dirWsl);
  const parityFileWin = toWin(path.join(dirWsl, "parity.jsonl"));
  const parityFileWsl = toWsl(parityFileWin);
  const fixturesWin = toWin(fixturesDir || path.join(repo, "fixtures"));
  const sessionWin = toWin(sessionPath);
  const appArgs = [
    "--fixtures-dir",
    fixturesWin,
    "--session",
    sessionWin,
    "--scenario",
    scenario,
    "--speed",
    String(speed),
    ...def.args,
  ];
  if (scenario !== "history") appArgs.push("--autoplay");
  const launchEnv = {
    ...env,
    LPT3061_PARITY_OUT: parityFileWin,
    WSLENV: appendWslEnv(env.WSLENV, "LPT3061_PARITY_OUT"),
  };
  // Per-view JIT diagnostic accounting is synthetic-only; real paired runs
  // keep both arms at the same minimal instrumentation overhead.
  delete launchEnv.LPT3061_JIT_CALL_DIAG;
  if (synthetic) {
    launchEnv.LPT3061_JIT_CALL_DIAG = "1";
    launchEnv.WSLENV = appendWslEnv(launchEnv.WSLENV, "LPT3061_JIT_CALL_DIAG");
  }
  const start = desktopCmd(
    "start",
    ["--desktop", desktop, "--join", "--show", "1", "--", exeWin, ...appArgs],
    { env: launchEnv },
  );
  const pid = Number(start.pid);
  if (!pid) throw new Error("native start returned no pid");
  activeApp = { pid, parityFileWsl };
  const win = await waitWindow(pid);
  const readEvents = makeParsedAccumulator(parityFileWsl);
  const result = {
    variant,
    scenario,
    pid,
    hwnd: win.hwnd,
    window: win,
    parityFileWsl,
    readEvents,
    stop: async () => {
      const stopped = killPid(pid);
      if (stopped) activeApp = null;
      await sleep(150);
      if (!stopped) throw new Error("app cleanup failed");
    },
  };
  activeApp = result;
  return result;
}

function waitOpen(app, timeoutMs = 25000) {
  return waitFor(
    () => app.readEvents(),
    (events) => {
      const meta = events.find((e) => e?.type === "meta");
      const first = events.find((e) => e?.type === "open" && e?.phase === "first_frame_rows");
      const drawn = events.find((e) => e?.type === "frame" && e?.outcome === "drawn");
      return !!meta && !!first && !!drawn && Number(first.rows) > 0;
    },
    timeoutMs,
    "open first frame with rows",
  );
}

function wheel(app, notches, delta) {
  const outWin = scratchFile(`wheel-${Date.now()}`);
  const outWsl = toWsl(outWin);
  const w = Number(app.window.clientWidth || app.window.width || 1480);
  const h = Number(app.window.clientHeight || app.window.height || 912);
  const x = Math.round(w * 0.65);
  const y = Math.round(h * 0.5);
  return runOnDesktop("win-input.ps1", [
    "-Mode", "wheel",
    "-Hwnd", String(app.hwnd),
    "-Notches", String(notches),
    "-IntervalMs", String(wheelIntervalMs),
    "-Delta", String(delta),
    "-WheelX", String(x),
    "-WheelY", String(y),
    "-Out", outWin,
  ]).then(() => {
    try {
      return readJsonFile(outWsl);
    } catch {
      return { ok: true, notches };
    }
  });
}
async function uiaClick(app, name) {
  const outWin = scratchFile(`uia-${name.replace(/\W+/g, "_")}`);
  const outWsl = toWsl(outWin);
  await runOnDesktop("win-uia.ps1", [
    "-Hwnd", String(app.hwnd),
    "-Name", name,
    "-Out", outWin,
  ]);
  return readJsonFile(outWsl);
}
async function uiaTextSample(app, label, marker) {
  const outWin = scratchFile(`uia-text-${label}`);
  const outWsl = toWsl(outWin);
  await runOnDesktop("win-uia-text.ps1", [
    "-Hwnd", String(app.hwnd),
    "-Marker", marker,
    "-Out", outWin,
  ]);
  const r = readJsonFile(outWsl);
  return {
    text_nodes: r.text_nodes,
    nonempty_nodes: r.nonempty_nodes,
    blank_nodes: r.blank_nodes,
    total_chars: r.total_chars,
    marker_found: r.marker_found === true,
    marker_count: r.marker_count,
    ok: r.ok === true && r.marker_found === true && r.blank_nodes === 0 && r.total_chars > marker.length,
  };
}
async function resizeWindow(app, width, height, waitMs = 500) {
  const outWin = scratchFile(`resize-${Date.now()}`);
  const outWsl = toWsl(outWin);
  await runOnDesktop("win-window.ps1", [
    "-Hwnd", String(app.hwnd),
    "-Width", String(width),
    "-Height", String(height),
    "-WaitMs", String(waitMs),
    "-Out", outWin,
  ]);
  return readJsonFile(outWsl);
}

function sortedNums(values) {
  return values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
}
function round3(v) {
  return Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null;
}
function quantile(sorted, p) {
  if (!sorted.length) return null;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}
function stats(values) {
  const s = sortedNums(values);
  if (!s.length) return null;
  const mean = s.reduce((a, b) => a + b, 0) / s.length;
  return {
    count: s.length,
    min: round3(s[0]),
    p50: round3(quantile(s, 0.5)),
    p95: round3(quantile(s, 0.95)),
    p99: round3(quantile(s, 0.99)),
    max: round3(s[s.length - 1]),
    mean: round3(mean),
  };
}

function validateNumericPrivacy(events) {
  let badStrings = 0;
  const allowedString = /^[A-Za-z0-9_.:-]{1,64}$/;
  const walk = (v) => {
    if (typeof v === "string") {
      if (!allowedString.test(v)) badStrings++;
      return;
    }
    if (Array.isArray(v)) {
      for (const x of v) walk(x);
      return;
    }
    if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        if (!allowedString.test(k)) badStrings++;
        walk(x);
      }
    }
  };
  for (const e of events) walk(e);
  return { valid: badStrings === 0, bad_strings: badStrings };
}

function summarizeOpen(events) {
  const begin = events.find((e) => e?.type === "open" && e?.phase === "begin");
  const parsed = events.find((e) => e?.type === "open" && e?.phase === "parsed");
  const first = events.find((e) => e?.type === "open" && e?.phase === "first_frame_rows");
  if (!begin && !parsed && !first) return null;
  const js = summarizeOpJs(events, "open");
  return {
    begin_action: begin?.action ?? null,
    begin_at_ms: begin?.at_ms ?? null,
    parse_ms: parsed?.parse_ms ?? null,
    parsed_rows: parsed?.rows ?? null,
    first_frame_ms: first?.ms ?? null,
    first_frame_rows: first?.rows ?? null,
    first_frame_seq: first?.seq ?? null,
    js_available: js.available,
    js_ms: js.js_ms,
    js_calls: js.js_calls,
    js_by_stage: js.js_by_stage,
    js_start_ms: js.js_start_ms,
    js_end_ms: js.js_end_ms,
    js_span_ms: js.js_span_ms,
    js_note: js.js_note ?? null,
  };
}

function summarizeFrames(events, activeStart, activeEnd) {
  const frames = events
    .filter((e) => e?.type === "frame" && e?.outcome === "drawn" && typeof e.at_ms === "number")
    .filter((e) => (activeStart == null || e.at_ms >= activeStart) && (activeEnd == null || e.at_ms <= activeEnd));
  const presented = new Map();
  for (const e of events) {
    if (e?.type === "presented" && typeof e.presented_at_ms === "number") {
      presented.set(e.seq, e.presented_at_ms);
    }
  }
  const presentedCount = frames.filter((f) => presented.has(f.seq)).length;
  const usePresented = presentedCount >= 2;
  const stamps = [];
  for (const f of frames) {
    if (usePresented) {
      if (presented.has(f.seq)) stamps.push({ t: presented.get(f.seq), seq: f.seq });
    } else if (typeof f.at_ms === "number") {
      stamps.push({ t: f.at_ms, seq: f.seq });
    }
  }
  stamps.sort((a, b) => a.seq - b.seq);
  const intervals = [];
  for (let i = 1; i < stamps.length; i++) {
    const dt = stamps[i].t - stamps[i - 1].t;
    if (dt > 0) intervals.push(dt);
  }
  const ist = stats(intervals);
  const windowMs =
    stamps.length >= 2 ? round3(stamps[stamps.length - 1].t - stamps[0].t) : null;
  return {
    drawn_frames: frames.length,
    presented_frames: presentedCount,
    interval_source: usePresented ? "presented_at_ms" : "encoded_at_ms",
    window_ms: windowMs,
    intervals_ms: ist,
    fps: ist && ist.mean > 0 ? round3(1000 / ist.mean) : null,
    update_ms: stats(frames.map((f) => f.update_ms)),
    encode_ms: stats(frames.map((f) => f.encode_ms)),
    gpu_us: stats(frames.map((f) => f.gpu_us)),
    paint_passes: stats(frames.map((f) => f.paint_passes)),
  };
}

function summarizeActiveWindows(events, windows) {
  const boxed = (Array.isArray(windows?.[0]) ? windows : [windows]).filter(
    (w) => Array.isArray(w) && typeof w[0] === "number" && typeof w[1] === "number" && w[1] >= w[0],
  );
  const presented = new Map();
  for (const e of events) {
    if (e?.type === "presented" && typeof e.presented_at_ms === "number") presented.set(e.seq, e.presented_at_ms);
  }
  const drawn = events.filter(
    (e) => e?.type === "frame" && e?.outcome === "drawn" && typeof e.at_ms === "number",
  );
  const inWindows = drawn.filter((f) => boxed.some(([a, b]) => f.at_ms >= a && f.at_ms <= b));
  const presentedCount = inWindows.filter((f) => presented.has(f.seq)).length;
  const usePresented = presentedCount >= 2;
  const intervals = [];
  let timelineFrames = 0;
  for (const [start, end] of boxed) {
    const raw = drawn.filter((f) => f.at_ms >= start && f.at_ms <= end);
    const timeline = (usePresented ? raw.filter((f) => presented.has(f.seq)) : raw)
      .map((f) => ({ seq: f.seq, t: usePresented ? presented.get(f.seq) : f.at_ms }))
      .sort((a, b) => a.seq - b.seq);
    timelineFrames += timeline.length;
    for (let i = 1; i < timeline.length; i++) {
      const dt = timeline[i].t - timeline[i - 1].t;
      if (dt > 0) intervals.push(dt);
    }
  }
  const st = stats(intervals);
  const span = intervals.reduce((a, b) => a + b, 0);
  return {
    windows: boxed.map(([a, b]) => ({ start_ms: round3(a), end_ms: round3(b), span_ms: round3(b - a) })),
    drawn_frames_in_windows: inWindows.length,
    presented_frames: presentedCount,
    active_frames: timelineFrames,
    timeline_source: usePresented ? "presented_at_ms" : "encoded_at_ms",
    active_span_ms: round3(span),
    intervals_count: intervals.length,
    intervals_ms: st,
    fps: st && st.mean > 0 ? round3(1000 / st.mean) : null,
    note: "one timebase only: presented_at_ms when at least two drawn frames in windows have it, otherwise encoded_at_ms; frames without numeric presented_at_ms excluded from the presented timeline; consecutive timeline frames within each window, gaps between windows excluded",
  };
}
function activeWheelClusters(events, gapMs = 100) {
  const direct = events
    .filter((e) => e?.type === "scroll" && e?.source === "direct" && typeof e.at_ms === "number")
    .map((e) => e.at_ms)
    .sort((a, b) => a - b);
  if (!direct.length) return [];
  const out = [];
  let a = direct[0], b = direct[0];
  for (let i = 1; i < direct.length; i++) {
    if (direct[i] - b <= gapMs) b = direct[i];
    else { out.push([a, b]); a = b = direct[i]; }
  }
  out.push([a, b]);
  return out;
}

function summarizeOpJs(events, op) {
  const spans = events.filter(
    (e) =>
      e?.type === "stage" &&
      e.op === op &&
      e.scope === "js" &&
      typeof e.dur_ms === "number" &&
      Number.isFinite(e.dur_ms),
  );
  if (!spans.length) {
    return {
      available: false,
      js_ms: null,
      js_calls: 0,
      js_by_stage: {},
      js_start_ms: null,
      js_end_ms: null,
      js_span_ms: null,
    };
  }
  const byStage = {};
  let total = 0;
  let start = Infinity;
  let end = -Infinity;
  for (const e of spans) {
    total += Math.max(0, e.dur_ms);
    const stage = String(e.stage ?? "unknown");
    if (!byStage[stage]) byStage[stage] = { calls: 0, total_ms: 0, max_ms: 0 };
    const rec = byStage[stage];
    rec.calls++;
    rec.total_ms = round3(rec.total_ms + Math.max(0, e.dur_ms));
    rec.max_ms = Math.max(rec.max_ms, e.dur_ms);
    if (typeof e.start_ms === "number" && Number.isFinite(e.start_ms)) {
      start = Math.min(start, e.start_ms);
    }
    if (typeof e.end_ms === "number" && Number.isFinite(e.end_ms)) {
      end = Math.max(end, e.end_ms);
    }
  }
  return {
    available: true,
    js_ms: round3(total),
    js_calls: spans.length,
    js_by_stage: Object.fromEntries(
      Object.entries(byStage).sort((a, b) => a[0].localeCompare(b[0])),
    ),
    js_start_ms: Number.isFinite(start) ? round3(start) : null,
    js_end_ms: Number.isFinite(end) ? round3(end) : null,
    js_span_ms:
      Number.isFinite(start) && Number.isFinite(end)
        ? round3(Math.max(0, end - start))
        : null,
    js_note:
      "operation-bounded JS stage spans (stage.op matches); synchronous non-overlapping JS calls only, wait/idle frames excluded",
  };
}

function summarizeActiveWatchdog(events, phases, thresholdMs = 2000) {
  const phaseDefs = (Array.isArray(phases) ? phases : [])
    .map((p) => ({
      name: p?.name || "phase",
      windows: (Array.isArray(p?.windows) ? p.windows : [])
        .filter(
          (w) =>
            Array.isArray(w) &&
            typeof w[0] === "number" &&
            typeof w[1] === "number" &&
            w[1] > w[0],
        )
        .map(([a, b]) => [round3(a), round3(b)]),
    }))
    .filter((p) => p.windows.length > 0);
  const presented = new Map();
  for (const e of events) {
    if (e?.type === "presented" && typeof e.presented_at_ms === "number" && e.seq != null) {
      presented.set(e.seq, e.presented_at_ms);
    }
  }
  const drawn = events
    .filter(
      (e) =>
        e?.type === "frame" &&
        e?.outcome === "drawn" &&
        typeof e.at_ms === "number" &&
        Number.isFinite(e.at_ms),
    )
    .sort((a, b) => a.seq - b.seq);
  const inAnyWindow = (f) =>
    phaseDefs.some((p) => p.windows.some(([a, b]) => f.at_ms >= a && f.at_ms <= b));
  const presentedInWindows = drawn.filter(
    (f) => inAnyWindow(f) && presented.has(f.seq),
  ).length;
  const usePresented = presentedInWindows >= 2;
  const clock = usePresented ? "presented_at_ms" : "encoded_at_ms";
  const gaps = [];
  const phaseOut = [];
  for (const p of phaseDefs) {
    let phaseMax = null;
    let phaseGaps = 0;
    for (const [a, b] of p.windows) {
      const frames = drawn
        .filter((f) => f.at_ms >= a && f.at_ms <= b)
        .map((f) => ({
          seq: f.seq,
          t: usePresented ? presented.get(f.seq) : f.at_ms,
        }))
        .filter((f) => typeof f.t === "number" && Number.isFinite(f.t))
        .sort((x, y) => x.t - y.t || x.seq - y.seq);
      const add = (boundary, gapStart, gapEnd, prevSeq, curSeq) => {
        if (
          typeof gapStart !== "number" ||
          typeof gapEnd !== "number" ||
          !Number.isFinite(gapStart) ||
          !Number.isFinite(gapEnd) ||
          gapEnd < gapStart
        ) {
          return;
        }
        const gap = {
          phase: p.name,
          boundary,
          window_start_ms: a,
          window_end_ms: b,
          gap_start_ms: round3(gapStart),
          gap_end_ms: round3(gapEnd),
          gap_ms: round3(gapEnd - gapStart),
          prev_seq: prevSeq ?? null,
          cur_seq: curSeq ?? null,
          clock,
        };
        gaps.push(gap);
        phaseGaps++;
        if (phaseMax === null || gap.gap_ms > phaseMax) phaseMax = gap.gap_ms;
      };
      if (!frames.length) {
        add("no_frames", a, b, null, null);
        continue;
      }
      if (frames[0].t > a) add("leading", a, frames[0].t, null, frames[0].seq);
      for (let i = 1; i < frames.length; i++) {
        add("interior", frames[i - 1].t, frames[i].t, frames[i - 1].seq, frames[i].seq);
      }
      const last = frames[frames.length - 1];
      if (b > last.t) add("trailing", last.t, b, last.seq, null);
    }
    phaseOut.push({
      name: p.name,
      windows: p.windows.map(([a, b]) => ({ start_ms: a, end_ms: b })),
      gaps: phaseGaps,
      max_gap_ms: phaseMax,
    });
  }
  const sorted = gaps
    .slice()
    .sort((x, y) => y.gap_ms - x.gap_ms || x.gap_start_ms - y.gap_start_ms);
  const maxGap = sorted[0] ?? null;
  const over = sorted.filter((g) => g.gap_ms > thresholdMs);
  const windowSpan = phaseDefs.reduce(
    (sum, p) => sum + p.windows.reduce((s, [a, b]) => s + (b - a), 0),
    0,
  );
  return {
    threshold_ms: thresholdMs,
    evaluated: phaseDefs.length > 0,
    ok: phaseDefs.length > 0 && over.length === 0,
    clock,
    idle_excluded: true,
    active_span_ms: round3(windowSpan),
    phases: phaseOut,
    gap_samples: gaps.length,
    over_threshold_count: over.length,
    over_threshold: over.slice(0, 50),
    max_gap_ms: maxGap ? maxGap.gap_ms : null,
    max_gap_window: maxGap ? { ...maxGap } : null,
    note:
      "active phase windows only (idle, wait and between-case time excluded); consecutive timeline frames plus leading window-start-to-first-frame, trailing last-frame-to-window-end and no-frame window gaps; one clock within each gap; any gap > threshold_ms fails the run and is reported",
  };
}

const JIT_SNAPSHOT_FIELDS = [
  "jit_installed",
  "jit_tier2_entries",
  "jit_native_entries",
  "jit_native_acquisitions",
  "jit_osr_entries",
  "jit_queued",
  "jit_compile_failures",
];
const JIT_VIEW_NAMES = ["messageNode", "sidebar", "root", "reset", "delta", "setLive"];

function summarizeQuickjsJit(events, meta) {
  const config =
    meta && typeof meta.jit_enabled === "boolean"
      ? {
          enabled: meta.jit_enabled,
          call_threshold:
            typeof meta.jit_call_threshold === "number" ? meta.jit_call_threshold : null,
          loop_threshold:
            typeof meta.jit_loop_threshold === "number" ? meta.jit_loop_threshold : null,
          tier_policy:
            typeof meta.jit_tier_policy === "string" ? meta.jit_tier_policy : null,
          workers: typeof meta.jit_workers === "number" ? meta.jit_workers : null,
          max_queue_len:
            typeof meta.jit_max_queue_len === "number" ? meta.jit_max_queue_len : null,
          native_enabled:
            typeof meta.jit_native_enabled === "boolean" ? meta.jit_native_enabled : null,
        }
      : null;
  const q = events.filter((e) => e?.type === "quickjs");
  const snapshots = q.filter(
    (e) =>
      typeof e.jit_native_enabled === "boolean" &&
      JIT_SNAPSHOT_FIELDS.every(
        (k) => typeof e[k] === "number" && Number.isFinite(e[k]),
      ),
  );
  if (!q.length || !snapshots.length) {
    return {
      available: false,
      config,
      events: q.length,
      frames_with_jit_fields: snapshots.length,
      views_available: false,
      views: {},
      missing_views: JIT_VIEW_NAMES.slice(),
      note: "no quickjs events with numeric cumulative JIT fields",
    };
  }
  const pick = (e) => {
    const out = { jit_native_enabled: e.jit_native_enabled === true };
    for (const k of JIT_SNAPSHOT_FIELDS) out[k] = e[k];
    return out;
  };
  const first = pick(snapshots[0]);
  const last = pick(snapshots[snapshots.length - 1]);
  const delta = {};
  const max = {};
  for (const k of JIT_SNAPSHOT_FIELDS) {
    delta[k] = round3(last[k] - first[k]);
    max[k] = Math.max(...snapshots.map((e) => e[k]));
  }
  const views = {};
  let framesWithViews = 0;
  for (const e of q) {
    if (!e.jit_views || typeof e.jit_views !== "object" || Array.isArray(e.jit_views)) continue;
    framesWithViews++;
    for (const [name, raw] of Object.entries(e.jit_views)) {
      if (!raw || typeof raw !== "object") continue;
      const calls = typeof raw.calls === "number" ? raw.calls : 0;
      const ned =
        typeof raw.native_entries_delta === "number" ? raw.native_entries_delta : 0;
      const nad =
        typeof raw.native_acquisitions_delta === "number"
          ? raw.native_acquisitions_delta
          : 0;
      if (!views[name]) {
        views[name] = {
          calls: 0,
          native_entries_delta: 0,
          native_acquisitions_delta: 0,
          frames_with_calls: 0,
          frames_with_native_entries: 0,
          max_per_frame_calls: 0,
          max_per_frame_native_entries: 0,
        };
      }
      const v = views[name];
      v.calls = round3(v.calls + calls);
      v.native_entries_delta = round3(v.native_entries_delta + ned);
      v.native_acquisitions_delta = round3(v.native_acquisitions_delta + nad);
      if (calls > 0) v.frames_with_calls++;
      if (ned > 0) v.frames_with_native_entries++;
      v.max_per_frame_calls = Math.max(v.max_per_frame_calls, calls);
      v.max_per_frame_native_entries = Math.max(v.max_per_frame_native_entries, ned);
    }
  }
  const sortedViews = Object.fromEntries(
    Object.entries(views).sort((a, b) => a[0].localeCompare(b[0])),
  );
  const missingViews = JIT_VIEW_NAMES.filter((n) => !sortedViews[n]);
  return {
    available: true,
    config,
    events: q.length,
    frames_with_jit_fields: snapshots.length,
    frames_with_views: framesWithViews,
    views_available: framesWithViews > 0 && missingViews.length === 0,
    views: sortedViews,
    canonical_views: JIT_VIEW_NAMES.slice(),
    missing_views: missingViews,
    first,
    last,
    delta,
    max,
    note:
      "cumulative JIT counters are process-global snapshots at each quickjs frame; per-view deltas are observed around named host->JS call stacks (synthetic diagnostic only when present), not a per-function compile proof; JIT compiles asynchronously via poll",
  };
}

function spanUnionMs(spans) {
  const iv = spans
    .filter((x) => typeof x.start_ms === "number" && typeof x.end_ms === "number" && x.end_ms > x.start_ms)
    .map((x) => [x.start_ms, x.end_ms])
    .sort((a, b) => a[0] - b[0]);
  if (!iv.length) return 0;
  let total = 0, a = iv[0][0], b = iv[0][1];
  for (let i = 1; i < iv.length; i++) {
    if (iv[i][0] <= b) b = Math.max(b, iv[i][1]);
    else { total += b - a; a = iv[i][0]; b = iv[i][1]; }
  }
  return round3(total + b - a);
}
function summarizePerFrameWork(events, windows) {
  const wins = (Array.isArray(windows?.[0]) ? windows : [windows])
    .filter((w) => Array.isArray(w) && typeof w[0] === "number" && typeof w[1] === "number" && w[1] >= w[0]);
  const frames = events
    .filter((e) => e?.type === "frame" && e?.outcome === "drawn" && typeof e.at_ms === "number")
    .filter((f) => wins.some(([a, b]) => f.at_ms >= a && f.at_ms <= b))
    .sort((a, b) => a.seq - b.seq);
  const stagesBySeq = new Map();
  for (const e of events) {
    if (e?.type !== "stage" || e.seq == null) continue;
    const k = String(e.seq);
    if (!stagesBySeq.has(k)) stagesBySeq.set(k, []);
    stagesBySeq.get(k).push(e);
  }
  const arrays = {
    update_ms: [], encode_ms: [], total_work_ms: [],
    js_ms: [], bridge_ms: [], host_markdown_ms: [], rune_update_ms: [],
    update_other_ms: [], layout_ms: [], paint_ms: [],
  };
  const zeroByScope = { js: 0, bridge: 0, host_markdown: 0, rune_update: 0 };
  let zeroTotal = 0, overlapFrames = 0, lpOverlapFrames = 0, excessFrames = 0;
  let maxExcess = 0;
  for (const f of frames) {
    const spans = stagesBySeq.get(String(f.seq)) ?? [];
    const pick = (scope, stage) => spans.filter((e) => e.scope === scope && (stage == null || e.stage === stage));
    const sumDur = (list) => list.reduce((a, e) => a + (typeof e.dur_ms === "number" ? e.dur_ms : 0), 0);
    const upd = typeof f.update_ms === "number" ? Math.max(0, f.update_ms) : 0;
    const enc = typeof f.encode_ms === "number" ? Math.max(0, f.encode_ms) : 0;
    const jsSpans = pick("js"), bridgeSpans = pick("bridge"), hostSpans = pick("host", "markdown");
    const js = round3(sumDur(jsSpans)), bridge = round3(sumDur(bridgeSpans)), host = round3(sumDur(hostSpans));
    const childUnion = spanUnionMs([...jsSpans, ...bridgeSpans, ...hostSpans]);
    const childSum = round3(js + bridge + host);
    if (childSum > childUnion + 0.05) overlapFrames++;
    const runeUpdate = round3(Math.max(0, upd - childUnion));
    const layoutSpans = pick("rune", "layout"), paintSpans = pick("rune", "paint");
    const layout = spanUnionMs(layoutSpans), paintRaw = spanUnionMs(paintSpans);
    const lpUnion = spanUnionMs([...layoutSpans, ...paintSpans]);
    const lpOverlap = round3(Math.max(0, layout + paintRaw - lpUnion));
    if (lpOverlap > 0.05) lpOverlapFrames++;
    const paint = round3(Math.max(0, paintRaw - lpOverlap));
    const updateOther = round3(Math.max(0, upd - lpUnion));
    const phaseSum = round3(updateOther + layout + paint + enc);
    const work = round3(upd + enc);
    const excess = round3(Math.abs(phaseSum - work));
    if (excess > 0.05) excessFrames++;
    maxExcess = Math.max(maxExcess, excess);
    if (work === 0) zeroTotal++;
    arrays.update_ms.push(upd);
    arrays.encode_ms.push(enc);
    arrays.total_work_ms.push(work);
    arrays.js_ms.push(js);
    arrays.bridge_ms.push(bridge);
    arrays.host_markdown_ms.push(host);
    arrays.rune_update_ms.push(runeUpdate);
    arrays.update_other_ms.push(updateOther);
    arrays.layout_ms.push(layout);
    arrays.paint_ms.push(paint);
    if (js === 0) zeroByScope.js++;
    if (bridge === 0) zeroByScope.bridge++;
    if (host === 0) zeroByScope.host_markdown++;
    if (runeUpdate === 0) zeroByScope.rune_update++;
  }
  const st = (k) => stats(arrays[k]);
  return {
    frames: frames.length,
    windows: wins.map(([a, b]) => ({ start_ms: round3(a), end_ms: round3(b) })),
    zero_cost_frames: zeroTotal,
    zero_cost_by_scope: zeroByScope,
    total_work_ms: st("total_work_ms"),
    update_split: {
      update_ms: st("update_ms"),
      encode_ms: st("encode_ms"),
      js_ms: st("js_ms"),
      bridge_ms: st("bridge_ms"),
      host_markdown_ms: st("host_markdown_ms"),
      rune_update_ms: st("rune_update_ms"),
      child_scope_overlap_frames: overlapFrames,
      note: "js/bridge/host Markdown/rune_update are exclusive per seq; rune_update = update_ms - union(js,bridge,host spans); zero spans included as 0",
    },
    update_phase_split: {
      update_other_ms: st("update_other_ms"),
      layout_ms: st("layout_ms"),
      paint_ms: st("paint_ms"),
      layout_paint_overlap_frames: lpOverlapFrames,
      subcomponents_exceed_update_frames: excessFrames,
      max_excess_ms: round3(maxExcess),
      note: "nonoverlapping sum per seq = update_other + layout + paint(excl overlap) + encode; update_other = max(0, update_ms - union(layout,paint)); layout/paint are not added twice",
    },
    semantics: {
      clock: "renderer-thread wall-clock Instant elapsed; includes scheduling/preemption, not OS process CPU time and not GPU execution",
      work: "total_work_ms = update_ms + encode_ms = work through encoding finished; excludes all vsync/present waits and orchestration sleeps",
      update: "frame start through events/poll/view/layout/paint; encode_ms = update end through uploads/prepare/draw to encoding finished",
      scopes: "JS, bridge, host Markdown and Rune residual are non-overlapping inside update_ms; frames with no spans contribute explicit zeros",
    },
  };
}

function summarizeProcess(events, activeStart, activeEnd) {
  const procs = events
    .filter((e) => e?.type === "process")
    .filter((e) => (activeStart == null || e.at_ms >= activeStart) && (activeEnd == null || e.at_ms <= activeEnd));
  return {
    samples: procs.length,
    cpu_percent_one_core: stats(procs.map((e) => e.cpu_percent_one_core)),
    ram_bytes: stats(procs.map((e) => e.ram_bytes)),
  };
}

function summarizeSlowFrames(events, variant, phases) {
  const thresholdMs = 20;
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const drawn = events
    .filter((e) => e?.type === "frame" && e?.outcome === "drawn" && typeof e.at_ms === "number")
    .sort((a, b) => a.seq - b.seq);
  const allFrameEvents = events
    .filter((e) => e?.type === "frame" && typeof e.seq === "number")
    .sort((a, b) => a.seq - b.seq);
  const framePos = new Map();
  allFrameEvents.forEach((e, i) => { if (!framePos.has(e.seq)) framePos.set(e.seq, i); });
  const presented = new Map();
  const presentedEventSeqs = new Set();
  const presentedNullSeqs = new Set();
  for (const e of events) {
    if (e?.type !== "presented" || e.seq == null) continue;
    presentedEventSeqs.add(e.seq);
    if (typeof e.presented_at_ms === "number") presented.set(e.seq, e.presented_at_ms);
    else presentedNullSeqs.add(e.seq);
  }
  const presentationState = (seq, pres) => {
    if (pres != null) return "presented_at_ms";
    if (presentedEventSeqs.has(seq)) return "presented_event_null";
    return "no_presented_event";
  };
  const stagesBySeq = new Map();
  for (const e of events) {
    if (e?.type !== "stage" || e.seq == null) continue;
    const k = String(e.seq);
    if (!stagesBySeq.has(k)) stagesBySeq.set(k, []);
    stagesBySeq.get(k).push(e);
  }
  const qjsBySeq = new Map();
  let qjsEvents = 0;
  let qjsGcNumeric = 0;
  for (const e of events) {
    if (e?.type !== "quickjs") continue;
    qjsEvents++;
    if (e.seq != null) qjsBySeq.set(String(e.seq), e);
    if (typeof e.gc_ms === "number" && Number.isFinite(e.gc_ms)) qjsGcNumeric++;
  }
  const usePresented = drawn.filter((f) => presented.has(f.seq)).length >= 2;
  const timelineFrames = usePresented ? drawn.filter((f) => presented.has(f.seq)) : drawn;
  const stageCache = new Map();
  function frameStageBreakdown(seq, upd) {
    const key = `${seq}|${upd}`;
    if (stageCache.has(key)) return stageCache.get(key);
    const spans = (stagesBySeq.get(String(seq)) ?? []).filter(
      (e) => typeof e.dur_ms === "number" && typeof e.start_ms === "number" && typeof e.end_ms === "number",
    );
    const pick = (scope, stage) => spans.filter((e) => e.scope === scope && (stage == null || e.stage === stage));
    const sumDur = (list) => list.reduce((a, e) => a + e.dur_ms, 0);
    const jsSpans = pick("js");
    const bridgeSpans = pick("bridge");
    const markdownSpans = pick("host", "markdown");
    const hydrateSpans = spans.filter((e) => e.scope === "bridge" && e.stage === "hydrate");
    const lazySpans = spans.filter((e) => /(^|[._-])(lazy|hydrate)($|[._-])/i.test(String(e.stage)));
    const gcSpans = spans.filter(
      (e) => /(^|[._-])gc($|[._-])/i.test(String(e.stage)) || /(^|[._-])gc($|[._-])/i.test(String(e.scope)),
    );
    const layoutSpans = pick("rune", "layout");
    const paintSpans = pick("rune", "paint");
    const jsMs = round3(sumDur(jsSpans));
    const bridgeMs = round3(sumDur(bridgeSpans));
    const markdownMs = round3(sumDur(markdownSpans));
    const childUnion = spanUnionMs([...jsSpans, ...bridgeSpans, ...markdownSpans]);
    const runeResidual = round3(Math.max(0, upd - childUnion));
    const hydrateMs = hydrateSpans.length ? spanUnionMs(hydrateSpans) : 0;
    const lazyMs = lazySpans.length ? spanUnionMs(lazySpans) : 0;
    const gcMs = gcSpans.length ? spanUnionMs(gcSpans) : null;
    const layoutMs = layoutSpans.length ? spanUnionMs(layoutSpans) : 0;
    const paintMs = paintSpans.length ? spanUnionMs(paintSpans) : 0;
    const byName = {};
    for (const e of spans) {
      const n = `${e.scope}.${e.stage}`;
      byName[n] = round3((byName[n] ?? 0) + e.dur_ms);
    }
    const partitionSum = round3(jsMs + bridgeMs + markdownMs + runeResidual);
    const out = {
      js_ms: jsMs,
      gc_ms: gcMs,
      gc_available: gcMs !== null,
      bridge_ms: bridgeMs,
      lazy_ms: lazyMs,
      hydrate_ms: hydrateMs,
      markdown_ms: markdownMs,
      rune_layout_ms: layoutMs,
      rune_paint_ms: paintMs,
      rune_update_residual_ms: runeResidual,
      update_partition_exclusive_ms: {
        js_ms: jsMs,
        bridge_ms: bridgeMs,
        host_markdown_ms: markdownMs,
        rune_update_residual_ms: runeResidual,
        sum_ms: partitionSum,
        update_ms: round3(upd),
        excess_ms: round3(Math.abs(partitionSum - upd)),
      },
      nested_subsets_not_added: "lazy/hydrate are subsets of bridge; gc unknown without a separate hook; rune layout/paint are subsets of Rune update residual",
      by_name: byName,
    };
    stageCache.set(key, out);
    return out;
  }
  const sideCache = new Map();
  function frameSide(f) {
    if (sideCache.has(f.seq)) return sideCache.get(f.seq);
    const pres = presented.has(f.seq) ? presented.get(f.seq) : null;
    const presT = usePresented ? pres : (pres != null ? pres : num(f.at_ms));
    const upd = num(f.update_ms) ?? 0;
    const enc = num(f.encode_ms) ?? 0;
    const started = num(f.started_ms);
    const at = num(f.at_ms);
    const presReturned = num(f.present_returned_ms);
    const presentsAt = num(f.presents_at_ms);
    const q = qjsBySeq.get(String(f.seq));
    const qOut = q
      ? {
          row_requests: num(q.row_requests) ?? 0,
          native_builds: num(q.native_builds) ?? 0,
          js_builds: num(q.js_builds) ?? 0,
          js_hits: num(q.js_hits) ?? 0,
          hydrated_rows: num(q.hydrated_rows) ?? 0,
          hydrated_blocks: num(q.hydrated_blocks) ?? 0,
          hydrated_bytes: num(q.hydrated_bytes) ?? 0,
          appended_rows: num(q.appended_rows) ?? 0,
          gc_ms: num(q.gc_ms),
        }
      : null;
    const out = {
      seq: f.seq,
      started_ms: started,
      encoded_ms: at,
      presented_ms: pres,
      presented_t_ms: presT,
      presented_source: usePresented ? "presented_at_ms" : "encoded_at_ms",
      presentation_state: presentationState(f.seq, pres),
      update_ms: round3(upd),
      encode_ms: round3(enc),
      frame_work_ms: round3(upd + enc),
      encoded_span_ms: started != null && at != null ? round3(at - started) : null,
      present_returned_ms: presReturned,
      presents_at_ms: presentsAt,
      present_call_tail_ms:
        at != null && presReturned != null ? round3(Math.max(0, presReturned - at)) : null,
      presentation_tail_ms:
        at != null && pres != null ? round3(Math.max(0, pres - at)) : null,
      presented_minus_present_returned_ms:
        pres != null && presReturned != null ? round3(pres - presReturned) : null,
      presented_minus_presents_at_ms:
        pres != null && presentsAt != null ? round3(pres - presentsAt) : null,
      stages: frameStageBreakdown(f.seq, upd),
      quickjs: qOut,
    };
    sideCache.set(f.seq, out);
    return out;
  }
  const componentKeys = [
    "update_ms", "encode_ms", "frame_work_ms", "encoded_span_ms",
    "present_call_tail_ms", "presentation_tail_ms",
    "presented_minus_present_returned_ms", "presented_minus_presents_at_ms",
    "js_ms", "gc_ms", "bridge_ms", "lazy_ms", "hydrate_ms", "markdown_ms",
    "rune_layout_ms", "rune_paint_ms", "rune_update_residual_ms",
    "row_requests", "native_builds", "js_builds", "js_hits",
    "hydrated_rows", "hydrated_blocks", "hydrated_bytes", "appended_rows",
  ];
  function compact(vals) {
    const s = stats(vals);
    return s ? { count: s.count, min: s.min, p50: s.p50, p95: s.p95, max: s.max } : null;
  }
  function sideMetric(side, key) {
    if (side.stages[key] !== undefined) return num(side.stages[key]);
    if (key === "present_call_tail_ms" || key === "presentation_tail_ms" ||
        key === "presented_minus_present_returned_ms" || key === "presented_minus_presents_at_ms" ||
        key === "encoded_span_ms") {
      return num(side[key]);
    }
    if (side.quickjs && side.quickjs[key] !== undefined) return num(side.quickjs[key]);
    return num(side[key]);
  }
  function componentSummary(sides) {
    const component_stats = {};
    const max_by_component = {};
    for (const key of componentKeys) {
      const vals = sides.map((s) => sideMetric(s, key)).filter((v) => v != null);
      const cs = compact(vals);
      component_stats[key] = cs;
      max_by_component[key] = cs ? cs.max : null;
    }
    const gcKnown =
      sides.some((s) => sideMetric(s, "gc_ms") != null) || qjsGcNumeric > 0;
    return {
      component_stats,
      max_by_component,
      gc_available: gcKnown,
      gc_ms: gcKnown ? max_by_component.gc_ms : null,
      gc_note: gcKnown
        ? "numeric_gc_stage_present"
        : "unknown_no_separate_hook; JS durations include any internal GC",
    };
  }
  function framePairDetail(prev, cur, phase) {
    const prevSide = frameSide(prev);
    const curSide = frameSide(cur);
    const prevT = prevSide.presented_t_ms;
    const curT = curSide.presented_t_ms;
    const gapMs = prevT != null && curT != null ? round3(curT - prevT) : null;
    const curStart = curSide.started_ms;
    const prevPres = prevT;
    const curAt = curSide.encoded_ms;
    const curPres = curT;
    const outsideWaitSigned =
      curStart != null && prevPres != null ? round3(curStart - prevPres) : null;
    const outsideWait =
      outsideWaitSigned != null ? round3(Math.max(0, outsideWaitSigned)) : null;
    const curWork = curSide.frame_work_ms;
    const curPresentation =
      curAt != null && curPres != null ? round3(Math.max(0, curPres - curAt)) : null;
    const residual =
      gapMs != null && outsideWait != null && curPresentation != null
        ? round3(gapMs - outsideWait - curWork - curPresentation)
        : null;
    const pi = framePos.get(prev.seq);
    const ci = framePos.get(cur.seq);
    const between = pi != null && ci != null && ci > pi + 1 ? allFrameEvents.slice(pi + 1, ci) : [];
    const intermediateFrames = between.map((e) => ({ outcome: e.outcome ?? null, ...frameSide(e) }));
    return {
      phase,
      prev_seq: prev.seq,
      cur_seq: cur.seq,
      gap_ms: gapMs,
      intermediate_count: intermediateFrames.length,
      intermediate_frames: intermediateFrames,
      prev: prevSide,
      cur: curSide,
      attribution: {
        outside_frame_wait_ms: outsideWait,
        outside_frame_wait_signed_ms: outsideWaitSigned,
        cur_update_ms: curSide.update_ms,
        cur_encode_ms: curSide.encode_ms,
        cur_frame_work_ms: curWork,
        cur_presentation_tail_ms: curPresentation,
        cur_present_call_tail_ms: curSide.present_call_tail_ms,
        gap_residual_ms: residual,
        note: "outside_frame_wait = time from previous presentation to current update start; cur presentation tail = encoded to presented; residual = gap minus those and current update+encode (pipeline overlap or timestamp granularity)",
      },
    };
  }
  const phaseDefs = (Array.isArray(phases) ? phases : []).map((p, i) => ({
    name: (p && p.name) || `phase_${i}`,
    windows: (p && Array.isArray(p.windows) ? p.windows : [])
      .filter((w) => Array.isArray(w) && typeof w[0] === "number" && typeof w[1] === "number" && w[1] >= w[0])
      .map(([a, b]) => [round3(a), round3(b)]),
  }));
  const framePhase = new Map();
  for (const p of phaseDefs) {
    for (const f of drawn) {
      if (framePhase.has(f.seq)) continue;
      if (p.windows.some(([a, b]) => f.at_ms >= a && f.at_ms <= b)) framePhase.set(f.seq, p.name);
    }
  }
  const phaseByName = new Map(phaseDefs.map((p) => [p.name, p]));
  const pairsByPhase = new Map(phaseDefs.map((p) => [p.name, []]));
  const orchestrationPairs = [];
  for (let i = 1; i < timelineFrames.length; i++) {
    const prev = timelineFrames[i - 1];
    const cur = timelineFrames[i];
    const pp = framePhase.get(prev.seq);
    const cp = framePhase.get(cur.seq);
    if (pp && cp && pp === cp && phaseByName.has(pp)) {
      pairsByPhase.get(pp).push([prev, cur]);
    } else {
      orchestrationPairs.push([prev, cur]);
    }
  }
  function attributionSummary(details) {
    const vals = (fn) => details.map(fn).filter((v) => v != null);
    return {
      outside_frame_wait_ms: compact(vals((d) => d.attribution.outside_frame_wait_ms)),
      outside_frame_wait_signed_ms: compact(vals((d) => d.attribution.outside_frame_wait_signed_ms)),
      cur_frame_work_ms: compact(vals((d) => d.attribution.cur_frame_work_ms)),
      cur_presentation_tail_ms: compact(vals((d) => d.attribution.cur_presentation_tail_ms)),
      cur_present_call_tail_ms: compact(vals((d) => d.attribution.cur_present_call_tail_ms)),
      gap_residual_ms: compact(vals((d) => d.attribution.gap_residual_ms)),
    };
  }
  const phaseResults = [];
  const allSlow = [];
  let allActiveDetails = [];
  let allActiveSides = [];
  for (const p of phaseDefs) {
    const pairs = pairsByPhase.get(p.name) ?? [];
    const details = pairs
      .map(([prev, cur]) => framePairDetail(prev, cur, p.name))
      .filter((d) => d.gap_ms != null && d.gap_ms > 0);
    const sides = drawn
      .filter((f) => framePhase.get(f.seq) === p.name)
      .map((f) => frameSide(f));
    const gaps = details.map((d) => d.gap_ms);
    const slow = details.filter((d) => d.gap_ms > thresholdMs).sort((a, b) => b.gap_ms - a.gap_ms);
    const maxDetail = details.slice().sort((a, b) => b.gap_ms - a.gap_ms)[0] ?? null;
    const cs = componentSummary(sides);
    const phaseOut = {
      name: p.name,
      windows_ms: p.windows,
      active_frames: sides.length,
      active_intervals: gaps.length,
      intervals_ms: stats(gaps),
      max_gap_ms: maxDetail ? maxDetail.gap_ms : null,
      max_interval: maxDetail,
      active_intervals_over_20ms_count: slow.length,
      component_stats: cs.component_stats,
      max_by_component: cs.max_by_component,
      attribution_stats: attributionSummary(details),
      gc_available: cs.gc_available,
      gc_ms: cs.gc_ms,
      gc_note: cs.gc_note,
    };
    phaseResults.push(phaseOut);
    allActiveDetails = allActiveDetails.concat(details);
    allActiveSides = allActiveSides.concat(sides);
    allSlow.push(...slow);
  }
  const orchDetails = orchestrationPairs
    .map(([prev, cur]) => framePairDetail(prev, cur, "orchestration"))
    .filter((d) => d.gap_ms != null && d.gap_ms > 0);
  const orchStats = stats(orchDetails.map((d) => d.gap_ms));
  const orchMax = orchDetails.slice().sort((a, b) => b.gap_ms - a.gap_ms)[0] ?? null;
  const activeGaps = allActiveDetails.map((d) => d.gap_ms);
  const activeStats = stats(activeGaps);
  const activeMax = allActiveDetails.slice().sort((a, b) => b.gap_ms - a.gap_ms)[0] ?? null;
  const scenarioComponents = componentSummary(allActiveSides);
  const activeSlow = allSlow.sort((a, b) => b.gap_ms - a.gap_ms);
  return {
    variant,
    threshold_ms: thresholdMs,
    active_intervals_over_20ms: activeSlow,
    active_intervals_over_20ms_count: activeSlow.length,
    active_intervals_over_20ms_order: "gap_ms_desc",
    active_frames: allActiveSides.length,
    active_intervals: activeGaps.length,
    intervals_ms: activeStats,
    max_gap_ms: activeMax ? activeMax.gap_ms : null,
    max_interval: activeMax,
    max_by_component: scenarioComponents.max_by_component,
    component_stats: scenarioComponents.component_stats,
    attribution_stats: attributionSummary(allActiveDetails),
    phases: phaseResults,
    orchestration_gaps: {
      intervals_count: orchDetails.length,
      intervals_ms: orchStats,
      max_gap_ms: orchMax ? orchMax.gap_ms : null,
      over_20ms_count: orchDetails.filter((d) => d.gap_ms > thresholdMs).length,
      max_interval: orchMax,
      note: "consecutive presented intervals outside scenario active phase windows, including cross-phase/wait gaps; not attributed to active frames",
    },
    drawn_frames: drawn.length,
    timeline_frames: timelineFrames.length,
    timeline_source: usePresented ? "presented_at_ms" : "encoded_at_ms",
    presentation_records: {
      drawn_frames: drawn.length,
      numeric_presented_frames: drawn.filter((f) => presented.has(f.seq)).length,
      explicit_null_presented_frames: drawn.filter((f) => presentedNullSeqs.has(f.seq)).length,
      missing_presented_event_frames: drawn.filter((f) => !presentedEventSeqs.has(f.seq)).length,
      note: "explicit_null = a presented event exists with presented_at_ms null (toolkit reported no timestamp/skipped); missing_event = no presented event in this snapshot. Neither alone proves a dropped rendered frame; intermediate_frames lists encoded frames between presented endpoints with their presentation_state.",
    },
    quickjs_events: qjsEvents,
    quickjs_gc_numeric_events: qjsGcNumeric,
    gc_available: scenarioComponents.gc_available,
    gc_ms: scenarioComponents.gc_ms,
    gc_note: scenarioComponents.gc_note,
    semantics: {
      frames: "both sides of each interval are emitted with seq, encoded/presented timestamps, update/encode work, stage breakdown, and quickjs counters when present",
      slow_threshold_ms: thresholdMs,
      active: "consecutive timeline frames (presented_at_ms when available, otherwise encoded at_ms) whose at_ms fall in the same scenario active phase window",
      orchestration: "remaining consecutive presented intervals, including waits between batches and phases",
      nested: "lazy/hydrate are subsets of bridge; rune layout/paint are subsets of Rune residual; update_partition_exclusive_ms is the non-double-counted update partition; gc_ms is null when no separate GC stage exists",
    },
  };
}

function summarizeStreaming(events, variant = null) {
  const meta = events.find((e) => e?.type === "meta") || null;
  const fullAction = [...events].reverse().find((e) => e?.type === "action" && e?.action === "full_history");
  const progress = events.filter((e) => e?.type === "progress");
  const playingProgress = progress.filter((e) => e?.playing === true);
  const beforeFull = fullAction
    ? playingProgress.filter((e) => e.at_ms <= fullAction.at_ms)
    : playingProgress;
  let growth = null;
  if (beforeFull.length >= 2) {
    const first = beforeFull[0];
    const last = beforeFull[beforeFull.length - 1];
    const dtMs = last.at_ms - first.at_ms;
    const tokenDelta = last.tokens - first.tokens;
    growth = {
      samples: beforeFull.length,
      start_token: first.tokens,
      end_token: last.tokens,
      token_delta: tokenDelta,
      span_ms: round3(dtMs),
      tokens_per_second: dtMs > 0 ? round3((tokenDelta * 1000) / dtMs) : null,
      max_tokens: last.max_tokens,
      reached_end: last.tokens >= last.max_tokens,
    };
  }
  const activeStart = beforeFull.length ? beforeFull[0].at_ms : null;
  const activeEnd = beforeFull.length ? beforeFull[beforeFull.length - 1].at_ms : null;
  const firstDrawnAfter = fullAction
    ? events
        .filter((e) => e?.type === "frame" && e?.outcome === "drawn" && typeof e.at_ms === "number" && e.at_ms >= fullAction.at_ms)
        .sort((a, b) => a.at_ms - b.at_ms || a.seq - b.seq)[0] ?? null
    : null;
  const progressMaxAfter = fullAction
    ? progress.find((e) => e.at_ms >= fullAction.at_ms && e.tokens === e.max_tokens && e.max_tokens > 0) ?? null
    : null;
  const fullHistoryMs = fullAction && firstDrawnAfter
    ? round3(Math.max(0, firstDrawnAfter.at_ms - fullAction.at_ms))
    : null;
  const correlationPhases = [];
  if (activeStart != null && activeEnd != null) {
    correlationPhases.push({ name: "streaming_active", windows: [[activeStart, activeEnd]] });
  }
  if (fullAction && firstDrawnAfter) {
    correlationPhases.push({ name: "full_history", windows: [[fullAction.at_ms, firstDrawnAfter.at_ms]] });
  }
  const fullHistoryJs = summarizeOpJs(events, "full_history");
  const activeWatchdog = summarizeActiveWatchdog(events, correlationPhases, 2000);
  const quickjsJit = summarizeQuickjsJit(events, meta);
  const jitMeta = meta && typeof meta.jit_enabled === "boolean"
    ? {
        jit_enabled: meta.jit_enabled,
        jit_call_threshold: meta.jit_call_threshold,
        jit_loop_threshold: meta.jit_loop_threshold,
        jit_tier_policy: meta.jit_tier_policy,
        jit_workers: meta.jit_workers,
        jit_max_queue_len: meta.jit_max_queue_len,
        jit_native_enabled: meta.jit_native_enabled,
      }
    : {};
  return {
    meta: meta
      ? {
          variant: meta.variant,
          schema: meta.schema,
          scenario: meta.scenario,
          speed_requested: meta.speed_requested,
          speed_effective: meta.speed_effective,
          max_tokens: meta.max_tokens,
          rows: meta.rows,
          expand_control: meta.expand_control,
          win_w: meta.win_w,
          win_h: meta.win_h,
          ...jitMeta,
        }
      : null,
    open: summarizeOpen(events),
    frames: summarizeFrames(events, activeStart, activeEnd),
    per_frame_work: summarizePerFrameWork(
      events,
      activeStart != null && activeEnd != null ? [[activeStart, activeEnd]] : [],
    ),
    process: summarizeProcess(events, activeStart, activeEnd),
    stages: summarizeStages(
      events.filter(
        (e) =>
          e?.type === "stage" &&
          (activeStart == null || e.start_ms >= activeStart) &&
          (activeEnd == null || e.end_ms <= activeEnd),
      ),
    ),
    active_window_ms: activeStart != null && activeEnd != null ? round3(activeEnd - activeStart) : null,
    token_growth: growth,
    speed_1000_effective: meta?.speed_effective === 1000,
    full_history_at_max: fullAction
      ? {
          observed: !!firstDrawnAfter,
          action_at_ms: fullAction.at_ms,
          first_drawn_at_ms: firstDrawnAfter?.at_ms ?? null,
          first_drawn_seq: firstDrawnAfter?.seq ?? null,
          action_to_first_drawn_ms: fullHistoryMs,
          first_drawn_started_before_action:
            firstDrawnAfter && typeof firstDrawnAfter.started_ms === "number"
              ? firstDrawnAfter.started_ms <= fullAction.at_ms
              : null,
          progress_confirmed_max: progressMaxAfter != null,
          progress_confirmation_only: true,
          note: "latency = first drawn frame at/after Full history action at_ms minus action at_ms; progress max is confirmation only and never the timing sample",
          js_available: fullHistoryJs.available,
          js_ms: fullHistoryJs.js_ms,
          js_calls: fullHistoryJs.js_calls,
          js_by_stage: fullHistoryJs.js_by_stage,
          js_start_ms: fullHistoryJs.js_start_ms,
          js_end_ms: fullHistoryJs.js_end_ms,
          js_span_ms: fullHistoryJs.js_span_ms,
          js_note: fullHistoryJs.js_note ?? null,
          frame_work: fullAction && firstDrawnAfter
            ? summarizePerFrameWork(events, [[fullAction.at_ms, firstDrawnAfter.at_ms]])
            : null,
        }
      : { observed: false },
    full_history: fullAction
      ? {
          observed: true,
          at_ms: fullAction.at_ms,
          first_drawn_at_ms: firstDrawnAfter?.at_ms ?? null,
          action_to_first_drawn_ms: fullHistoryMs,
          tokens: fullAction.tokens,
          max_tokens: fullAction.max_tokens,
          progress: fullAction.progress,
          rows: fullAction.rows,
          reached_end: progressMaxAfter != null,
          js_available: fullHistoryJs.available,
          js_ms: fullHistoryJs.js_ms,
          js_calls: fullHistoryJs.js_calls,
          js_by_stage: fullHistoryJs.js_by_stage,
          js_start_ms: fullHistoryJs.js_start_ms,
          js_end_ms: fullHistoryJs.js_end_ms,
          js_span_ms: fullHistoryJs.js_span_ms,
        }
      : { observed: false },
    active_watchdog: activeWatchdog,
    quickjs_jit: quickjsJit,
    correlation: summarizeSlowFrames(events, variant, correlationPhases),
    privacy: validateNumericPrivacy(events),
  };
}

async function runStreamingCase(variant, sessionPath, fixturesDir) {
  const app = await launchVariant(variant, "streaming", 1000, sessionPath, fixturesDir);
  try {
    await waitOpen(app);
    await waitFor(
      () => app.readEvents(),
      (events) => {
        const p = events.filter((e) => e?.type === "progress" && e?.playing === true);
        return p.length >= 2 && p[p.length - 1].tokens > p[0].tokens;
      },
      12000,
      "streaming token growth",
    );
    await sleep(streamMs);
    const preClick = app.readEvents().events;
    const before = summarizeStreaming(preClick, variant);
    const click = await uiaClick(app, "Full history");
    await waitFor(
      () => app.readEvents(),
      (events) => {
        const a = events.find((e) => e?.type === "action" && e?.action === "full_history");
        if (!a) return false;
        const drawn = events.some(
          (e) => e?.type === "frame" && e?.outcome === "drawn" && typeof e.at_ms === "number" && e.at_ms >= a.at_ms,
        );
        const confirmed = events.some(
          (e) => e?.type === "progress" && e.at_ms >= a.at_ms && e.tokens === e.max_tokens && e.max_tokens > 0,
        );
        return drawn && confirmed;
      },
      5000,
      "full history action to first drawn frame at max",
    );
    await sleep(300);
    const events = app.readEvents().events;
    const summary = summarizeStreaming(events, variant);
    summary.pid = app.pid;
    summary.full_history_ui = {
      found: click.found === true,
      invoked: click.invoked === true,
      clicked: click.ok === true && click.invoked === true,
      clicked_name: "Full history",
    };
    summary.pre_click_growth = before.token_growth;
    if (uiaTextProof) {
      summary.text_proof = await uiaTextSample(app, "stream-full-history", "End of synthetic final stream turn");
    }
    return summary;
  } finally {
    await app.stop();
  }
}

function scrollSummary(events, minAtMs = null) {
  const scrolls = events.filter((e) => e?.type === "scroll");
  const offsets = scrolls.map((e) => e.offset_y).filter((v) => typeof v === "number");
  const maxys = scrolls.map((e) => e.max_y).filter((v) => typeof v === "number");
  const mins = offsets.length ? Math.min(...offsets) : null;
  const maxs = offsets.length ? Math.max(...offsets) : null;
  const maxY = maxys.length ? Math.max(...maxys) : null;
  const last = scrolls.length ? scrolls[scrolls.length - 1] : null;
  const atBottom = last?.at_bottom === true;
  const lastOffset = typeof last?.offset_y === "number" ? last.offset_y : null;
  const sources = [...new Set(scrolls.map((e) => e.source))].sort();
  const visible = events.filter(
    (e) =>
      e?.type === "visible" &&
      typeof e.start === "number" &&
      Number.isFinite(e.start) &&
      typeof e.end === "number" &&
      Number.isFinite(e.end) &&
      e.end >= e.start &&
      (minAtMs === null || (typeof e.at_ms === "number" && e.at_ms >= minAtMs)),
  );
  const totalRows = visible.length
    ? Math.max(...visible.map((e) => (Number.isFinite(e.rows) ? e.rows : 0)))
    : 0;
  const pairs = visible
    .map((e) => [Math.max(0, e.start), Math.min(totalRows > 0 ? totalRows : e.end, e.end)])
    .filter(([a, b]) => b > a)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const [a, b] of pairs) {
    const lastRange = merged[merged.length - 1];
    if (lastRange && a <= lastRange[1]) lastRange[1] = Math.max(lastRange[1], b);
    else merged.push([a, b]);
  }
  const coveredRows = merged.reduce((sum, [a, b]) => sum + (b - a), 0);
  const starts = visible.map((e) => e.start);
  const ends = visible.map((e) => e.end);
  const minStart = starts.length ? Math.min(...starts) : null;
  const maxStart = starts.length ? Math.max(...starts) : null;
  const maxEnd = ends.length ? Math.max(...ends) : null;
  const rowsMax = visible.length ? Math.max(...visible.map((e) => e.end - e.start)) : null;
  const missingRows = totalRows > 0 ? Math.max(0, totalRows - coveredRows) : null;
  return {
    scroll_events: scrolls.length,
    offset_min_y: mins != null ? round3(mins) : null,
    offset_max_y: maxs != null ? round3(maxs) : null,
    offset_span_y: mins != null && maxs != null ? round3(maxs - mins) : null,
    content_max_y: maxY != null ? round3(maxY) : null,
    last_offset_y: lastOffset != null ? round3(lastOffset) : null,
    last_max_y: typeof last?.max_y === "number" ? round3(last.max_y) : null,
    last_remaining_y:
      lastOffset != null && typeof last?.max_y === "number"
        ? round3(last.max_y - lastOffset)
        : null,
    last_viewport_y: typeof last?.viewport_y === "number" ? round3(last.viewport_y) : null,
    reached_top: mins != null && mins <= 0.5,
    reached_bottom: atBottom,
    last_at_bottom: atBottom,
    sources,
    visible_filter_at_ms: minAtMs,
    visible_events: visible.length,
    visible_rows_total: totalRows > 0 ? totalRows : null,
    visible_start_min: minStart,
    visible_start_max: maxStart,
    visible_end_max: maxEnd,
    visible_first_row_min: minStart,
    visible_last_row_max: maxEnd != null ? maxEnd - 1 : null,
    visible_rows_max: rowsMax,
    visible_rows_covered: coveredRows,
    visible_missing_rows: missingRows,
    visible_union_intervals: merged.length,
    visible_covered_first_row: minStart === 0,
    visible_covered_last_row: totalRows > 0 && maxEnd != null && maxEnd >= totalRows,
    visible_full_contiguous:
      totalRows > 0 &&
      merged.length === 1 &&
      merged[0][0] === 0 &&
      merged[0][1] >= totalRows &&
      missingRows === 0,
  };
}

async function runHistoryCase(variant, sessionPath, fixturesDir) {
  const app = await launchVariant(variant, "history", 1000, sessionPath, fixturesDir);
  let upBatches = 0;
  let downBatches = 0;
  let upStopReason = null;
  let downStopReason = null;
  let afterUpState = null;
  let resizeResult = null;
  const wheelBatchNotches = 8;
  const wheelPollMs = 180;
  const wheelNoProgressLimit = 2;
  const wheelProgressTimeoutMs = 30000;
  const resizePollMs = 50;
  const resizeObserveMs = 1000;
  const resizeResponseWaitMs = 3000;
  try {
    await waitOpen(app);
    await sleep(700);
    let events = app.readEvents().events;
    const historyActionAtMs = Math.max(
      0,
      ...events.map((e) => e.at_ms).filter((v) => typeof v === "number" && Number.isFinite(v)),
    );
    let st = scrollSummary(events);
    let textProof = null;
    if (uiaTextProof) {
      textProof = {
        initial_bottom: await uiaTextSample(app, "history-initial-bottom", "End of synthetic final stream turn"),
      };
    }
    // Wheel up in sub-viewport batches until the actual remaining scroll distance
    // reaches the top or progress stops (virtual row growth may raise both max and offset).
    let upStagnant = 0;
    let upLastProgressWall = Date.now();
    while (!st.reached_top) {
      if (Date.now() - upLastProgressWall > wheelProgressTimeoutMs) {
        upStopReason = "progress_timeout";
        break;
      }
      if (st.last_offset_y == null) {
        upStopReason = "no_offset";
        break;
      }
      const prevOffset = st.last_offset_y;
      const prevRemaining = st.last_remaining_y;
      const prevFirstVisible = st.visible_first_row_min;
      await wheel(app, wheelBatchNotches, 120);
      upBatches++;
      await sleep(wheelPollMs);
      events = app.readEvents().events;
      st = scrollSummary(events);
      if (st.reached_top) {
        upStopReason = "reached_top";
        break;
      }
      const reducedOffset =
        st.last_offset_y != null && prevOffset != null && st.last_offset_y < prevOffset - 0.05;
      const grewRemaining =
        st.last_remaining_y != null &&
        prevRemaining != null &&
        st.last_remaining_y > prevRemaining + 0.05;
      const loweredVisible =
        st.visible_first_row_min != null &&
        prevFirstVisible != null &&
        st.visible_first_row_min < prevFirstVisible;
      if (!(reducedOffset || grewRemaining || loweredVisible)) {
        upStagnant++;
        if (upStagnant >= wheelNoProgressLimit) {
          upStopReason = "no_progress";
          break;
        }
      } else {
        upStagnant = 0;
        upLastProgressWall = Date.now();
      }
    }
    if (!upStopReason) upStopReason = st.reached_top ? "reached_top" : "stopped_unknown";
    afterUpState = {
      offset_y: st.last_offset_y,
      max_y: st.last_max_y,
      remaining_y: st.last_remaining_y,
      reached_top: st.reached_top,
    };
    if (uiaTextProof) {
      textProof.after_up_top = await uiaTextSample(app, "history-up-top", "Synthetic turn 1: parity proof row");
    }
    // Wheel down until the actual bottom is reached or progress stops.
    let downStagnant = 0;
    let downLastProgressWall = Date.now();
    while (!st.last_at_bottom) {
      if (Date.now() - downLastProgressWall > wheelProgressTimeoutMs) {
        downStopReason = "progress_timeout";
        break;
      }
      if (st.last_offset_y == null) {
        downStopReason = "no_offset";
        break;
      }
      const prevOffset = st.last_offset_y;
      const prevRemaining = st.last_remaining_y;
      const prevLastVisible = st.visible_last_row_max;
      await wheel(app, wheelBatchNotches, -120);
      downBatches++;
      await sleep(wheelPollMs);
      events = app.readEvents().events;
      st = scrollSummary(events);
      if (st.last_at_bottom) {
        downStopReason = "reached_bottom";
        break;
      }
      const increasedOffset =
        st.last_offset_y != null && prevOffset != null && st.last_offset_y > prevOffset + 0.05;
      const shrankRemaining =
        st.last_remaining_y != null &&
        prevRemaining != null &&
        st.last_remaining_y < prevRemaining - 0.05;
      const raisedVisible =
        st.visible_last_row_max != null &&
        prevLastVisible != null &&
        st.visible_last_row_max > prevLastVisible;
      if (!(increasedOffset || shrankRemaining || raisedVisible)) {
        downStagnant++;
        if (downStagnant >= wheelNoProgressLimit) {
          downStopReason = "no_progress";
          break;
        }
      } else {
        downStagnant = 0;
        downLastProgressWall = Date.now();
      }
    }
    if (!downStopReason) downStopReason = st.last_at_bottom ? "reached_bottom" : "stopped_unknown";
    if (uiaTextProof) {
      textProof.after_down_bottom = await uiaTextSample(app, "history-down-bottom", "End of synthetic final stream turn");
    }
    const beforeResize = app.readEvents().events;
    const initialMeta = beforeResize.find((e) => e?.type === "meta");
    resizeResult = await resizeWindow(app, resizeW, resizeH, 0);
    const resizeDeadline = Date.now() + resizeResponseWaitMs + resizeObserveMs + 2000;
    let activeResizeAt = null;
    let firstResizeSeenWall = null;
    let resizeFirstDrawn = null;
    let resizeStopAtWall = null;
    const resizeFrames = new Map();
    while (Date.now() < resizeDeadline) {
      events = app.readEvents().events;
      const initial = initialMeta || events.find((e) => e?.type === "meta");
      const changed = events.filter(
        (e) =>
          e?.type === "resize" &&
          !!initial &&
          (Math.abs(e.width - initial.win_w) > 1 || Math.abs(e.height - initial.win_h) > 1),
      );
      if (activeResizeAt === null && changed.length) {
        activeResizeAt = Math.min(...changed.map((e) => e.at_ms));
        firstResizeSeenWall = Date.now();
      }
      if (activeResizeAt !== null) {
        if (!resizeFirstDrawn) {
          resizeFirstDrawn =
            events.find(
              (e) =>
                e?.type === "frame" &&
                e?.outcome === "drawn" &&
                typeof e.at_ms === "number" &&
                e.at_ms >= activeResizeAt,
            ) ?? null;
          if (resizeFirstDrawn) resizeStopAtWall = Date.now() + resizeObserveMs + 250;
        }
        if (!resizeFirstDrawn) {
          if (Date.now() - firstResizeSeenWall > resizeResponseWaitMs) break;
        } else {
          const observeEnd = resizeFirstDrawn.at_ms + resizeObserveMs;
          for (const f of events) {
            if (
              f?.type === "frame" &&
              f?.outcome === "drawn" &&
              f.at_ms >= resizeFirstDrawn.at_ms &&
              f.at_ms <= observeEnd &&
              !resizeFrames.has(f.seq)
            ) {
              resizeFrames.set(f.seq, f);
            }
          }
          if (Date.now() >= resizeStopAtWall) break;
        }
      }
      await sleep(resizePollMs);
    }
    events = app.readEvents().events;
    const resizeEvents = events.filter((e) => e?.type === "resize");
    const sawResize =
      !!initialMeta &&
      resizeEvents.some(
        (e) =>
          Math.abs(e.width - initialMeta.win_w) > 1 || Math.abs(e.height - initialMeta.win_h) > 1,
      );
    const meta = events.find((e) => e?.type === "meta") || null;
    const changedResizeEvents = resizeEvents.filter(
      (e) => !!initialMeta && (Math.abs(e.width - initialMeta.win_w) > 1 || Math.abs(e.height - initialMeta.win_h) > 1),
    );
    if (activeResizeAt !== null && !resizeFirstDrawn) {
      resizeFirstDrawn =
        events.find(
          (e) =>
            e?.type === "frame" &&
            e?.outcome === "drawn" &&
            typeof e.at_ms === "number" &&
            e.at_ms >= activeResizeAt,
        ) ?? null;
    }
    const resizeWindowStart = resizeFirstDrawn?.at_ms ?? null;
    const resizeWindowEnd =
      resizeWindowStart != null ? resizeWindowStart + resizeObserveMs : null;
    if (resizeWindowStart != null) {
      for (const f of events) {
        if (
          f?.type === "frame" &&
          f?.outcome === "drawn" &&
          f.at_ms >= resizeWindowStart &&
          f.at_ms <= resizeWindowEnd &&
          !resizeFrames.has(f.seq)
        ) {
          resizeFrames.set(f.seq, f);
        }
      }
    }
    const activeResizeFrames = [...resizeFrames.values()].sort((a, b) => a.at_ms - b.at_ms || a.seq - b.seq);
    const resizeActiveWindow =
      resizeWindowStart != null && resizeWindowEnd != null
        ? [[resizeWindowStart, resizeWindowEnd]]
        : [];
    const wheelWindows = activeWheelClusters(events);
    const historyActiveWindows = [...wheelWindows, ...resizeActiveWindow];
    const correlationPhases = [
      { name: "wheel", windows: wheelWindows },
      { name: "resize", windows: resizeActiveWindow },
    ];
    const activeWatchdog = summarizeActiveWatchdog(events, correlationPhases, 2000);
    const quickjsJit = summarizeQuickjsJit(events, meta);
    const jitMeta = meta && typeof meta.jit_enabled === "boolean"
      ? {
          jit_enabled: meta.jit_enabled,
          jit_call_threshold: meta.jit_call_threshold,
          jit_loop_threshold: meta.jit_loop_threshold,
          jit_tier_policy: meta.jit_tier_policy,
          jit_workers: meta.jit_workers,
          jit_max_queue_len: meta.jit_max_queue_len,
          jit_native_enabled: meta.jit_native_enabled,
        }
      : {};
    const summary = {
      pid: app.pid,
      meta: meta
        ? {
            variant: meta.variant,
            schema: meta.schema,
            scenario: meta.scenario,
            speed_requested: meta.speed_requested,
            speed_effective: meta.speed_effective,
            max_tokens: meta.max_tokens,
            rows: meta.rows,
            expand_control: meta.expand_control,
            win_w: meta.win_w,
            win_h: meta.win_h,
            ...jitMeta,
          }
        : null,
      open: summarizeOpen(events),
      frames: summarizeFrames(events, null, null),
      per_frame_work: summarizePerFrameWork(events, historyActiveWindows),
      per_phase_work: {
        wheel: summarizePerFrameWork(events, wheelWindows),
        resize: summarizePerFrameWork(events, resizeActiveWindow),
      },
      wheel_active_intervals: summarizeActiveWindows(events, wheelWindows),
      resize_active_intervals: summarizeActiveWindows(events, resizeActiveWindow),
      process: summarizeProcess(events, null, null),
      stages: summarizeStages(events),
      scroll: {
        ...st,
        history_action_at_ms: historyActionAtMs,
        up_batches: upBatches,
        down_batches: downBatches,
        up_stop_reason: upStopReason,
        down_stop_reason: downStopReason,
        up_end_offset_y: afterUpState?.offset_y ?? null,
        up_end_remaining_y: afterUpState?.remaining_y ?? null,
        up_end_reached_top: afterUpState?.reached_top ?? false,
        down_end_at_bottom: st.last_at_bottom,
        wheel_batch_notches: wheelBatchNotches,
        wheel_poll_ms: wheelPollMs,
        wheel_no_progress_limit: wheelNoProgressLimit,
        wheel_progress_timeout_ms: wheelProgressTimeoutMs,
        posted_notches: (upBatches + downBatches) * wheelBatchNotches,
      },
      resize: {
        saw_resize: sawResize,
        scripted_requests: 1,
        scripted_wait_ms: 0,
        poll_ms: resizePollMs,
        response_wait_timeout_ms: resizeResponseWaitMs,
        response_timing: "resize_event_to_first_drawn_after_event",
        observation_window_ms: resizeObserveMs,
        observation_timing: "fixed_window_after_first_drawn_response",
        active_resize_at_ms: activeResizeAt,
        response_ms:
          activeResizeAt != null && resizeFirstDrawn != null
            ? round3(Math.max(0, resizeFirstDrawn.at_ms - activeResizeAt))
            : null,
        observation_start_at_ms: resizeWindowStart,
        observation_end_at_ms: resizeWindowEnd,
        active_resize_first_drawn_at_ms: resizeFirstDrawn?.at_ms ?? null,
        active_last_drawn_at_ms: activeResizeFrames.at(-1)?.at_ms ?? null,
        active_drawn_frames: activeResizeFrames.length,
        helper_client_width: resizeResult?.clientWidth ?? null,
        helper_client_height: resizeResult?.clientHeight ?? null,
        events: resizeEvents.map((e) => ({
          at_ms: e.at_ms,
          width: e.width,
          height: e.height,
        })),
      },
      expand: {
        available: meta?.expand_control === true,
        performed: false,
        note: meta?.expand_control === true ? "control_reported" : "no_expand_control_reported",
      },
      ...(textProof ? { text_proof: textProof } : {}),
      active_watchdog: activeWatchdog,
      quickjs_jit: quickjsJit,
      correlation: summarizeSlowFrames(events, variant, correlationPhases),
      privacy: validateNumericPrivacy(events),
    };
    return summary;
  } finally {
    await app.stop();
  }
}

function summarizeStages(events) {
  // Rune frame stages are inclusive/nested and are reported as-is. Host, JS and
  // bridge spans are non-overlapping convex gaps per seq; sum them per scope per
  // seq and never add them to Rune's inclusive stage totals. Operation-tagged
  // spans (op present) are aggregated separately as open/full_history JS time.
  const by = new Map();
  const scopeSeq = new Map();
  const seqScopes = new Map();
  for (const e of events) {
    if (e?.type !== "stage" || e.op != null) continue;
    const key = `${e.scope}.${e.stage}`;
    if (!by.has(key)) by.set(key, { scope: e.scope, stage: e.stage, durations: [], seqs: new Set() });
    const rec = by.get(key);
    if (typeof e.dur_ms === "number") rec.durations.push(e.dur_ms);
    if (e.seq != null) rec.seqs.add(e.seq);
    const seqKey = e.seq == null ? "none" : String(e.seq);
    if (!seqScopes.has(e.scope)) seqScopes.set(e.scope, new Set());
    seqScopes.get(e.scope).add(seqKey);
    if (typeof e.dur_ms === "number") {
      const sk = `${e.scope}|${seqKey}`;
      if (!scopeSeq.has(sk)) scopeSeq.set(sk, { scope: e.scope, seq: seqKey, durations: [], stages: {} });
      const sr = scopeSeq.get(sk);
      sr.durations.push(e.dur_ms);
      sr.stages[e.stage] = round3((sr.stages[e.stage] ?? 0) + e.dur_ms);
    }
  }
  const out = {};
  for (const [key, rec] of [...by.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const s = stats(rec.durations);
    out[key] = {
      count: rec.durations.length,
      seqs: rec.seqs.size,
      total_ms: round3(rec.durations.reduce((a, b) => a + b, 0)),
      mean_ms: s?.mean ?? null,
      p50_ms: s?.p50 ?? null,
      p95_ms: s?.p95 ?? null,
      max_ms: s?.max ?? null,
    };
  }
  const perScopeSeq = {};
  for (const [scope, seqSet] of [...seqScopes.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const seqTotals = [];
    const stageTotals = {};
    for (const seq of [...seqSet].sort((a, b) => Number(a) - Number(b))) {
      const sr = scopeSeq.get(`${scope}|${seq}`);
      const total = sr ? sr.durations.reduce((a, b) => a + b, 0) : 0;
      seqTotals.push(total);
      for (const [stage, ms] of Object.entries(sr?.stages ?? {})) {
        stageTotals[stage] = round3((stageTotals[stage] ?? 0) + ms);
      }
    }
    const s = stats(seqTotals);
    const runeNested = scope === "rune";
    perScopeSeq[scope] = {
      frames: seqSet.size,
      exclusive: !runeNested,
      nested_stages_not_summed: runeNested,
      ...(runeNested
        ? {}
        : {
            total_ms: round3(seqTotals.reduce((a, b) => a + b, 0)),
            mean_ms: s?.mean ?? null,
            p50_ms: s?.p50 ?? null,
            p95_ms: s?.p95 ?? null,
            max_ms: s?.max ?? null,
          }),
      stages: Object.fromEntries(
        Object.entries(stageTotals).sort((a, b) => a[0].localeCompare(b[0])),
      ),
    };
  }
  return { per_stage: out, per_scope_seq_sum: perScopeSeq };
}
async function main() {
  const sessionPath = synthetic ? resolveSession() : await waitPrivateInput();
  const fixturesDir = args["fixtures-dir"]
    ? toWsl(args["fixtures-dir"])
    : path.join(repo, "fixtures");
  const summary = {
    schema: "lpt3061-rune-parity-summary-v1",
    mode,
    synthetic,
    variants: requestedVariants,
    stream_ms: streamMs,
    wheel_interval_ms: wheelIntervalMs,
    hosts_session_read_by_harness: false,
    raw_jsonl_retained: false,
    results: {},
    ok: true,
  };
  for (const variant of requestedVariants) {
    const exeWsl = path.join(winTmpWsl, "bin", variantDefs[variant].exe);
    const identity = {
      exe_bytes: fs.statSync(exeWsl).size,
      exe_sha256: sha256File(exeWsl),
    };
    const streaming = await runStreamingCase(variant, sessionPath, fixturesDir);
    const history = await runHistoryCase(variant, sessionPath, fixturesDir);
    // Stage profile from the streaming run's saved events is computed inside case summary.
    summary.results[variant] = {
      identity,
      streaming,
      history,
    };
  }
  // Recompute stage profiles from the last event snapshots is done per case via stage summary.
  // Validate all privacy checks and key functional proofs.
  const checks = [];
  for (const variant of requestedVariants) {
    const r = summary.results[variant];
    checks.push({ variant, check: "privacy_stream", ok: r.streaming.privacy.valid });
    checks.push({ variant, check: "privacy_history", ok: r.history.privacy.valid });
    checks.push({ variant, check: "open_rows", ok: (r.streaming.open?.first_frame_rows || 0) > 0 });
    checks.push({ variant, check: "speed_1000", ok: r.streaming.speed_1000_effective === true });
    checks.push({
      variant,
      check: "token_growth",
      ok: !!r.streaming.token_growth && r.streaming.token_growth.token_delta > 0,
    });
    checks.push({
      variant,
      check: "full_history",
      ok: r.streaming.full_history.observed === true && r.streaming.full_history.reached_end === true,
    });
    checks.push({
      variant,
      check: "wheel_whole_transcript",
      ok: r.history.scroll.reached_top && r.history.scroll.reached_bottom,
    });
    checks.push({
      variant,
      check: "visible_first_last_rows",
      ok:
        r.history.scroll.visible_covered_first_row === true &&
        r.history.scroll.visible_covered_last_row === true,
    });
    checks.push({
      variant,
      check: "visible_rows_contiguous",
      ok: r.history.scroll.visible_full_contiguous === true,
    });
    checks.push({ variant, check: "resize_observed", ok: r.history.resize.saw_resize === true });
    if (uiaTextProof) {
      checks.push({
        variant,
        check: "text_proof_stream_full_history",
        ok: r.streaming.text_proof?.ok === true,
      });
      const tp = r.history.text_proof || {};
      checks.push({
        variant,
        check: "text_proof_history_top_bottom",
        ok:
          tp.initial_bottom?.ok === true &&
          tp.after_up_top?.ok === true &&
          tp.after_down_bottom?.ok === true,
      });
    }
    const sc = r.streaming.correlation;
    const hc = r.history.correlation;
    checks.push({
      variant,
      check: "slow_frame_correlation_present",
      ok:
        !!sc && !!hc &&
        Array.isArray(sc.active_intervals_over_20ms) &&
        Array.isArray(hc.active_intervals_over_20ms) &&
        sc.max_by_component != null && hc.max_by_component != null &&
        sc.orchestration_gaps != null && hc.orchestration_gaps != null,
    });
    if (variant === "quickjs-rune") {
      checks.push({
        variant,
        check: "quickjs_trace_events",
        ok:
          sc?.quickjs_events > 0 && hc?.quickjs_events > 0 &&
          sc?.max_by_component?.row_requests != null &&
          hc?.max_by_component?.row_requests != null,
      });
    }
    checks.push({
      variant,
      check: "active_watchdog_no_gap_over_2s",
      ok:
        r.streaming.active_watchdog?.evaluated === true &&
        r.streaming.active_watchdog?.ok === true &&
        r.history.active_watchdog?.evaluated === true &&
        r.history.active_watchdog?.ok === true,
    });
    if (variant !== "plain-rune") {
      const jsOk =
        r.streaming.open?.js_available === true &&
        typeof r.streaming.open?.js_ms === "number" &&
        r.streaming.open.js_calls > 0 &&
        r.streaming.full_history?.js_available === true &&
        typeof r.streaming.full_history?.js_ms === "number" &&
        r.streaming.full_history.js_calls > 0 &&
        r.streaming.full_history_at_max?.js_available === true &&
        r.history.open?.js_available === true &&
        typeof r.history.open?.js_ms === "number" &&
        r.history.open.js_calls > 0;
      checks.push({ variant, check: "open_full_history_js_time", ok: jsOk });
      const vs = r.streaming.quickjs_jit;
      const vh = r.history.quickjs_jit;
      const jitOk =
        vs?.available === true && vh?.available === true &&
        vs.config != null && vh.config != null &&
        typeof vs.config.enabled === "boolean" &&
        typeof vs.config.call_threshold === "number" &&
        typeof vs.config.loop_threshold === "number" &&
        typeof vs.config.tier_policy === "string" &&
        typeof vs.config.workers === "number" &&
        typeof vs.config.max_queue_len === "number" &&
        typeof vs.config.native_enabled === "boolean" &&
        vs.last != null && typeof vs.last.jit_native_entries === "number" &&
        vh.last != null && typeof vh.last.jit_native_entries === "number";
      checks.push({ variant, check: "jit_metrics_present", ok: jitOk });
      if (synthetic) {
        const viewsOk =
          vs?.views_available === true && vh?.views_available === true &&
          vs.missing_views?.length === 0 && vh.missing_views?.length === 0 &&
          vs.views && JIT_VIEW_NAMES.every((n) => typeof vs.views[n]?.calls === "number" && typeof vs.views[n]?.native_entries_delta === "number") &&
          vh.views && JIT_VIEW_NAMES.every((n) => typeof vh.views[n]?.calls === "number" && typeof vh.views[n]?.native_entries_delta === "number");
        checks.push({ variant, check: "jit_views_present", ok: viewsOk });
      }
      if (variant === "quickjs-rune-jit" || variant === "quickjs-rune") {
        // meta.jit_native_enabled is the runtime's initial capability/config
        // flag (false before any code has been installed); the per-frame
        // snapshot is the observed runtime state, so require native enabled
        // and native entries executed by the end of both cases.
        checks.push({
          variant,
          check: "jit_on_compiled_native_entries",
          ok:
            r.streaming.meta?.jit_enabled === true &&
            r.streaming.meta?.jit_tier_policy === "automatic" &&
            r.history.meta?.jit_enabled === true &&
            r.history.meta?.jit_tier_policy === "automatic" &&
            vs?.last?.jit_native_enabled === true &&
            vs?.last?.jit_native_entries > 0 &&
            vh?.last?.jit_native_enabled === true &&
            vh?.last?.jit_native_entries > 0,
        });
      }
      if (variant === "quickjs-rune-jit-off") {
        checks.push({
          variant,
          check: "jit_off_interpreter_zero_native",
          ok:
            r.streaming.meta?.jit_enabled === false &&
            r.streaming.meta?.jit_tier_policy === "interpreter" &&
            r.streaming.meta?.jit_native_enabled === false &&
            r.history.meta?.jit_enabled === false &&
            vs?.last?.jit_native_enabled === false &&
            vs?.last?.jit_native_entries === 0 &&
            vs?.last?.jit_native_acquisitions === 0 &&
            vh?.last?.jit_native_entries === 0,
        });
      }
    }
  }
  const jitOnArm = requestedVariants.includes("quickjs-rune-jit")
    ? "quickjs-rune-jit"
    : requestedVariants.includes("quickjs-rune")
      ? "quickjs-rune"
      : null;
  const jitOffArm = requestedVariants.includes("quickjs-rune-jit-off")
    ? "quickjs-rune-jit-off"
    : null;
  if (jitOnArm && jitOffArm) {
    const on = summary.results[jitOnArm];
    const off = summary.results[jitOffArm];
    const sameBinary =
      on.identity.exe_sha256 === off.identity.exe_sha256 &&
      on.identity.exe_bytes === off.identity.exe_bytes;
    const pids = [on.streaming.pid, on.history.pid, off.streaming.pid, off.history.pid];
    const separate =
      pids.every((p) => typeof p === "number" && p > 0) &&
      new Set(pids).size === 4;
    const onJit = on.streaming.quickjs_jit;
    const offJit = off.streaming.quickjs_jit;
    const contrast =
      on.streaming.meta?.jit_enabled === true &&
      on.streaming.meta?.jit_tier_policy === "automatic" &&
      off.streaming.meta?.jit_enabled === false &&
      off.streaming.meta?.jit_tier_policy === "interpreter" &&
      off.streaming.meta?.jit_native_enabled === false &&
      onJit?.last?.jit_native_enabled === true &&
      offJit?.last?.jit_native_enabled === false &&
      (onJit?.last?.jit_native_entries ?? 0) > 0 &&
      (offJit?.last?.jit_native_entries ?? 0) === 0;
    const bothSpeed =
      on.streaming.speed_1000_effective === true &&
      off.streaming.speed_1000_effective === true;
    summary.pair = {
      jit_on: jitOnArm,
      jit_off: jitOffArm,
      same_binary: sameBinary,
      exe_sha256: on.identity.exe_sha256,
      exe_bytes: on.identity.exe_bytes,
      pids: {
        [jitOnArm]: { streaming: on.streaming.pid, history: on.history.pid },
        [jitOffArm]: { streaming: off.streaming.pid, history: off.history.pid },
      },
      separate_processes: separate,
      both_speed_1000: bothSpeed,
      jit_contrast: contrast,
      jit_on_native_entries: onJit?.last?.jit_native_entries ?? null,
      jit_off_native_entries: offJit?.last?.jit_native_entries ?? null,
      ok: sameBinary && separate && contrast && bothSpeed,
    };
    checks.push({ variant: `${jitOnArm}+${jitOffArm}`, check: "paired_same_binary_same_engine", ok: sameBinary });
    checks.push({ variant: `${jitOnArm}+${jitOffArm}`, check: "paired_separate_processes", ok: separate });
    checks.push({ variant: `${jitOnArm}+${jitOffArm}`, check: "paired_jit_on_off_contrast", ok: contrast });
    checks.push({ variant: `${jitOnArm}+${jitOffArm}`, check: "paired_both_speed_1000", ok: bothSpeed });
  }
  summary.checks = checks;
  summary.ok = checks.every((c) => c.ok);
  return summary;
}

let exitCode = 0;
let output = null;
try {
  output = await main();
  // Attach stage profiles from persisted parsed events is not available now; included via live summary below.
  exitCode = output.ok ? 0 : 1;
} catch (e) {
  output = {
    schema: "lpt3061-rune-parity-summary-v1",
    mode,
    synthetic,
    ok: false,
    error: redact(e?.message || e),
  };
  exitCode = 1;
} finally {
  let cleanupOk = true;
  let cleanupPart = "";
  if (activeApp?.pid) {
    const appStopped = killPid(activeApp.pid);
    cleanupOk = appStopped && cleanupOk;
    if (appStopped) activeApp = null;
    else cleanupPart = "app";
  }
  if (!cleanupPrivateInput()) {
    cleanupOk = false;
    if (!cleanupPart) cleanupPart = "private-input";
  }
  for (const d of scratchDirs.sort((a, b) => b.length - a.length)) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
      if (fs.existsSync(d)) {
        cleanupOk = false;
        if (!cleanupPart) cleanupPart = "scratch";
      }
    } catch {
      cleanupOk = false;
      if (!cleanupPart) cleanupPart = "scratch";
    }
  }
  if (!cleanupOk) {
    exitCode = 1;
    const prior = output?.ok === false && output?.error ? `; prior=${output.error}` : "";
    output = { ...(output || {}), ok: false, error: `cleanup failed (${cleanupPart || "unknown"})${prior}` };
  }
}
process.stdout.write(JSON.stringify(output) + "\n");
process.exit(exitCode);
