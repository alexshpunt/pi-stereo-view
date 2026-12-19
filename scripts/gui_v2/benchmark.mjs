#!/usr/bin/env node
// LPT-3061 controlled Windows benchmark and synthetic feasibility harness.
// Runs inside an admitted native job on an isolated private desktop. All frame
// cadence numbers come from PresentMon/ETW filtered by the exact target PID;
// OS CPU/RAM/GPU counters come from Windows PowerShell process/counter APIs.
// Real saved sessions are opened in place read-only, never copied, captured,
// logged, or written into receipts.

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const scripts = path.join(repo, "scripts/gui_v2");
const args = parseArgs(process.argv.slice(2));
const env = process.env;
const desktop = env.PI_NATIVE_DESKTOP || args.desktop;
const desktopTool = env.PI_NATIVE_DESKTOP_TOOL || args.desktopTool;
const winTmpWin = normalizeWinPath(env.PI_NATIVE_WINDOWS_TMP || (args.windowsTmp ? args.windowsTmp : ""));
if (!desktop || !winTmpWin || !desktopTool) throw new Error("set PI_NATIVE_DESKTOP, PI_NATIVE_WINDOWS_TMP and PI_NATIVE_DESKTOP_TOOL in a private native job");
const winTmp = toWsl(winTmpWin);
const outDir = path.resolve(args.out || (env.PI_NATIVE_RESULT_DIR ? path.join(env.PI_NATIVE_RESULT_DIR, "bench") : "/tmp/lpt3061-bench-out"));
fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(winTmp, { recursive: true });
const binDirWin = path.win32.join(winTmpWin, "bench-bin");
const binDirWsl = toWsl(binDirWin);
fs.mkdirSync(binDirWsl, { recursive: true });
const PS = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
const PS_WIN = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const presentMonExe = findPresentMon();
const mode = args.mode || "feasibility";
const synthetic = mode === "feasibility" || mode === "synthetic-long" || mode === "parity";
// Captures are only for synthetic fixtures. Measured real-session runs never capture pixels/content.
const allowCaptures = synthetic;
const runs = Number(args.runs || (mode === "feasibility" ? 1 : 3));
const variants = (args.variants || "rune,gpui,gui-v2").split(",").map(s => s.trim()).filter(Boolean);
const VARIANT_NAMES = {
  rune: "Rune native Windows",
  gpui: "GPUI native Windows",
  "gui-v2": "GUI v2 016102fb + expand-all patch",
};
const variantName = (v) => VARIANT_NAMES[v] || v;
const caseFilter = args.cases ? new Set(args.cases.split(",")) : null;
const nativeRunId = String(env.PI_NATIVE_RUN_ID || `local-${Date.now()}`).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32);
const report = {
  schema: "lpt-3061-benchmark-v1",
  mode,
  synthetic,
  startedAt: new Date().toISOString(),
  host: os.hostname(),
  kernel: os.release(),
  presentMon: presentMonExe,
  presentMonInfo: null,
  slotIdentity: null,
  desktop,
  runs,
  variants,
  variantLabels: Object.fromEntries(variants.map(v => [v, variantName(v)])),
  capturesAllowed: allowCaptures,
  env: {
    pins: { appSha256: args.appSha || null, coreSha256: args.coreSha || null },
  },
  cases: [],
  feasibility: null,
  error: null,
};

let sessionPath = null;
let sessionMeta = null;
let guiClickPath = args.guiClick === "true";
let playClick = { x: args.playX ? Number(args.playX) : null, y: args.playY ? Number(args.playY) : null };
let wheelPoint = { fx: Number(args.wheelFx || 0.5), fy: Number(args.wheelFy || 0.72) };
let windowsUtcOffsetMinutes = null;

function detectWindowsUtcOffsetMinutes() {
  try {
    const r = runSync(PS_WIN, ["-NoProfile", "-NonInteractive", "-Command", "(Get-Date).ToString('o')"], { encoding: "utf8", timeout: 10000 });
    const m = /([+-])(\d{2}):(\d{2})\s*$/.exec((r.stdout || "").trim());
    if (m) return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
  } catch {}
  return null;
}

function windowsOffsetSuffix() {
  if (!Number.isFinite(windowsUtcOffsetMinutes)) return "";
  const sign = windowsUtcOffsetMinutes < 0 ? "-" : "+";
  const abs = Math.abs(windowsUtcOffsetMinutes);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

function parseArgs(list) {
  const out = {};
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (!a.startsWith("--")) continue;
    const k = a.slice(2);
    const next = list[i + 1];
    if (next === undefined || next.startsWith("--")) out[k] = true;
    else { out[k] = next; i++; }
  }
  return out;
}

function normalizeWinPath(p) {
  if (!p) return "";
  if (/^[A-Za-z]:[\\/]/.test(p)) return p.replace(/\//g, "\\").replace(/\\+$/, "");
  if (p.startsWith("/")) {
    const r = spawnSync("wslpath", ["-w", p], { encoding: "utf8" });
    if (r.status === 0) return r.stdout.trim();
  }
  return p;
}

function toWsl(p) {
  if (!p) return "";
  if (p.startsWith("/")) return p;
  if (/^[A-Za-z]:[\\/]/.test(p)) {
    const r = spawnSync("wslpath", ["-u", p], { encoding: "utf8" });
    if (r.status === 0) return r.stdout.trim();
  }
  return p;
}

function toWin(p) {
  if (/^[A-Za-z]:[\\/]/.test(p)) return p.replace(/\//g, "\\");
  const r = spawnSync("wslpath", ["-w", p], { encoding: "utf8" });
  if (r.status !== 0) throw new Error("wslpath -w failed");
  return r.stdout.trim();
}

function findPresentMon() {
  const candidates = [
    env.LPT3061_PRESENTMON,
    path.resolve("inputs/PresentMon-2.5.1-x64.exe"),
    path.join(repo, "inputs/PresentMon-2.5.1-x64.exe"),
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return candidates[0];
}

function runSync(cmd, argv, opts = {}) {
  const r = spawnSync(cmd, argv, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...opts });
  if (r.error) throw r.error;
  return r;
}

function runAsync(cmd, argv, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, argv, { stdio: ["ignore", "pipe", "pipe"], ...opts });
    let stdout = "", stderr = "";
    child.stdout?.on("data", d => stdout += d);
    child.stderr?.on("data", d => stderr += d);
    child.on("error", reject);
    child.on("exit", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function psScript(name, argv) {
  const scriptWin = toWin(path.join(scripts, name));
  const r = runSync(PS, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptWin, ...argv]);
  if (r.status !== 0) throw new Error(`${name} failed: ${(r.stderr || r.stdout || "").slice(0, 500)}`);
  return r;
}

function desktopCmd(sub, argv) {
  const r = runSync("bash", [desktopTool, sub, ...argv], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`private-desktop ${sub} failed: ${(r.stderr || r.stdout || "").slice(0, 500)}`);
  const text = r.stdout.trim();
  try { return JSON.parse(text); } catch { return { raw: text }; }
}

function desktopWindows() {
  const r = runSync("bash", [desktopTool, "windows", "--desktop", desktop], { encoding: "utf8" });
  if (r.status !== 0) return [];
  const parsed = JSON.parse(r.stdout);
  return Array.isArray(parsed.windows) ? parsed.windows : [];
}

function desktopInfo(hwnd) {
  return desktopCmd("info", ["--desktop", desktop, "--hwnd", String(hwnd)]);
}

async function waitWindow(pid, titleHint, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const wins = desktopWindows().filter(w => Number(w.pid) === Number(pid) && w.visible && w.width > 200 && w.height > 200 && !w.iconic);
    if (wins.length) {
      wins.sort((a, b) => (b.width * b.height) - (a.width * a.height));
      const chosen = wins[0];
      if (!titleHint || String(chosen.title || "").toLowerCase().includes(titleHint.toLowerCase()) || wins.length === 1) return chosen;
      last = chosen;
    }
    await sleep(100);
  }
  throw new Error(`window for pid ${pid} not found${last ? ` (last title ${last.title})` : ""}`);
}

function killPid(pid) {
  if (!pid) return;
  try {
    const arg = `Stop-Process -Id ${Number(pid)} -Force -ErrorAction SilentlyContinue; Wait-Process -Id ${Number(pid)} -Timeout 3 -ErrorAction SilentlyContinue`;
    spawnSync(PS, ["-NoProfile", "-NonInteractive", "-Command", arg], { encoding: "utf8" });
  } catch { /* ignore */ }
}

function controlRequest(runtime, payload, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const socket = path.join(runtime, "control");
    const script = `const net=require('node:net');const s=process.argv[1],p=process.argv[2];const c=net.createConnection(s);let d='';c.setTimeout(${timeoutMs},()=>{c.destroy();process.exit(3)});c.on('connect',()=>c.end(p+'\\n'));c.on('data',b=>{d+=b;let i=d.indexOf('\\n');if(i>=0){process.stdout.write(d.slice(0,i));c.end();}});c.on('error',e=>{console.error(e.message);process.exit(2)});`;
    const r = spawnSync("node", ["-e", script, socket, JSON.stringify(payload)], { encoding: "utf8", timeout: timeoutMs + 5000, maxBuffer: 32 * 1024 * 1024 });
    if (r.status !== 0) return reject(new Error(`control request failed: ${(r.stderr || "").slice(0, 300)}`));
    try { resolve(JSON.parse(r.stdout)); } catch (e) { reject(new Error("invalid control response")); }
  });
}

function copyArtifacts() {
  const sourceRoot = env.PI_NATIVE_SOURCE || repo;
  const list = [
    ["artifacts/windows/lpt3057-rune.exe", "lpt3057-rune.exe"],
    ["artifacts/windows/lpt3057-gpui.exe", "lpt3057-gpui.exe"],
  ];
  for (const [rel, name] of list) {
    const src = path.join(sourceRoot, rel);
    if (!fs.existsSync(src)) throw new Error(`missing build artifact ${rel}`);
    const dst = path.join(binDirWsl, name);
    fs.copyFileSync(src, dst);
  }
  return {
    rune: path.win32.join(winTmpWin, "bench-bin", "lpt3057-rune.exe"),
    gpui: path.win32.join(winTmpWin, "bench-bin", "lpt3057-gpui.exe"),
  };
}

function sha256File(p) {
  try { return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex"); } catch { return null; }
}

function resolveSession() {
  if (synthetic) {
    const fixture = args.session || path.join(repo, "fixtures", "renderer-notes.jsonl");
    sessionPath = path.resolve(fixture);
    sessionMeta = { kind: "synthetic", bytes: fs.statSync(sessionPath).size };
    return;
  }
  let p = args.session || env.LPT3061_REAL_SESSION_FILE || env.LPT3061_SESSION || "";
  if (!p && env.LPT3061_SESSION_POINTER) {
    const ptr = env.LPT3061_SESSION_POINTER;
    if (fs.existsSync(ptr)) p = fs.readFileSync(ptr, "utf8").trim();
  }
  if (!p || !fs.existsSync(p)) throw new Error("real session path not provided via local pointer/env");
  sessionPath = fs.realpathSync(p);
  const st = fs.statSync(sessionPath, { bigint: true });
  // Only non-content metadata is retained; the local path itself is never
  // written to receipts or logs.
  sessionMeta = {
    kind: "real-local",
    bytes: Number(st.size),
    mtimeNs: st.mtimeNs.toString(),
    ino: st.ino.toString(),
  };
}

function statSource() {
  const st = fs.statSync(sessionPath, { bigint: true });
  return { bytes: Number(st.size), mtimeNs: st.mtimeNs.toString(), ino: st.ino.toString() };
}

function validateSource(before) {
  const after = statSource();
  return {
    before,
    after,
    unchanged: before.bytes === after.bytes && before.mtimeNs === after.mtimeNs && before.ino === after.ino,
  };
}

function copyIfExists(src, dst) {
  if (fs.existsSync(src)) fs.copyFileSync(src, dst);
}

function winScratchFile(name) {
  return path.win32.join(winTmpWin, sanitizeName(name));
}
function wslScratchFile(name) { return path.join(winTmp, sanitizeName(name)); }
function sanitizeName(name) { return name.replace(/[^A-Za-z0-9._-]/g, "_"); }

function makeRunDir(name) {
  const dir = path.join(outDir, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function startVariant(variant, scenario, speed, runLabel, exePaths, opts = {}) {
  if (variant === "rune" || variant === "gpui") {
    const exe = exePaths[variant];
    const fixturesWin = toWin(path.join(repo, "fixtures"));
    const sessionWin = toWin(opts.sessionPath || sessionPath);
    const a = ["--fixtures-dir", fixturesWin, "--session", sessionWin, "--scenario", scenario, "--speed", String(speed)];
    if (opts.autoplay) a.push("--autoplay");
    if (opts.openProbeOut) a.push("--open-probe", opts.openProbeOut);
    const res = desktopCmd("start", [
      "--desktop", desktop, "--join", "--show", "1", "--",
      exe, ...a,
    ]);
    const pid = Number(res.pid);
    if (!pid) throw new Error("native start returned no pid");
    const win = await waitWindow(pid, variant === "rune" ? "Rune" : "GPUI");
    return {
      variant, pid, hwnd: win.hwnd, window: win,
      cleanup: async () => { killPid(pid); },
    };
  }
  if (variant === "gui-v2") {
    const marker = `/tmp/lpt3061-bench-${nativeRunId}-${sanitizeName(runLabel)}.current`;
    const launchEnv = {
      ...env,
      LPT3061_MARKER: marker,
      LPT3061_DESKTOP: desktop,
      LPT3061_DESKTOP_TOOL: desktopTool,
      LPT3061_ALLOW_LOCAL_SESSION: synthetic ? "0" : "1",
      LPT3061_OPEN_PROBE: opts.openProbe ? "1" : "0",
    };
    if (args.appExe) launchEnv.HERDR_APP_EXE = args.appExe;
    if (args.installedMods) launchEnv.LPT3061_INSTALLED_MODS = args.installedMods;
    if (args.coreBin) launchEnv.LPT3061_CORE = args.coreBin;
    const start = await runAsync("bash", [path.join(scripts, "launch.sh"), "start", "--scenario", scenario, "--speed", String(speed), "--session", opts.sessionPath || sessionPath], { env: launchEnv });
    if (start.code !== 0) throw new Error(`launch.sh start failed: ${(start.stderr || start.stdout).slice(0, 500)}`);
    const runtime = fs.readFileSync(marker, "utf8").trim();
    const appStart = await runAsync("bash", [path.join(scripts, "launch.sh"), "start-app"], { env: launchEnv });
    if (appStart.code !== 0) throw new Error(`launch.sh start-app failed: ${(appStart.stderr || appStart.stdout).slice(0, 500)}`);
    const m = (appStart.stdout.match(/APP_STARTED pid=(\d+)/) || []);
    const pid = Number(m[1]);
    if (!pid) throw new Error("start-app returned no pid");
    const win = await waitWindow(pid, null);
    let brokerPid = 0;
    try { brokerPid = Number(fs.readFileSync(path.join(runtime, "broker.pid"), "utf8").trim()); } catch {}
    const launchMetaPath = path.join(runtime, "launch-meta.json");
    let launchMeta = null;
    try { launchMeta = JSON.parse(fs.readFileSync(launchMetaPath, "utf8")); } catch {}
    return {
      variant, pid, hwnd: win.hwnd, window: win, runtime, marker, brokerPid, launchMeta,
      cleanup: async () => {
        await runAsync("bash", [path.join(scripts, "launch.sh"), "cleanup"], { env: launchEnv });
        try { if (fs.existsSync(marker)) fs.rmSync(marker, { force: true }); } catch {}
      },
    };
  }
  throw new Error(`unknown variant ${variant}`);
}

function inputScript(modeName, hwnd, opts) {
  const outWin = winScratchFile(`input-${opts.tag}.json`);
  const scriptWin = toWin(path.join(scripts, "bench-win-input.ps1"));
  const argv = [
    "-Mode", modeName, "-Hwnd", String(hwnd), "-Out", outWin,
    "-X", String(opts.x || 0), "-Y", String(opts.y || 51),
    "-ClickX", String(opts.clickX || 0), "-ClickY", String(opts.clickY || 0),
    "-DelayMs", String(opts.delayMs || 0), "-Notches", String(opts.notches || 0),
    "-IntervalMs", String(opts.intervalMs || 60), "-Delta", String(opts.delta || 120),
    "-WheelX", String(opts.wheelX || 0), "-WheelY", String(opts.wheelY || 0),
  ];
  return { outWin, outWsl: toWsl(outWin), run: async () => {
    const r = await runAsync("bash", [desktopTool, "run", "--desktop", desktop, "--join", "--timeout", "60s", "--propagate-exit", "--", PS_WIN, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptWin, ...argv]);
    if (r.code !== 0) throw new Error(`input script failed: ${(r.stderr || r.stdout).slice(0, 400)}`);
    return readJsonFile(toWsl(outWin));
  }};
}

function startMetrics(tag, pids, seconds) {
  const outWin = winScratchFile(`metrics-${tag}.json`);
  const scriptWin = toWin(path.join(scripts, "bench-win-metrics.ps1"));
  const child = spawn(PS, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptWin, "-Pids", pids.join(","), "-Seconds", String(seconds), "-IntervalMs", "100", "-Out", outWin], { stdio: ["ignore", "pipe", "pipe"] });
  return { child, outWsl: toWsl(outWin), done: new Promise(res => child.on("exit", code => res(code))) };
}

function startGpu(tag, pids, seconds) {
  const outWin = winScratchFile(`gpu-${tag}.json`);
  const scriptWin = toWin(path.join(scripts, "bench-win-gpu.ps1"));
  const child = spawn(PS, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptWin, "-Pids", pids.join(","), "-Seconds", String(seconds), "-Out", outWin], { stdio: ["ignore", "pipe", "pipe"] });
  return { child, outWsl: toWsl(outWin), done: new Promise(res => child.on("exit", code => res(code))) };
}

function startPresentMon(tag, pid, seconds) {
  const csvWin = winScratchFile(`presentmon-${tag}.csv`);
  const logWin = winScratchFile(`presentmon-${tag}.log`);
  const sessionName = `lpt3061_${nativeRunId}_${tag}`.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 60);
  const csvWsl = toWsl(csvWin);
  const logWsl = toWsl(logWin);
  const argv = [
    "--process_id", String(pid),
    "--output_file", csvWin,
    "--timed", String(seconds),
    "--no_console_stats",
    "--date_time",
    "--v1_metrics",
    "--session_name", sessionName,
    "--terminate_on_proc_exit",
    "--terminate_after_timed",
  ];
  const child = spawn(presentMonExe, argv, { stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout?.on("data", d => out += d);
  child.stderr?.on("data", d => err += d);
  const done = new Promise(res => child.on("exit", (code, signal) => {
    try { fs.writeFileSync(logWsl, (out + err).slice(0, 20000)); } catch {}
    res({ code, signal, stdout: out, stderr: err });
  }));
  return { child, csvWsl, logWsl, argv, done };
}

function parsePresentMonCsv(file, targetPid) {
  const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  const lines = text.split(/\r?\n/).filter(l => l.trim().length);
  if (!lines.length) return { header: [], rows: [], targetPid };
  const header = parseCsvLine(lines[0]);
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const vals = parseCsvLine(lines[i]);
    if (vals.length < header.length) continue;
    const row = {};
    for (let j = 0; j < header.length; j++) row[header[j]] = vals[j];
    const pid = Number(row.ProcessID ?? row.ProcessId ?? 0);
    if (targetPid && pid !== Number(targetPid)) continue;
    rows.push(row);
  }
  return { header, rows, targetPid };
}

function readJsonFile(file) { return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")); }

function inspectPresentMon(exe, outDir) {
  const sha256 = sha256File(exe);
  const help = runSync(exe, ["--help"], { encoding: "utf8", timeout: 15000 });
  const text = (help.stdout || "") + (help.stderr || "");
  const version = text.split(/\r?\n/).map(l => l.trim()).find(l => /^PresentMon\s+\d/i.test(l)) || null;
  const supportedFlags = [...new Set([...text.matchAll(/(--[a-z0-9_]+)/g)].map(m => m[1]))].sort();
  const info = { executable: exe, sha256, helpExitCode: help.status, version, supportedFlags };
  try { fs.writeFileSync(path.join(outDir, "presentmon-help.txt"), text); } catch {}
  try { fs.writeFileSync(path.join(outDir, "presentmon-info.json"), JSON.stringify(info, null, 2) + "\n"); } catch {}
  return info;
}

function captureSlotIdentity(outDir) {
  const who = "/mnt/c/Windows/System32/whoami.exe";
  const groupsRes = spawnSync(who, ["/groups"], { encoding: "utf8" });
  const privRes = spawnSync(who, ["/priv"], { encoding: "utf8" });
  const groups = [];
  for (const line of (groupsRes.stdout || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    const m = /^(.*?)\s+(S-1-[0-9-]+)(?:\s+(.*))?$/.exec(trimmed);
    if (!m) continue;
    groups.push({ sid: m[2], attributes: (m[3] || "").trim() });
  }
  const find = sid => groups.find(g => g.sid === sid) || null;
  const perf = find("S-1-5-32-559");
  const integrity = groups.find(g => /^S-1-16-/.test(g.sid)) || null;
  const admin = find("S-1-5-32-544");
  const privileges = [];
  for (const line of (privRes.stdout || "").split(/\r?\n/)) {
    const m = /^(Se\w+)\s+(.+?)\s+(Disabled|Enabled)\s*$/.exec(line.trim());
    if (m) privileges.push({ name: m[1], state: m[3] });
  }
  const info = {
    capturedAt: new Date().toISOString(),
    groups,
    performanceLogUsers: perf
      ? { sid: perf.sid, attributes: perf.attributes, enabled: /Enabled group/i.test(perf.attributes) && !/deny only/i.test(perf.attributes) }
      : { sid: "S-1-5-32-559", present: false, enabled: false },
    integrity: integrity ? { sid: integrity.sid, attributes: integrity.attributes } : null,
    administrators: admin ? { sid: admin.sid, attributes: admin.attributes } : null,
    privileges,
  };
  try { fs.writeFileSync(path.join(outDir, "slot-token.json"), JSON.stringify(info, null, 2) + "\n"); } catch {}
  return info;
}

function parseCsvLine(line) {
  const out = [];
  let cur = "", q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { out.push(cur); cur = ""; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

function parseFrameTime(row) {
  const cols = ["CPUStartDateTime", "TimeInSeconds", "DateTime", "CPUStartTime"];
  for (const c of cols) {
    if (row[c] !== undefined && row[c] !== "") {
      const raw = row[c].trim();
      let t = Date.parse(raw);
      if (Number.isNaN(t) && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(raw)) {
        t = Date.parse(`${raw.replace(" ", "T")}${windowsOffsetSuffix()}`);
      }
      if (!Number.isNaN(t)) return t;
      if (c === "TimeInSeconds") {
        const n = Number(raw);
        if (Number.isFinite(n)) return n * 1000;
      }
    }
  }
  return null;
}

function numeric(row, names) {
  for (const n of names) {
    if (row[n] !== undefined && row[n] !== "" && row[n] !== "N/A") {
      const v = Number(row[n]);
      if (Number.isFinite(v)) return v;
    }
  }
  return null;
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, (sorted.length - 1) * p));
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function summarizeFrames(csv, targetPid, interval) {
  const frames = [];
  for (const row of csv.rows) {
    const t = parseFrameTime(row);
    if (t === null) continue;
    if (interval && (t < interval.startMs - 1 || t > interval.endMs + 1)) continue;
    frames.push({
      t,
      present: numeric(row, ["MsBetweenPresents", "msBetweenPresents"]),
      display: numeric(row, ["MsBetweenDisplayChange", "msBetweenDisplayChange"]),
      untilDisplayed: numeric(row, ["MsUntilDisplayed", "msUntilDisplayed"]),
      cpuTime: numeric(row, ["MsCPUTime", "msCPUTime"]),
      swapChain: row.SwapChainAddress || row.SwapchainAddress || "",
      runtime: row.Runtime || "",
      presentMode: row.PresentMode || "",
      syncInterval: row.SyncInterval ?? "",
      dropped: row.Dropped ?? "",
      timeInSeconds: numeric(row, ["TimeInSeconds", "timeInSeconds"]),
    });
  }
  const realFrames = frames.filter(f => f.swapChain && !/^0x0+$/i.test(f.swapChain));
  const presentValues = [];
  for (let i = 1; i < realFrames.length; i++) {
    const v = realFrames[i].present;
    if (v !== null && v > 0 && v < 10000) presentValues.push(v);
  }
  const displayValues = [];
  for (let i = 1; i < realFrames.length; i++) {
    const v = realFrames[i].display;
    if (v !== null && v > 0 && v < 10000) displayValues.push(v);
  }
  const untilDisplayedValues = realFrames.map(f => f.untilDisplayed).filter(v => v !== null && v >= 0);
  const stats = (vals) => {
    const s = [...vals].sort((a, b) => a - b);
    return {
      n: s.length,
      p50: percentile(s, 0.5),
      p95: percentile(s, 0.95),
      p99: percentile(s, 0.99),
      max: s.length ? s[s.length - 1] : null,
      mean: s.length ? s.reduce((a, b) => a + b, 0) / s.length : null,
      hitches16_7: s.filter(v => v > 16.7).length,
      hitches33_3: s.filter(v => v > 33.3).length,
      hitches50: s.filter(v => v > 50).length,
    };
  };
  const uniqueSwap = [...new Set(realFrames.map(f => f.swapChain).filter(Boolean))];
  const rowsWithAnyDisplay = realFrames.filter(f => f.display !== null && f.display > 0).length;
  return {
    totalRows: frames.length,
    realSwapchainRows: realFrames.length,
    nonRealSwapchainRows: frames.length - realFrames.length,
    firstTimestamp: realFrames.length ? new Date(realFrames[0].t).toISOString() : null,
    lastTimestamp: realFrames.length ? new Date(realFrames[realFrames.length - 1].t).toISOString() : null,
    swapchains: uniqueSwap,
    swapchainCount: uniqueSwap.length,
    present: stats(presentValues),
    display: stats(displayValues),
    rowsWithDisplayInterval: rowsWithAnyDisplay,
    untilDisplayed: untilDisplayedValues.length ? stats(untilDisplayedValues) : null,
    presentModes: [...new Set(realFrames.map(f => f.presentMode).filter(Boolean))],
    rows: realFrames,
  };
}

function analyzeMetrics(metricsJson, activeStartMs, activeEndMs, pids) {
  const out = {};
  for (const pid of pids) {
    const pts = [];
    for (const s of metricsJson.samples || []) {
      const t = Date.parse(s.at);
      if (t < activeStartMs - 200 || t > activeEndMs + 200) continue;
      const p = s.pids?.[String(pid)];
      if (p) pts.push({ t, cpuMs: p.cpuMs, ws: p.workingSetBytes, priv: p.privateBytes });
    }
    if (pts.length < 2) {
      out[String(pid)] = { samples: pts.length, available: false };
      continue;
    }
    const first = pts[0], last = pts[pts.length - 1];
    const wall = last.t - first.t;
    const cpu = wall > 0 ? ((last.cpuMs - first.cpuMs) / wall) * 100 : null;
    const ws = pts.map(p => p.ws).filter(v => Number.isFinite(v));
    const priv = pts.map(p => p.priv).filter(v => Number.isFinite(v));
    out[String(pid)] = {
      available: true,
      samples: pts.length,
      wallMs: wall,
      cpuPercentOneCore: cpu,
      workingSetMeanBytes: ws.length ? ws.reduce((a, b) => a + b, 0) / ws.length : null,
      workingSetMaxBytes: ws.length ? Math.max(...ws) : null,
      privateMaxBytes: priv.length ? Math.max(...priv) : null,
      startedAt: new Date(first.t).toISOString(),
      finishedAt: new Date(last.t).toISOString(),
    };
  }
  return out;
}

function analyzeGpu(gpuJson, activeStartMs, activeEndMs, pids) {
  if (!gpuJson || !gpuJson.supported) return { supported: false, error: gpuJson?.error || "unavailable", pids: {} };
  const out = { supported: true, pids: {} };
  for (const pid of pids) {
    const rows = [];
    for (const s of gpuJson.samples || []) {
      const t = Date.parse(s.at);
      if (t < activeStartMs - 1000 || t > activeEndMs + 1000) continue;
      const p = s.pids?.[String(pid)];
      if (p && p.engines > 0) rows.push(p);
    }
    const sums = rows.map(r => r.sumPercent).filter(Number.isFinite);
    const maxs = rows.map(r => r.maxPercent).filter(Number.isFinite);
    out.pids[String(pid)] = {
      samples: rows.length,
      engineSamples: rows.length ? rows[0].engines : 0,
      sumPercentMean: sums.length ? sums.reduce((a, b) => a + b, 0) / sums.length : null,
      sumPercentMax: sums.length ? Math.max(...sums) : null,
      maxEnginePercentMax: maxs.length ? Math.max(...maxs) : null,
    };
  }
  return out;
}

function readProcSample(pid) {
  if (!pid) return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    const fields = stat.slice(close + 2).split(" ");
    const utime = Number(fields[11] || 0), stime = Number(fields[12] || 0);
    const clockTicks = 100;
    let rssKb = null;
    try {
      const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
      const m = status.match(/VmRSS:\s+(\d+)\s+kB/);
      if (m) rssKb = Number(m[1]);
    } catch {}
    return { at: Date.now(), cpuSec: (utime + stime) / clockTicks, rssBytes: rssKb ? rssKb * 1024 : null };
  } catch { return null; }
}

async function sampleBroker(brokerPid, activeStartMs, activeEndMs) {
  if (!brokerPid) return null;
  const first = readProcSample(brokerPid);
  const timer = setInterval(() => {}, 1000);
  try { await sleep(Math.max(0, activeEndMs - Date.now())); } finally { clearInterval(timer); }
  const last = readProcSample(brokerPid);
  if (!first || !last) return { available: false };
  const wall = last.at - first.at;
  return {
    available: true,
    label: "isolated WSL broker (separate from Windows app process)",
    cpuPercentOneCore: wall > 0 ? ((last.cpuSec - first.cpuSec) * 1000 / wall) * 100 : null,
    rssBytes: last.rssBytes,
  };
}

async function captureScreenshot(tag, hwnd, runDir, extra = {}) {
  const pngWin = winScratchFile(`shot-${tag}.png`);
  const argsShot = ["shot", "--desktop", desktop, "--hwnd", String(hwnd), "--out", pngWin, "--flags", String(extra.flags ?? 2)];
  const r = runSync("bash", [desktopTool, ...argsShot], { encoding: "utf8" });
  let shot = { ok: false, raw: (r.stdout || "").trim() };
  try { shot = JSON.parse(r.stdout); } catch {}
  const pngWsl = toWsl(pngWin);
  if (!shot.ok || !fs.existsSync(pngWsl)) return { shot, png: null };
  const dst = path.join(runDir, `shot-${tag}.png`);
  fs.copyFileSync(pngWsl, dst);
  const size = fs.statSync(dst).size;
  let ocr = null;
  if (extra.ocr !== false) {
    const parts = [];
    for (const psm of ["6", "11"]) {
      const ocrBase = path.join(runDir, `shot-${tag}-ocr-${psm}`);
      const tr = spawnSync("tesseract", [dst, ocrBase, "--psm", psm], { encoding: "utf8" });
      if (tr.status === 0 && fs.existsSync(ocrBase + ".txt")) parts.push(fs.readFileSync(ocrBase + ".txt", "utf8"));
    }
    if (parts.length) ocr = parts.join("\n");
  }
  return { shot, png: dst, bytes: size, ocr };
}

function avgColorStats(pngPath) {
  // Lightweight PNG byte diversity proxy; real OCR/text checks use tesseract.
  const b = fs.readFileSync(pngPath);
  return { bytes: b.length };
}

async function runCase(variant, caseDef, runLabel, exePaths, opts = {}) {
  const runDir = makeRunDir(runLabel);
  const sourceBefore = synthetic ? null : statSource();
  const scenario = caseDef.scenario;
  const speed = caseDef.speed;
  let app = null;
  let pm = null, metrics = null, gpu = null;
  const base = {
    run: runLabel,
    variant,
    variantName: variantName(variant),
    case: caseDef.key,
    scenario,
    speed,
    synthetic,
    sourceUnchanged: null,
    window: null,
    result: null,
    error: null,
  };
  try {
    app = await startVariant(variant, scenario, speed, runLabel, exePaths);
    await sleep(600);
    let info = desktopInfo(app.hwnd);
    // Snapshot window geometry only (no pixels/content).
    base.window = {
      width: Number(info.width), height: Number(info.height),
      clientWidth: Number(info.clientWidth), clientHeight: Number(info.clientHeight),
      dpi: Number(info.dpi), title: info.title || "", className: info.class || "",
    };
    const dpiScale = (Number(info.dpi) || 96) / 96;
    const casePlayClick = {
      x: playClick.x ?? Math.round(24 * dpiScale),
      y: playClick.y ?? Math.round(73 * dpiScale),
    };
    const clientW = Number(info.clientWidth) || 1480;
    const clientH = Number(info.clientHeight) || 900;
    const wheelX = Math.round(clientW * wheelPoint.fx);
    const wheelY = Math.round(clientH * wheelPoint.fy);
    const captureSeconds = caseDef.captureSeconds;
    const lead = caseDef.leadMs;
    const totalTimed = Math.ceil((lead + caseDef.activeMs + 700) / 1000) + 1;
    const tag = `${runLabel}-${variant}-${caseDef.key}`;
    metrics = startMetrics(tag, [app.pid], totalTimed);
    gpu = startGpu(tag, [app.pid], totalTimed);
    pm = startPresentMon(tag, app.pid, totalTimed);
    const brokerFirst = variant === "gui-v2" && app.brokerPid ? readProcSample(app.brokerPid) : null;
    await sleep(lead);
    const triggerAt = new Date().toISOString();
    let triggerMs = Date.parse(triggerAt);
    let input = null;
    let controlTrigger = null;
    let scrollInput = null;
    let triggerKind = caseDef.kind;

    if (caseDef.kind === "stream") {
      if (variant === "gui-v2" && !guiClickPath) {
        const t = new Date().toISOString();
        triggerMs = Date.parse(t);
        controlTrigger = { at: t, op: "play" };
        await controlRequest(app.runtime, { op: "play" });
        triggerKind = "control-play";
      } else {
        input = await inputScript("click", app.hwnd, { tag: `${tag}-play`, clickX: casePlayClick.x, clickY: casePlayClick.y, x: casePlayClick.x, y: casePlayClick.y }).run();
        if (Number.isFinite(Date.parse(input?.startedAt))) triggerMs = Date.parse(input.startedAt);
        triggerKind = "posted-click";
      }
    } else if (caseDef.kind === "scroll") {
      scrollInput = await inputScript("wheel", app.hwnd, { tag: `${tag}-wheel`, wheelX, wheelY, notches: caseDef.notches, intervalMs: caseDef.wheelIntervalMs, delta: 120 }).run();
      if (Number.isFinite(Date.parse(scrollInput?.startedAt))) triggerMs = Date.parse(scrollInput.startedAt);
      triggerKind = "posted-wheel";
    } else if (caseDef.kind === "mixed") {
      if (variant === "gui-v2" && !guiClickPath) {
        const t = new Date().toISOString();
        triggerMs = Date.parse(t);
        controlTrigger = { at: t, op: "play" };
        await controlRequest(app.runtime, { op: "play" });
        await sleep(caseDef.scrollDelayMs);
        scrollInput = await inputScript("wheel", app.hwnd, { tag: `${tag}-wheel`, wheelX, wheelY, notches: caseDef.notches, intervalMs: caseDef.wheelIntervalMs, delta: 120 }).run();
        triggerKind = "control-play+posted-wheel";
      } else {
        input = await inputScript("clickwheel", app.hwnd, {
          tag: `${tag}-clickwheel`, clickX: casePlayClick.x, clickY: casePlayClick.y, x: casePlayClick.x, y: casePlayClick.y,
          delayMs: caseDef.scrollDelayMs, wheelX, wheelY, notches: caseDef.notches, intervalMs: caseDef.wheelIntervalMs,
          delta: 120,
        }).run();
        if (Number.isFinite(Date.parse(input?.startedAt))) triggerMs = Date.parse(input.startedAt);
        triggerKind = "posted-click+wheel";
      }
    }
    const activeStartMs = triggerMs;
    const activeEndMs = triggerMs + caseDef.activeMs;
    const waitUntil = activeEndMs + 400;
    if (Date.now() < waitUntil) await sleep(waitUntil - Date.now());
    const [pmRes] = await Promise.all([pm.done, metrics.done, gpu.done]);
    let brokerCost = null;
    if (variant === "gui-v2" && app.brokerPid) {
      const last = readProcSample(app.brokerPid);
      if (brokerFirst && last) {
        const wall = last.at - brokerFirst.at;
        brokerCost = {
          available: true,
          label: "isolated WSL broker (separate from Windows app process)",
          cpuPercentOneCore: wall > 0 ? ((last.cpuSec - brokerFirst.cpuSec) * 1000 / wall) * 100 : null,
          rssBytes: last.rssBytes,
        };
      } else brokerCost = { available: false };
    }
    let csvPath = null;
    if (fs.existsSync(pm.csvWsl)) {
      csvPath = path.join(runDir, "presentmon.csv");
      const filtered = filterCsvPid(pm.csvWsl, app.pid);
      fs.writeFileSync(csvPath, filtered);
      // Keep only the target-PID CSV; remove scratch capture and PresentMon log.
      try { fs.rmSync(pm.csvWsl, { force: true }); fs.rmSync(pm.logWsl, { force: true }); } catch {}
    }
    const csv = csvPath ? parsePresentMonCsv(csvPath, app.pid) : { header: [], rows: [] };
    const frames = summarizeFrames(csv, app.pid, { startMs: activeStartMs, endMs: activeEndMs });
    const metricJson = fs.existsSync(metrics.outWsl) ? readJsonFile(metrics.outWsl) : null;
    const gpuJson = fs.existsSync(gpu.outWsl) ? readJsonFile(gpu.outWsl) : null;
    if (metricJson) fs.writeFileSync(path.join(runDir, "metrics.json"), JSON.stringify(metricJson, null, 2));
    if (gpuJson) fs.writeFileSync(path.join(runDir, "gpu.json"), JSON.stringify(gpuJson, null, 2));
    const cpuRam = metricJson ? analyzeMetrics(metricJson, activeStartMs, activeEndMs, [app.pid]) : null;
    const gpuSummary = analyzeGpu(gpuJson, activeStartMs, activeEndMs, [app.pid]);
    let shot = null;
    if (allowCaptures) {
      shot = await captureScreenshot(`${tag}-after`, app.hwnd, runDir, { flags: 2 });
    }
    const launchMetaSanitized = app.launchMeta ? {
      appSha: app.launchMeta.appSha, coreSha: app.launchMeta.coreSha,
      stereoTree: app.launchMeta.stereoTree, pasteTree: app.launchMeta.pasteTree,
      stereoVariant: app.launchMeta.stereoVariant ?? variantName(variant),
      stereoPatch: app.launchMeta.stereoPatch ?? null,
      sourceLabel: app.launchMeta.sourceLabel, localSession: app.launchMeta.localSession,
      sessionBytes: app.launchMeta.sessionBytes,
    } : null;
    const result = {
      variant,
      variantName: variantName(variant),
      case: caseDef.key,
      scenario,
      speed,
      run: runLabel,
      triggerKind,
      triggerAt,
      activeStartAt: new Date(activeStartMs).toISOString(),
      activeEndAt: new Date(activeEndMs).toISOString(),
      trigger: input || scrollInput || controlTrigger || null,
      scroll: scrollInput,
      window: base.window,
      pid: app.pid,
      swapchains: frames.swapchains,
      frameSource: "PresentMon/ETW target render PID, real nonzero swapchain; MsBetweenPresents = presented to the OS (not displayed)",
      presentedToOs: frames.present,
      displayedCadence: {
        n: frames.display.n,
        rowsWithDisplayInterval: frames.rowsWithDisplayInterval,
        p50: frames.display.p50, p95: frames.display.p95, p99: frames.display.p99,
        max: frames.display.max,
        hitches16_7: frames.display.hitches16_7,
        hitches33_3: frames.display.hitches33_3,
        hitches50: frames.display.hitches50,
      },
      untilDisplayed: frames.untilDisplayed,
      presentModes: frames.presentModes,
      totalPresentMonRowsInActiveWindow: frames.totalRows,
      realSwapchainRowsInActiveWindow: frames.realSwapchainRows,
      nonRealSwapchainRowsExcluded: frames.nonRealSwapchainRows,
      osProcess: cpuRam?.[String(app.pid)] || null,
      gpu: gpuSummary,
      brokerWsl: brokerCost,
      capture: allowCaptures && shot ? {
        png: shot.png ? path.basename(shot.png) : null,
        bytes: shot.bytes || 0,
        shot: shot.shot,
        ocrExcerpt: shot.ocr ? shot.ocr.slice(0, 1500) : null,
      } : null,
      launchMeta: launchMetaSanitized,
    };
    if (!synthetic) {
      const validity = validateSource(sourceBefore);
      base.sourceUnchanged = validity.unchanged;
      result.sourceUnchanged = validity.unchanged;
      if (!validity.unchanged) {
        result.invalid = true;
        result.invalidReason = "source-mutated";
      }
      // Keep only non-content stat numbers.
      result.sourceStat = { before: validity.before, after: validity.after };
    }
    await app.cleanup();
    app = null;
    fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify(result, null, 2));
    return result;
  } catch (error) {
    try { if (app) await app.cleanup(); } catch {}
    base.error = String(error?.message || error).replaceAll(sessionPath || "", "<session>");
    if (!synthetic) {
      try { base.sourceUnchanged = validateSource(sourceBefore).unchanged; } catch {}
    }
    fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify(base, null, 2));
    return base;
  }
}

function filterCsvPid(csvPath, targetPid) {
  const text = fs.readFileSync(csvPath, "utf8").replace(/^\uFEFF/, "");
  const lines = text.split(/\r?\n/).filter(l => l.trim().length);
  if (!lines.length) return "";
  const header = parseCsvLine(lines[0]);
  const pidIdx = header.findIndex(h => /^ProcessID$/i.test(h));
  const out = [lines[0]];
  for (let i = 1; i < lines.length; i++) {
    const vals = parseCsvLine(lines[i]);
    if (pidIdx >= 0 && Number(vals[pidIdx]) !== Number(targetPid)) continue;
    out.push(lines[i]);
  }
  return out.join("\n") + "\n";
}

const CASES = [
  { key: "streaming80", scenario: "streaming", speed: 80, kind: "stream", leadMs: 2000, activeMs: 8000, captureSeconds: 11 },
  { key: "streaming400", scenario: "streaming", speed: 400, kind: "stream", leadMs: 2000, activeMs: 4000, captureSeconds: 7 },
  { key: "history", scenario: "history", speed: 80, kind: "scroll", leadMs: 1600, activeMs: 5000, notches: 16, wheelIntervalMs: 60, captureSeconds: 8 },
  { key: "mixed80", scenario: "mixed", speed: 80, kind: "mixed", leadMs: 2000, activeMs: 8000, scrollDelayMs: 1200, notches: 8, wheelIntervalMs: 60, captureSeconds: 11 },
];

async function openProbeVariant(variant, exePaths, label) {
  let app = null;
  const result = { variant, variantName: variantName(variant), ms: null, source: null, numericOnly: true, error: null };
  try {
    if (variant === "gui-v2") {
      app = await startVariant(variant, "history", 80, label, exePaths, { openProbe: true });
      await sleep(900);
      const opened = await controlRequest(app.runtime, { op: "open", path: sessionPath });
      if (opened.ok !== true) throw new Error("open action refused");
      let st = null;
      for (let i = 0; i < 120; i++) {
        st = await controlRequest(app.runtime, { op: "status" });
        if (st.openActionId === opened.openActionId && Number.isFinite(st.appReportedOpenFrameMs)) {
          result.ms = st.appReportedOpenFrameMs;
          break;
        }
        await sleep(100);
      }
      if (result.ms === null) throw new Error("app-reported open frame not reported");
      result.source = "companion frameStats first frame after open rows broadcast";
    } else {
      const outWin = winScratchFile(`open-probe-${label}-${variant}.json`);
      const outWsl = toWsl(outWin);
      try { fs.rmSync(outWsl, { force: true }); } catch {}
      app = await startVariant(variant, "history", 80, label, exePaths, { openProbeOut: outWin });
      for (let i = 0; i < 300; i++) {
        if (fs.existsSync(outWsl)) {
          try {
            const v = readJsonFile(outWsl);
            if (Number.isFinite(v.openFrameMs)) { result.ms = v.openFrameMs; break; }
          } catch {}
        }
        await sleep(50);
      }
      if (result.ms === null) throw new Error("app-reported open frame not written");
      result.source = "native app first frame after open action";
    }
    result.ms = Number(Number(result.ms).toFixed(3));
  } catch (error) {
    result.error = String(error?.message || error).replaceAll(sessionPath || "", "<session>");
  } finally {
    try { if (app) await app.cleanup(); } catch {}
  }
  return result;
}

async function parity(exePaths) {
  const report = { checks: [], summary: null };
  for (const variant of variants) {
    const check = { variant, ok: false, window: null, capture: null, controls: null, folds: null, sessions: null, error: null };
    let app = null;
    try {
      app = await startVariant(variant, "streaming", 320, `parity-${variant}`, exePaths, { autoplay: variant !== "gui-v2", sessionPath: path.join(repo, "fixtures", "fold-parity.jsonl") });
      await sleep(700);
      if (variant === "gui-v2") {
        let st = await controlRequest(app.runtime, { op: "status" });
        if (!st.playing && st.tokens < st.maxTokens) {
          await controlRequest(app.runtime, { op: "toggle" });
          st = await controlRequest(app.runtime, { op: "status" });
        }
        for (let i = 0; i < 80; i++) {
          st = await controlRequest(app.runtime, { op: "status" });
          if (!st.playing && st.tokens >= st.maxTokens) break;
          await sleep(250);
        }
        check.streamEnd = { scenario: st.scenario, playing: st.playing, tokens: st.tokens, maxTokens: st.maxTokens, rows: st.rows };
      } else {
        await sleep(5200);
      }
      const info = desktopInfo(app.hwnd);
      check.window = { width: Number(info.width), height: Number(info.height), clientWidth: Number(info.clientWidth), clientHeight: Number(info.clientHeight), dpi: Number(info.dpi), title: info.title || "" };
      const shot = await captureScreenshot(`parity-${variant}`, app.hwnd, outDir, { flags: 2 });
      check.capture = { ok: !!(shot.png && shot.bytes > 2000), bytes: shot.bytes || 0, png: shot.png ? path.basename(shot.png) : null };
      const ocr = shot.ocr || "";
      const headerOcr = ocr.split(/Metrics boundaries/i)[0];
      check.controls = {
        playPause: /Play\s*\/\s*Pause/i.test(ocr),
        restart: /\bRestart\b/i.test(ocr),
        seek: /\bSeek\b/i.test(ocr),
        speed: /\bSpeed\b/i.test(ocr),
        sessions: /\bSessions\b/i.test(ocr),
        scan: /Scan Pi\s+sessions/i.test(ocr),
        openReadOnly: /Open read-only/i.test(ocr),
        shortScenarioLabel: /\bStreaming\b/i.test(headerOcr) && !/full history|final turn|history \+ final turn/i.test(headerOcr),
        boundariesFirstSentence: /Metrics boundaries:\s*local telemetry is a window paint proxy/i.test(ocr),
      };
      let upOcr = "";
      try {
        const cw = Number(info.clientWidth) || 1480;
        const ch = Number(info.clientHeight) || 900;
        await inputScript("wheel", app.hwnd, { tag: `parity-${variant}-up`, wheelX: Math.round(cw * 0.5), wheelY: Math.round(ch * 0.72), notches: 12, intervalMs: 60, delta: -120 }).run();
        await sleep(450);
        const shotUp = await captureScreenshot(`parity-${variant}-up`, app.hwnd, outDir, { flags: 2 });
        upOcr = shotUp.ocr || "";
        check.capture.upPng = shotUp.png ? path.basename(shotUp.png) : null;
      } catch {}
      const foldOcr = `${ocr}\n${upOcr}`;
      check.folds = {
        reasoningVisible: /fold parity reasoning|describe the follow policy|telemetry boundaries in a few Markdown blocks|mixed scenario should load/i.test(foldOcr),
        toolCallVisible: /Tool call/i.test(foldOcr) && /cargo run/i.test(foldOcr),
        toolCallArgumentsVisible: /self-check/i.test(foldOcr),
        workGroupHeaderVisible: /Worked for/i.test(ocr),
      };
      if (variant === "gui-v2") {
        const sessions = await controlRequest(app.runtime, { op: "sessions" });
        const target = (sessions.sessions || []).find(e => !e.selected && typeof e.path === "string" && e.path.includes("/fixtures/"));
        let sessionSwitch = null;
        if (target) {
          const before = await controlRequest(app.runtime, { op: "status" });
          const opened = await controlRequest(app.runtime, { op: "open", path: target.path });
          await sleep(700);
          const after = await controlRequest(app.runtime, { op: "status" });
          sessionSwitch = {
            targetLabel: target.label,
            openOk: opened.ok === true,
            rowsChanged: before.rowsHash !== after.rowsHash,
            sessionPathChanged: before.sessionPath !== after.sessionPath,
          };
        }
        check.sessions = {
          count: (sessions.sessions || []).length,
          hasMessageCountInUi: /messages\b/i.test(ocr),
          hasSizeInUi: /\bB\b/.test(ocr),
          hasReadOnlyNoteInUi: /Read-only saved sessions/i.test(ocr),
          scanVisible: /Scan Pi sessions/i.test(ocr),
          openReadOnlyVisible: /Open read-only/i.test(ocr),
          switch: sessionSwitch,
        };
      }
      check.error = null;
    } catch (error) {
      check.error = String(error?.message || error).replaceAll(sessionPath || "", "<session>");
    } finally {
      try { if (app) await app.cleanup(); } catch {}
    }
    report.checks.push(check);
  }
  const guiCheck = report.checks.find(c => c.variant === "gui-v2");
  if (guiCheck) {
    let toolApp = null;
    try {
      toolApp = await startVariant("gui-v2", "history", 80, "parity-gui-v2-tool", exePaths, { sessionPath: path.join(repo, "fixtures", "fold-history-parity.jsonl") });
      await sleep(900);
      let st = await controlRequest(toolApp.runtime, { op: "status" });
      for (let i = 0; i < 40; i++) {
        st = await controlRequest(toolApp.runtime, { op: "status" });
        if (st.rows > 0) break;
        await sleep(150);
      }
      await sleep(2500);
      const shot = await captureScreenshot("parity-gui-v2-tool", toolApp.hwnd, outDir, { flags: 2 });
      const toolOcr = shot.ocr || "";
      guiCheck.folds.secondCapture = {
        png: shot.png ? path.basename(shot.png) : null,
        scenario: st.scenario,
        rows: st.rows,
        toolRowVisible: /\bbash\b/i.test(toolOcr),
        toolCallVisible: /Tool call/i.test(toolOcr) && /cargo run/i.test(toolOcr),
        toolCallArgumentsVisible: /cargo run/i.test(toolOcr) && /self-check/i.test(toolOcr),
        workGroupHeaderVisible: /Worked for/i.test(toolOcr),
      };
      guiCheck.folds.toolCallVisible = guiCheck.folds.toolCallVisible || guiCheck.folds.secondCapture.toolCallVisible;
      guiCheck.folds.toolCallArgumentsVisible = guiCheck.folds.toolCallArgumentsVisible || guiCheck.folds.secondCapture.toolCallArgumentsVisible;
      guiCheck.folds.workGroupHeaderVisible = guiCheck.folds.workGroupHeaderVisible || guiCheck.folds.secondCapture.workGroupHeaderVisible;
      guiCheck.folds.toolRowVisible = Boolean(guiCheck.folds.secondCapture.toolRowVisible);
      guiCheck.folds.expandedWorkVisible = Boolean(guiCheck.folds.workGroupHeaderVisible || guiCheck.folds.toolRowVisible || guiCheck.folds.toolCallVisible || guiCheck.folds.toolCallArgumentsVisible);
    } catch (error) {
      guiCheck.folds.secondCapture = { error: String(error?.message || error).replaceAll(sessionPath || "", "<session>") };
    } finally {
      try { if (toolApp) await toolApp.cleanup(); } catch {}
    }
  }
  report.openProbes = [];
  for (const variant of variants) {
    report.openProbes.push(await openProbeVariant(variant, exePaths, `open-synthetic-${variant}`));
  }
  const shapes = report.checks.map(c => c.window && `${c.window.clientWidth}x${c.window.clientHeight}@${c.window.dpi}`);
  const nativeFoldsOk = report.checks.filter(c => c.variant !== "gui-v2").every(c => c.folds && c.folds.reasoningVisible && c.folds.toolCallVisible && c.folds.toolCallArgumentsVisible);
  const guiFoldsOk = Boolean(guiCheck && guiCheck.folds && guiCheck.folds.expandedWorkVisible && guiCheck.folds.toolCallArgumentsVisible);
  report.summary = {
    clientShapes: shapes,
    sameClientShape: shapes.length === variants.length && new Set(shapes).size === 1,
    controlsMatched: report.checks.every(c => c.controls && Object.values(c.controls).every(Boolean)),
    transcriptViewport: { contentWidthDip: 760, heightDip: 330, contentWidthPx: 1140, heightPx: 495 },
    allFoldablesExpandedAfterStreaming: nativeFoldsOk && guiFoldsOk,
    guiV2CompletedFoldablesVisible: guiFoldsOk,
    openProbesNumeric: report.openProbes.every(p => !p.error && Number.isFinite(p.ms)),
  };
  report.ok = Boolean(
    report.summary.sameClientShape &&
    report.summary.controlsMatched &&
    report.summary.allFoldablesExpandedAfterStreaming &&
    report.checks.every(c => c.capture?.ok &&
      (c.variant !== "gui-v2" || (c.sessions?.hasMessageCountInUi && c.sessions?.hasReadOnlyNoteInUi && c.sessions?.scanVisible && c.sessions?.openReadOnlyVisible && c.sessions?.switch?.openOk && c.sessions?.switch?.rowsChanged && c.sessions?.switch?.sessionPathChanged))) &&
    report.summary.guiV2CompletedFoldablesVisible &&
    report.summary.openProbesNumeric
  );
  return report;
}

function rotated(list, n) {
  const k = ((n % list.length) + list.length) % list.length;
  return [...list.slice(k), ...list.slice(0, k)];
}

async function feasibility(exePaths) {
  const report = { checks: [], sessions: null, folds: [], signals: {}, captures: [] };
  // Check PresentMon + windows + captures + session open for each variant on synthetic fixture History.
  for (const variant of variants) {
    const check = { variant, ok: false, window: null, presentmon: null, capture: null, error: null };
    let app = null;
    try {
      app = await startVariant(variant, "history", 80, `feas-${variant}`, exePaths);
      await sleep(700);
      const info = desktopInfo(app.hwnd);
      check.window = { width: Number(info.width), height: Number(info.height), clientWidth: Number(info.clientWidth), clientHeight: Number(info.clientHeight), dpi: Number(info.dpi), title: info.title || "" };
      const shot = await captureScreenshot(`feas-${variant}`, app.hwnd, outDir, { flags: 2 });
      check.capture = { ok: !!(shot.png && shot.bytes > 2000), bytes: shot.bytes || 0, png: shot.png ? path.basename(shot.png) : null, shot: shot.shot, ocrHasControl: shot.ocr ? /LPT-3061/i.test(shot.ocr) : false, ocrText: shot.ocr ? shot.ocr.slice(0, 1800) : null };
      // Short PresentMon signal check with a scroll trigger.
      check.pid = app.pid;
      check.hwnd = app.hwnd;
      const pm = startPresentMon(`feas-${variant}`, app.pid, 3);
      await sleep(800);
      const wheel = await inputScript("wheel", app.hwnd, { tag: `feas-${variant}-wheel`, wheelX: Math.round((Number(info.clientWidth) || 1480) * wheelPoint.fx), wheelY: Math.round((Number(info.clientHeight) || 900) * wheelPoint.fy), notches: 8, intervalMs: 60, delta: 120 }).run();
      const pmDone = await pm.done;
      const stdoutFile = path.join(outDir, `feas-${variant}-presentmon-stdout.txt`);
      const stderrFile = path.join(outDir, `feas-${variant}-presentmon-stderr.txt`);
      fs.writeFileSync(stdoutFile, pmDone.stdout || "");
      fs.writeFileSync(stderrFile, pmDone.stderr || "");
      let csv = { header: [], rows: [] };
      let csvInfo = { exists: false, file: null, bytes: 0, header: [], totalRows: 0, targetPidRows: 0 };
      if (fs.existsSync(pm.csvWsl)) {
        const filtered = filterCsvPid(pm.csvWsl, app.pid);
        const dst = path.join(outDir, `feas-${variant}-presentmon.csv`);
        fs.writeFileSync(dst, filtered);
        csv = parsePresentMonCsv(dst, app.pid);
        const rawLines = fs.readFileSync(pm.csvWsl, "utf8").split(/\r?\n/).filter(l => l.trim().length);
        csvInfo = {
          exists: true, file: path.basename(dst), bytes: fs.statSync(dst).size,
          header: csv.header, totalRows: Math.max(0, rawLines.length - 1), targetPidRows: csv.rows.length,
          targetPid: app.pid, filteredToTargetPidOnly: true,
        };
        try { fs.rmSync(pm.csvWsl, { force: true }); } catch {}
        try { fs.rmSync(pm.logWsl, { force: true }); } catch {}
      }
      const frames = summarizeFrames(csv, app.pid, null);
      const hasPresent = frames.present.n > 0;
      const hasDisplay = frames.display.n > 0;
      check.presentmon = {
        executable: presentMonExe,
        argv: pm.argv,
        targetPid: app.pid,
        targetHwnd: app.hwnd,
        exitCode: pmDone.code,
        signal: pmDone.signal,
        stdout: { file: path.basename(stdoutFile), bytes: Buffer.byteLength(pmDone.stdout || ""), text: (pmDone.stdout || "").slice(0, 4000) },
        stderr: { file: path.basename(stderrFile), bytes: Buffer.byteLength(pmDone.stderr || ""), text: (pmDone.stderr || "").slice(0, 4000) },
        csv: csvInfo,
        rows: frames.totalRows,
        swapchains: frames.swapchains,
        swapchainCount: frames.swapchainCount,
        presentN: frames.present.n,
        presentP50: frames.present.p50,
        presentP95: frames.present.p95,
        presentMax: frames.present.max,
        displayN: frames.display.n,
        rowsWithDisplayInterval: frames.rowsWithDisplayInterval,
        displayP50: frames.display.p50,
        displayP95: frames.display.p95,
        presentModes: frames.presentModes,
        hasCommonPresentObservable: hasPresent && frames.swapchainCount > 0,
        hasDisplayedCadence: hasDisplay,
      };
      check.foldOcr = shot.ocr ? {
        reasoning: /compare both engines|same event stream/i.test(shot.ocr),
        toolCall: /renderer-notes|docs\/renderer|path/i.test(shot.ocr),
        toolOutput: /Renderer notes|Selection should work/i.test(shot.ocr),
        diff: /follow: tail-only|layout: sidebar|@@/i.test(shot.ocr),
      } : null;
      check.ok = !!(check.capture.ok && check.capture.ocrHasControl && check.presentmon.hasCommonPresentObservable);
      if (variant === "gui-v2") {
        // Verify UI lists sessions and broker supports in-place read-only open on synthetic fixtures.
        const sessions = await controlRequest(app.runtime, { op: "sessions" });
        const fixtureEntries = (sessions.sessions || []).filter(e => e.path && e.path.includes("/fixtures/"));
        let switchRes = null;
        const target = fixtureEntries.find(e => e.label && /release/i.test(e.label) && !e.selected) || fixtureEntries.find(e => !e.selected);
        if (target) {
          const before = await controlRequest(app.runtime, { op: "status" });
          switchRes = await controlRequest(app.runtime, { op: "open", path: target.path });
          await sleep(700);
          const after = await controlRequest(app.runtime, { op: "status" });
          const shot2 = await captureScreenshot("feas-gui-v2-open", app.hwnd, outDir, { flags: 2 });
          switchRes = {
            targetLabel: target.label, beforeRowsHash: before.rowsHash, afterRowsHash: after.rowsHash,
            rowsChanged: before.rowsHash !== after.rowsHash, sessionPathChanged: before.sessionPath !== after.sessionPath,
            ocrChanged: shot.ocr && shot2.ocr ? shot.ocr !== shot2.ocr : null,
            screenshot: shot2.png ? path.basename(shot2.png) : null,
            ocrHasControl: shot2.ocr ? /LPT-3061/i.test(shot2.ocr) : false,
          };
        }
        // The default Pi sessions folder is scanned only on explicit user action;
      // synthetic feasibility never triggers that scan (avoids touching real sessions).
        check.sessions = {
          initialCount: (sessions.sessions || []).length,
          hasPath: (sessions.sessions || []).every(e => typeof e.path === "string"),
          hasSizeText: (sessions.sessions || []).every(e => typeof e.sizeText === "string"),
          hasMessageCount: (sessions.sessions || []).every(e => Number.isInteger(e.messageCount)),
          hasOpenReadOnlyInUi: !!(shot.ocr && /Open read-only/i.test(shot.ocr) && /Scan Pi sessions/i.test(shot.ocr)),
          switch: switchRes,
          scanCount: null,
        };
      }
    } catch (error) {
      check.error = String(error?.message || error).replaceAll(sessionPath || "", "<session>");
    } finally {
      try { if (app) await app.cleanup(); } catch {}
    }
    report.checks.push(check);
  }
  report.ok = report.checks.every(c => c.ok);
  return report;
}


async function runOpenCase(variant, runLabel, exePaths) {
  const runDir = makeRunDir(runLabel);
  const sourceBefore = synthetic ? null : statSource();
  const result = { variant, case: "open", scenario: "history", speed: 80, run: runLabel, okay: false };
  let launchEnv = null;
  let marker = null;
  let runtime = null;
  try {
    let spec = null;
    if (variant === "rune" || variant === "gpui") {
      const exe = exePaths[variant];
      const fixturesWin = toWin(path.join(repo, "fixtures"));
      const sessionWin = toWin(sessionPath);
      spec = {
        exe,
        args: ["--fixtures-dir", fixturesWin, "--session", sessionWin, "--scenario", "history", "--speed", "80"],
        env: null,
        cwd: "C:\\Windows",
        presentMon: toWin(presentMonExe),
        csv: winScratchFile(`open-${runLabel}-${variant}.csv`),
        out: winScratchFile(`open-${runLabel}-${variant}.json`),
        session: sanitizeName(`lpt3061_open_${nativeRunId}_${runLabel}_${variant}`).slice(0, 60),
        timedSeconds: 6,
        resumeDelayMs: 1500,
        afterSeconds: 4,
      };
    } else {
      marker = `/tmp/lpt3061-bench-${nativeRunId}-${sanitizeName(runLabel)}-open.current`;
      launchEnv = {
        ...env,
        LPT3061_MARKER: marker,
        LPT3061_ALLOW_LOCAL_SESSION: synthetic ? "0" : "1",
      };
      if (args.appExe) launchEnv.HERDR_APP_EXE = args.appExe;
      if (args.installedMods) launchEnv.LPT3061_INSTALLED_MODS = args.installedMods;
      if (args.coreBin) launchEnv.LPT3061_CORE = args.coreBin;
      const start = await runAsync("bash", [path.join(scripts, "launch.sh"), "start", "--scenario", "history", "--speed", "80", "--session", sessionPath], { env: launchEnv });
      if (start.code !== 0) throw new Error(`launch.sh start failed: ${(start.stderr || start.stdout).slice(0, 400)}`);
      runtime = fs.readFileSync(marker, "utf8").trim();
      const launchJsonWin = fs.readFileSync(path.join(runtime, "win-launch-json.txt"), "utf8").trim();
      const launchJson = JSON.parse(fs.readFileSync(toWsl(launchJsonWin), "utf8"));
      const appEnv = {
        HERDR_APP_HOME: launchJson.appHome,
        HC_SESSION: launchJson.session,
        HC_NO_AUTOSTART: "1",
        HC_NO_REGISTRY_ENV: "1",
        HERDR_RELEASES_URL: "http://127.0.0.1:9",
        HERDR_TELEMETRY: "0",
        HERDR_USAGE_SOURCE: "windows",
        LOCALAPPDATA: launchJson.localAppData,
        APPDATA: launchJson.roamingAppData,
        USERPROFILE: launchJson.userProfile,
        TEMP: launchJson.tempDir,
        TMP: launchJson.tempDir,
        HERDR_TEST_INPUT: null,
        WSLENV: null,
      };
      spec = {
        exe: launchJson.exe,
        args: [],
        env: appEnv,
        cwd: launchJson.workDir,
        presentMon: toWin(presentMonExe),
        csv: winScratchFile(`open-${runLabel}-${variant}.csv`),
        out: winScratchFile(`open-${runLabel}-${variant}.json`),
        session: sanitizeName(`lpt3061_open_${nativeRunId}_${runLabel}_${variant}`).slice(0, 60),
        timedSeconds: 6,
        resumeDelayMs: 1500,
        afterSeconds: 4,
      };
    }
    const specWin = winScratchFile(`open-spec-${runLabel}-${variant}.json`);
    fs.writeFileSync(toWsl(specWin), JSON.stringify(spec, null, 2));
    const scriptWin = toWin(path.join(scripts, "bench-win-launch.ps1"));
    const outWin = winScratchFile(`open-${runLabel}-${variant}.stdout.txt`);
    const errWin = winScratchFile(`open-${runLabel}-${variant}.stderr.txt`);
    const r = await runAsync(desktopTool, [
      "run", "--desktop", desktop, "--join", "--timeout", "120s", "--propagate-exit",
      "--stdout", outWin, "--stderr", errWin, "--",
      PS_WIN, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptWin, "-Spec", specWin,
    ], { env: { ...env, ...(launchEnv || {}) } });
    if (r.code !== 0) {
      let detail = "";
      try { detail = fs.readFileSync(toWsl(errWin), "utf8").slice(0, 500); } catch {}
      throw new Error(`suspended launch helper failed code=${r.code} ${detail}`);
    }
    const launched = readJsonFile(toWsl(spec.out));
    const csvWsl = toWsl(spec.csv);
    let frames = null;
    let csvSaved = null;
    if (fs.existsSync(csvWsl)) {
      csvSaved = path.join(runDir, "presentmon.csv");
      fs.writeFileSync(csvSaved, filterCsvPid(csvWsl, launched.pid));
      const parsed = parsePresentMonCsv(csvSaved, launched.pid);
      frames = summarizeFrames(parsed, launched.pid, null);
      try { fs.rmSync(csvWsl, { force: true }); } catch {}
    }
    const resumeMs = Date.parse(launched.resumeAt);
    let firstFrameMs = null;
    if (frames && frames.rows.length) {
      const ts = frames.rows.map(f => f.t).filter(Number.isFinite);
      if (ts.length) {
        const first = Math.min(...ts);
        firstFrameMs = first - resumeMs;
      }
    }
    Object.assign(result, {
      okay: firstFrameMs !== null && firstFrameMs >= 0 && firstFrameMs < 60000,
      pid: launched.pid,
      hwnd: launched.hwnd,
      resumeAt: launched.resumeAt,
      firstWindowAt: launched.firstWindowAt,
      firstWindowMs: launched.firstWindowMs,
      firstFrameMs,
      present: frames ? frames.present : null,
      display: frames ? { n: frames.display.n, p50: frames.display.p50, p95: frames.display.p95, p99: frames.display.p99, rowsWithDisplayInterval: frames.rowsWithDisplayInterval } : null,
      presentModes: frames ? frames.presentModes : null,
      csv: csvSaved ? path.basename(csvSaved) : null,
    });
    if (!synthetic) {
      const validity = validateSource(sourceBefore);
      result.sourceUnchanged = validity.unchanged;
      result.sourceStat = { before: validity.before, after: validity.after };
      if (!validity.unchanged) { result.invalid = true; result.invalidReason = "source-mutated"; }
    }
  } catch (error) {
    result.error = String(error?.message || error).replaceAll(sessionPath || "", "<session>");
  } finally {
    if (launchEnv) {
      try { await runAsync("bash", [path.join(scripts, "launch.sh"), "cleanup"], { env: launchEnv }); } catch {}
      try { if (marker && fs.existsSync(marker)) fs.rmSync(marker, { force: true }); } catch {}
    }
  }
  fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify(result, null, 2));
  return result;
}

async function main() {
  const exePaths = copyArtifacts();
  const sourceRoot = env.PI_NATIVE_SOURCE || repo;
  report.artifacts = {
    runeSha256: sha256File(path.join(binDirWsl, "lpt3057-rune.exe")),
    gpuiSha256: sha256File(path.join(binDirWsl, "lpt3057-gpui.exe")),
    hostSha256: sha256File(path.join(sourceRoot, "artifacts/linux/lpt3061-gui-v2-host")),
    appInstalledSha256: sha256File(args.appExe || env.HERDR_APP_EXE),
    coreSha256: sha256File(env.LPT3061_CORE || path.join(os.homedir(), ".local/bin/herdr-core")),
  };
  resolveSession();
  windowsUtcOffsetMinutes = detectWindowsUtcOffsetMinutes();
  report.windowsUtcOffsetMinutes = windowsUtcOffsetMinutes;
  report.session = { kind: sessionMeta.kind, bytes: sessionMeta.bytes, messageCountExpected: args.expectedMessages ? Number(args.expectedMessages) : undefined, contentCaptured: false };
  if (mode !== "parity") {
    if (!fs.existsSync(presentMonExe)) throw new Error("PresentMon executable not found");
    try { fs.chmodSync(presentMonExe, 0o755); } catch {}
    report.presentMonInfo = inspectPresentMon(presentMonExe, outDir);
    report.slotIdentity = captureSlotIdentity(outDir);
  }
  report.open = [];
  if (mode === "parity") {
    report.parity = await parity(exePaths);
    report.openEndpoint = {
      status: "app-reported",
      metric: "first frame with selected session rows measured from open action (not launch)",
      numericOnly: true,
      probes: report.parity.openProbes,
    };
    report.ok = report.parity.ok;
  } else if (mode === "feasibility") {
    report.feasibility = await feasibility(exePaths);
    report.feasibility.openChecks = [];
    report.openEndpoint = {
      status: "app-reported",
      metric: "first frame with selected session rows measured from open action (not launch)",
      numericOnly: true,
      probes: [],
    };
    report.ok = report.feasibility.ok;
  } else {
    const cases = CASES.filter(c => !caseFilter || caseFilter.has(c.key));
    report.caseDefinitions = cases.map(c => ({ key: c.key, scenario: c.scenario, speed: c.speed, kind: c.kind, activeMs: c.activeMs, leadMs: c.leadMs, scrollNotches: c.notches, wheelIntervalMs: c.wheelIntervalMs, scrollDelayMs: c.scrollDelayMs }));
    const openProbes = [];
    for (let r = 0; r < runs; r++) {
      for (const variant of rotated(variants, r)) {
        const probe = await openProbeVariant(variant, exePaths, `open-r${r + 1}-${variant}`);
        openProbes.push({ ...probe, run: r + 1 });
        console.log(`BENCH_OPEN variant="${variantName(variant)}" run=${r + 1} ms=${probe.ms ?? "ERROR"}${probe.error ? ` error=${probe.error}` : ""}`);
      }
    }
    report.openEndpoint = {
      status: "app-reported",
      metric: "first frame with selected session rows measured from open action (not launch)",
      numericOnly: true,
      probes: openProbes,
      byVariant: variants.map(variant => {
        const runsMs = openProbes.filter(p => p.variant === variant && Number.isFinite(p.ms)).map(p => p.ms);
        const sorted = [...runsMs].sort((a, b) => a - b);
        const median = sorted.length ? (sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2) : null;
        return { variant, variantName: variantName(variant), runsMs, medianMs: median === null ? null : Number(median.toFixed(3)) };
      }),
    };
    for (let ci = 0; ci < cases.length; ci++) {
      const c = cases[ci];
      for (let r = 0; r < runs; r++) {
        const order = rotated(variants, r + ci);
        for (const variant of order) {
          const label = `${c.key}-r${r + 1}-${variant}`;
          const res = await runCase(variant, c, label, exePaths);
          report.cases.push(res);
          console.log(`BENCH_RUN ${label} ${res.error ? "ERROR" : `present_n=${res.present?.n ?? 0} display_n=${res.display?.n ?? 0}`}`);
        }
      }
    }
    report.ok = report.cases.length > 0 && report.cases.every(c => !c.error && !c.invalid && c.presentedToOs?.n > 0) && openProbes.every(p => !p.error && Number.isFinite(p.ms));
  }
  report.finishedAt = new Date().toISOString();
  // Raw summary without any local session path.
  fs.writeFileSync(path.join(outDir, "summary.json"), JSON.stringify(report, null, 2));
  // Copy pins/self-check receipts if supplied by the job.
  for (const name of ["host-selfcheck.txt", "lpt3057-rune.exe-selfcheck.txt", "lpt3057-gpui.exe-selfcheck.txt", "windows-version.txt"]) {
    const inResult = path.join(env.PI_NATIVE_RESULT_DIR || outDir, name);
    const inSource = path.join(sourceRoot, "artifacts/windows", name);
    const src = fs.existsSync(inResult) ? inResult : (fs.existsSync(inSource) ? inSource : null);
    if (src && path.resolve(src) !== path.resolve(path.join(outDir, name))) copyIfExists(src, path.join(outDir, name));
  }
  console.log(`BENCH_DONE mode=${mode} ok=${report.ok} summary=${path.join(outDir, "summary.json")}`);
  if (!report.ok) process.exitCode = 1;
}

main().catch(error => {
  report.error = String(error?.message || error).replaceAll(sessionPath || "", "<session>");
  report.finishedAt = new Date().toISOString();
  try { fs.writeFileSync(path.join(outDir, "summary.json"), JSON.stringify(report, null, 2)); } catch {}
  console.error(`BENCH_FAIL ${report.error}`);
  process.exitCode = 1;
});
