// An App lease lives on the same core as Pi. It contains no terminal or composer data.
export const CAPABILITY_DOC = "pi-paste-composer-stream";
export const CAPABILITY_RENEW_MS = 15_000;
export const CAPABILITY_TTL_MS = 45_000;
const MAX_CLOCK_SKEW_MS = 10_000;
const RENEWAL_SLOP_MS = 1000;
const RPC_TIMEOUT_MS = 4000;

/** @param {unknown} value @param {number} now */
export function capabilityExpiresAt(value, now) {
  if (!value || typeof value !== "object" || !("v" in value) || value.v !== 1 || !("issuedAt" in value)) return;
  const at = value.issuedAt;
  if (typeof at !== "number" || !Number.isSafeInteger(at) || at > now + MAX_CLOCK_SKEW_MS || at + CAPABILITY_TTL_MS <= now) return;
  return at + CAPABILITY_TTL_MS;
}

/**
 * A busy or old peer must not stop other machines renewing. Two capable Apps racing to
 * write one lease may conflict; the winning lease is enough and the next round rereads it.
 * @param {(string|null)[]} machines
 * @param {{probe: (on: string|null) => Promise<boolean>, call: (method: string, params: {name: string, on: string|null, version?: number, value?: unknown}) => Promise<unknown>, now?: () => number}} io
 */
export async function renewComposerCapability(machines, { probe, call, now = Date.now }) {
  for (const on of new Set(machines)) {
    try {
      const current = await call("doc.get", { name: CAPABILITY_DOC, on });
      if (!current || typeof current !== "object" || !("version" in current) ||
          typeof current.version !== "number" || !Number.isSafeInteger(current.version) || !("value" in current)) continue;
      const at = now();
      const expiresAt = capabilityExpiresAt(current.value, at);
      if (expiresAt !== undefined && expiresAt - at > CAPABILITY_TTL_MS - CAPABILITY_RENEW_MS + RENEWAL_SLOP_MS) continue;
      if (!await probe(on)) continue;
      await call("doc.set", { name: CAPABILITY_DOC, on, version: current.version, value: { v: 1, issuedAt: now() } });
    } catch { /* Missing peer or CAS lost. Retry on the next timer. */ }
  }
}

/**
 * One `hc connect` JSON-RPC stream for a renewal round. Plain functions on purpose: Herdr App
 * 0.1.18-fork.136 and older free a suspended async function whose locals only a closure still
 * captures (QuickJS GC bug, LPT-2092), so no stream handler may close over an async frame.
 * Handlers never throw back into the App.
 */
function openControl(spawn, after) {
  const control = spawn("hc", ["connect"], { on: null });
  let id = 0;
  let pending;
  let ended = false;
  const finish = (result, error) => {
    const request = pending;
    pending = undefined;
    if (error) request?.reject(error);
    else request?.resolve(result);
  };
  control.onLine((line) => {
    try {
      const response = JSON.parse(line);
      if (pending && response?.id === id) finish(response.result, response.error);
    } catch { /* Not a response to us. */ }
  });
  control.onExit(() => {
    ended = true;
    try { finish(undefined, new Error("Capability control stream closed")); } catch { /* Never throw into the App. */ }
  });
  const call = (method, params) => new Promise((resolve, reject) => {
    if (ended) return reject(new Error("Capability control stream closed"));
    const requestId = ++id;
    pending = { resolve, reject };
    after(() => {
      if (id !== requestId || !pending) return;
      finish(undefined, new Error("Capability RPC timed out"));
    });
    try { control.write(JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params })); }
    catch (error) { finish(undefined, error); }
  });
  return { call, kill: () => control.kill() };
}

/** Resolves true only if `node -p 1` runs on that machine through spawnStream. */
function probeStream(spawn, after, on) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn("node", ["-p", "1"], { on }); } catch { return resolve(false); }
    let seen = false;
    let done = false;
    child.onLine((line) => { if (line === "1") seen = true; });
    child.onExit((exit) => { done = true; resolve(seen && exit?.code === 0); });
    after(() => {
      if (done) return;
      resolve(false);
      try { child.kill(); } catch { /* Already gone. */ }
    });
  });
}

/**
 * The headless layout copy uses one short control stream for each renewal round. Probe the actual
 * spawnStream/Node route before advertising it; doc.get on a reachable core isn't enough. The
 * first round runs on a timer, not inside the caller's init.
 */
export function announceComposerCapability(spawn, machines, timer) {
  let renewing = false;
  const after = (callback) => timer.after(RPC_TIMEOUT_MS, callback);
  const probe = (on) => probeStream(spawn, after, on);
  const renew = async () => {
    if (renewing) return;
    renewing = true;
    let control;
    try {
      const peers = machines();
      control = openControl(spawn, after);
      await renewComposerCapability(peers, { probe, call: control.call });
    } catch { /* An older App or missing hc leaves v1 available. */ }
    finally {
      try { control?.kill(); } catch { /* Already closed. */ }
      renewing = false;
    }
  };
  timer.every(CAPABILITY_RENEW_MS, renew);
  timer.after(0, renew);
}
