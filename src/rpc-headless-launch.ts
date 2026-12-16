// What the headless entry (`rpc-pane-runtime.ts launch`, LPT-2655) needs from the launched Pi before it can stage a
// pane: which Pi to run, which session it opens, and which arguments the RPC child gets at first start and after a loss.
import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** The parts of Pi's package this entry uses. The installed Pi's own copy is loaded, never a bundled one. */
export type PiPackage = {
  parseArgs(args: string[]): ParsedPiArgs;
  getAgentDir(): string;
  SessionManager: {
    create(cwd: string, sessionDir?: string, options?: { id?: string }): OpenedSession;
    open(path: string, sessionDir?: string): OpenedSession;
    continueRecent(cwd: string, sessionDir?: string): OpenedSession;
    findById(cwd: string, id: string, sessionDir?: string): { path: string } | undefined;
  };
};

type OpenedSession = { getSessionFile(): string | undefined; getSessionId(): string; getHeader(): { cwd?: string } | null;
  getBranch(): Array<{ type: string; provider?: string; modelId?: string; thinkingLevel?: string }>;
  buildSessionContext(): { messages: unknown[] } };

export type ParsedPiArgs = {
  help?: boolean; version?: boolean; mode?: string; print?: boolean; export?: string; noSession?: boolean; resume?: boolean;
  continue?: boolean; session?: string; sessionId?: string; fork?: string; sessionDir?: string; apiKey?: string;
  listModels?: string | true; messages: string[]; fileArgs: string[];
  diagnostics: Array<{ type: string; message: string }>;
};

/** A refusal whose text is safe to show: it never carries an argument value. */
export class HeadlessLaunchError extends Error {}

const SESSION_VALUE_FLAGS = new Set(["--session", "--session-id"]);
const NAME_FLAGS = new Set(["--name", "-n"]);
const SESSION_FLAGS = new Set(["-c", "--continue"]);
const FIRST_START_ONLY = new Set(["--herdr-workflow-recovery"]);

function findExecutable(name: string, env: NodeJS.ProcessEnv): string {
  for (const directory of (env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(directory)) continue;
    const candidate = join(directory, name);
    try {
      accessSync(candidate, constants.X_OK);
      const real = realpathSync(candidate);
      if (statSync(real).isFile()) return real;
    } catch { /* Try the next directory. */ }
  }
  throw new HeadlessLaunchError(`The launch could not find \`${name}\` on PATH.`);
}

/** Resolve the installed Pi and its Node interpreter through the pane's PATH. */
export function findPiEntry(env: NodeJS.ProcessEnv): string { return findExecutable("pi", env); }
export function findNode(env: NodeJS.ProcessEnv): string { return findExecutable("node", env); }

function piPackageRoot(entry: string): string {
  for (let directory = dirname(entry); dirname(directory) !== directory; directory = dirname(directory)) {
    try {
      if (JSON.parse(readFileSync(join(directory, "package.json"), "utf8")).name === "@earendil-works/pi-coding-agent") return directory;
    } catch { /* Keep walking up. */ }
  }
  throw new HeadlessLaunchError("The headless launch could not find the Pi package of `pi`.");
}

export async function loadPiPackage(entry: string): Promise<PiPackage> {
  try {
    return await import(pathToFileURL(join(piPackageRoot(entry), "dist", "index.js")).href) as PiPackage;
  } catch (error) {
    throw error instanceof HeadlessLaunchError ? error : new HeadlessLaunchError("The headless launch could not load Pi.");
  }
}

/** `--agent-dir` only moves Pi's directory; Pi's parser does not know it. Returns the value and the other arguments. */
export function splitAgentDir(args: string[]): { agentDir?: string; rest: string[] } {
  const rest: string[] = [];
  let agentDir: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--agent-dir" && i + 1 < args.length) agentDir = args[++i];
    else rest.push(args[i]!);
  }
  return { agentDir, rest };
}

/** Refuses what a headless pane cannot reproduce on recovery. Same limits as the terminal-to-GUI switch. */
export function checkHeadlessArgs(parsed: ParsedPiArgs): void {
  if (parsed.diagnostics.some(item => item.type === "error")) throw new HeadlessLaunchError("Pi does not accept these arguments.");
  if (parsed.help || parsed.version || parsed.listModels) throw new HeadlessLaunchError("A headless pane cannot run Pi help, version or model listing.");
  if (parsed.mode || parsed.print || parsed.export) throw new HeadlessLaunchError("A headless pane always runs Pi RPC; remove --mode, --print and --export.");
  if (parsed.noSession) throw new HeadlessLaunchError("A headless pane needs a saved session; remove --no-session.");
  if (parsed.fork || parsed.resume) throw new HeadlessLaunchError("A headless pane cannot --fork or --resume; open the session with --session.");
  if (parsed.apiKey !== undefined) throw new HeadlessLaunchError("A headless pane cannot safely resume a launch with --api-key. Configure the credential in Pi.");
  if (parsed.messages.length || parsed.fileArgs.length) throw new HeadlessLaunchError("A headless pane takes its task through Pi RPC, not as arguments.");
}

/** Where the pane's session lives. A new session gets its header written now, so Core can reopen it before the first message. */
export function openSession(pi: PiPackage, parsed: ParsedPiArgs, cwd: string): { file: string; id: string; created: boolean } {
  const sessionDir = parsed.sessionDir ? resolve(cwd, parsed.sessionDir) : undefined;
  let session: OpenedSession;
  if (parsed.session) {
    const named = /[\\/]/.test(parsed.session) || parsed.session.endsWith(".jsonl");
    const path = named ? resolve(cwd, parsed.session) : pi.SessionManager.findById(cwd, parsed.session, sessionDir)?.path;
    if (!path || !existsSync(path)) throw new HeadlessLaunchError("The session named by --session does not exist.");
    session = pi.SessionManager.open(path, sessionDir);
  } else if (parsed.continue) session = pi.SessionManager.continueRecent(cwd, sessionDir);
  else {
    const existing = parsed.sessionId ? pi.SessionManager.findById(cwd, parsed.sessionId, sessionDir)?.path : undefined;
    session = existing ? pi.SessionManager.open(existing, sessionDir) : pi.SessionManager.create(cwd, sessionDir, parsed.sessionId ? { id: parsed.sessionId } : undefined);
  }
  const file = session.getSessionFile();
  if (!file) throw new HeadlessLaunchError("Pi did not choose a session file.");
  const created = !existsSync(file);
  if (created) {
    const header = session.getHeader();
    if (!header) throw new HeadlessLaunchError("Pi did not create a session header.");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(header) + "\n", { flag: "wx", mode: 0o600 });
  } else if (session.getHeader()?.cwd && resolve(session.getHeader()!.cwd!) !== resolve(cwd)) {
    throw new HeadlessLaunchError("Start the headless pane in the saved session's own working directory.");
  }
  return { file: realpathSync(file), id: session.getSessionId(), created };
}

/** The launch arguments and the recovery arguments retain model selection, including for a header-only session. */
export function headlessChildArgs(rest: string[], file: string, agentDir?: string): { args: string[]; resumeArgs: string[] } {
  const args: string[] = [];
  const resumeArgs: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (SESSION_VALUE_FLAGS.has(arg)) i++;
    else if (SESSION_FLAGS.has(arg) || FIRST_START_ONLY.has(arg)) continue;
    else if (NAME_FLAGS.has(arg)) args.push(arg, ...(i + 1 < rest.length ? [rest[++i]!] : []));
    else { args.push(arg); resumeArgs.push(arg); }
  }
  const tail = agentDir ? ["--agent-dir", agentDir] : [];
  return { args: ["--session", file, ...args, ...tail], resumeArgs: ["--session", file, ...resumeArgs, ...tail] };
}

/** Pi only restores selection automatically when its session context contains messages. */
export function headlessResumeArgs(pi: PiPackage, file: string, args: string[]): string[] {
  const session = pi.SessionManager.open(file);
  const branch = session.getBranch().reverse();
  const hasMessages = session.buildSessionContext().messages.length > 0;
  const model = branch.find(entry => entry.type === "model_change" && entry.provider && entry.modelId);
  const thinking = branch.find(entry => entry.type === "thinking_level_change" && entry.thinkingLevel);
  const omit = new Set<string>();
  if (hasMessages || model) { omit.add("--provider"); omit.add("--model"); }
  if (hasMessages || thinking) omit.add("--thinking");
  const result: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (omit.has(arg)) i++;
    else result.push(arg);
  }
  if (!hasMessages && model) result.push("--provider", model.provider!, "--model", model.modelId!);
  if (!hasMessages && thinking) result.push("--thinking", thinking.thinkingLevel!);
  return result;
}

/** The Herdr CLI the same way Herdr's orchestration finds it. */
export function findHc(env: NodeJS.ProcessEnv, home = homedir()): string {
  if (env.HC_BIN) return env.HC_BIN;
  for (const directory of [...(env.PATH ?? "").split(delimiter), join(home, ".local", "bin")]) {
    const candidate = join(directory, "hc");
    if (directory && existsSync(candidate)) return candidate;
  }
  return "hc";
}
