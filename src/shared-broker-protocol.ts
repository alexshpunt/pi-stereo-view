import { SHARED_PANE_PROTOCOL_VERSION, type SharedPaneBrokerMessage, type SharedPaneStubMessage } from "./rpc-pane-broker-contract.ts";
import type { SharedBrokerFrame } from "./shared-broker-jsonl.ts";

type Check = (value: unknown) => boolean;
type Shape = Record<string, Check>;
type Schema = { required: Shape; optional?: Shape; raw?: boolean | ((message: Record<string, unknown>) => boolean) };

const object: Check = value => value !== null && typeof value === "object" && !Array.isArray(value);
const string: Check = value => typeof value === "string";
const id: Check = value => typeof value === "string" && value.length > 0;
const boolean: Check = value => typeof value === "boolean";
const number: Check = value => typeof value === "number" && Number.isFinite(value);
const decimal: Check = value => typeof value === "string" && /^(?:0|[1-9][0-9]*)$/.test(value);
const natural: Check = value => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const positive: Check = value => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const oneOf = (...values: unknown[]): Check => value => values.includes(value);
const nullable = (check: Check): Check => value => value === null || check(value);
const shape = (required: Shape, optional: Shape = {}): Check => value => {
  if (!object(value)) return false;
  const record = value as Record<string, unknown>;
  return Object.entries(required).every(([key, check]) => Object.hasOwn(record, key) && check(record[key])) &&
    Object.entries(optional).every(([key, check]) => !Object.hasOwn(record, key) || check(record[key])) &&
    Object.keys(record).every(key => Object.hasOwn(required, key) || Object.hasOwn(optional, key));
};

const position = shape({ epoch: id, sequence: natural });
const fence = shape({ brokerGeneration: id, paneId: id });
const fenceFields = { brokerGeneration: id, paneId: id };
const boundary = shape({ dev: natural, ino: natural, size: natural });
const bridgeTokens = shape({ terminal: id, ask: id }, { process: id });
const bridgeConnection: Check = value => shape({ connected: boolean, everConnected: boolean })(value) &&
  (!(value as { connected: boolean }).connected || (value as { everConnected: boolean }).everConnected);
const bridgeState = shape({ terminal: bridgeConnection, ask: bridgeConnection, process: bridgeConnection });
const targets = shape({ terminal: id, ask: id }, { process: id });
const controller = shape({ cwd: id, agentDir: id, directory: id, model: string, thinking: string,
  leafId: nullable(string), initialBoundary: nullable(boundary), bridgeTokens },
  { terminal: string, piVersion: string, verboseStartup: boolean, holdWritesUntilReady: boolean });
const core = shape({ endpoint: id, generation: id });
const fenced = (required: Shape = {}, optional?: Shape, raw?: Schema["raw"]): Schema => ({
  required: { ...fenceFields, ...required }, optional, raw,
});

const stubSchemas: Record<SharedPaneStubMessage["type"], Schema> = {
  register: { required: { protocolVersion: oneOf(SHARED_PANE_PROTOCOL_VERSION), registrationCapability: id, core,
    paneId: id, rootPid: positive, childId: id, childPid: positive, childStartTime: decimal, sessionId: id, sessionFile: id,
    headless: boolean, controller, attachment: oneOf("initial", "reattach"), stream: position, turnStart: nullable(position) }, optional: { bridgeState } },
  record: fenced({ epoch: id, sequence: positive, byteLength: positive }, undefined, true),
  "history-head": fenced({ epoch: id, sequence: positive, byteLength: positive }, undefined, true),
  gap: fenced({ requested: position, earliestAvailable: nullable(position), reason: oneOf("epoch", "missing", "quota", "storage", "malformed") }),
  "pending-ui-upsert": fenced({ revision: natural, requestId: id, byteLength: positive }, undefined, true),
  "pending-ui-remove": fenced({ revision: positive, requestId: id }),
  "pending-ui-barrier": fenced({ revision: natural, position }),
  "mutation-result": fenced({ requestId: id, outcome: oneOf("completed", "rejected", "unknown") },
    { byteLength: positive, reason: string }, message => message.outcome === "completed"),
  "pane-close": fenced(),
  "pane-retire": fenced(),
  "pane-selection": fenced({ requestId: id }),
  "controller-result": fenced({ requestId: id, outcome: oneOf("ok", "error") }, { reason: string }),
  "controller-close": fenced({}, { reason: string }),
};

const brokerSchemas: Record<SharedPaneBrokerMessage["type"], Schema> = {
  registered: { required: { protocolVersion: oneOf(SHARED_PANE_PROTOCOL_VERSION), fence } },
  incompatible: { required: { supportedVersion: positive } },
  "registration-rejected": { required: { reason: string } },
  "pane-retired": fenced(),
  "pane-selection-result": fenced({ requestId: id, outcome: oneOf("ok", "error") }, { model: id, thinking: id }),
  ack: fenced({ epoch: id, sequence: natural }),
  replay: fenced({ after: position }),
  reattached: fenced({ position, uiRevision: natural }),
  unrecoverable: fenced({ reason: string }),
  mutation: fenced({ requestId: id, byteLength: positive }, undefined, true),
  "pending-ui-response": fenced({ requestId: id, byteLength: positive }, undefined, true),
  "controller-start": fenced({ requestId: id, socket: id, bridgeTargets: targets }),
  "controller-ready": fenced({ requestId: id }),
  "controller-status": fenced({ state: oneOf("idle", "working", "blocked", "error") }),
  "controller-startup-phase": fenced({ phase: natural, label: string, writer: boolean }),
  "controller-startup-progress": fenced({ phase: natural, value: number }),
  "controller-stop": fenced({ requestId: id, mode: oneOf("gui", "tui"), model: string, thinking: string, deadline: number }, { attempt: string }),
  "controller-exit": fenced({}, { reason: string }),
};

/** A register on an unsupported version needs an incompatible response, not dispatch. */
export class IncompatibleSharedPaneProtocolError extends Error {
  readonly supportedVersion = SHARED_PANE_PROTOCOL_VERSION;
  constructor() { super("Incompatible shared pane protocol"); }
}

/** Validate an untrusted frame before dispatch. Direction identifies its sender; raw stays on frame. */
export function decodeSharedPaneMessage(frame: SharedBrokerFrame, direction: "stub"): SharedPaneStubMessage;
export function decodeSharedPaneMessage(frame: SharedBrokerFrame, direction: "broker"): SharedPaneBrokerMessage;
export function decodeSharedPaneMessage(frame: SharedBrokerFrame, direction: "stub" | "broker"): SharedPaneStubMessage | SharedPaneBrokerMessage;
export function decodeSharedPaneMessage(frame: SharedBrokerFrame, direction: "stub" | "broker"): SharedPaneStubMessage | SharedPaneBrokerMessage {
  const message = frame.envelope;
  if (!object(message) || typeof message.type !== "string") throw new Error("Invalid shared pane message");
  if (direction === "stub" && message.type === "register" && positive(message.protocolVersion) && message.protocolVersion !== SHARED_PANE_PROTOCOL_VERSION) {
    throw new IncompatibleSharedPaneProtocolError();
  }
  const schemas: Record<string, Schema> = direction === "stub" ? stubSchemas : brokerSchemas;
  const schema = Object.hasOwn(schemas, message.type) ? schemas[message.type] : undefined;
  if (!schema) throw new Error("Unknown shared pane message");
  if (!shape({ type: oneOf(message.type), ...schema.required }, schema.optional)(message)) throw new Error("Invalid shared pane message fields");
  if (message.type === "register" && ((message.attachment === "reattach") !== Object.hasOwn(message, "bridgeState"))) {
    throw new Error("Invalid bridge recovery state");
  }
  const needsRaw = typeof schema.raw === "function" ? schema.raw(message) : schema.raw === true;
  if (needsRaw !== (typeof frame.raw === "string") || needsRaw !== Object.hasOwn(message, "byteLength")) {
    throw new Error("Invalid shared pane payload");
  }
  if (needsRaw) {
    if (frame.raw!.includes("\n") || Buffer.byteLength(frame.raw!) !== message.byteLength) throw new Error("Invalid shared pane payload length");
    let payload: unknown;
    try { payload = JSON.parse(frame.raw!); } catch { throw new Error("Invalid shared pane payload JSON"); }
    if (!object(payload)) throw new Error("Invalid shared pane payload object");
  }
  if (message.type === "mutation-result") {
    if ((message.outcome === "rejected") !== Object.hasOwn(message, "reason")) throw new Error("Invalid mutation result");
  }
  if (message.type === "pane-selection-result") {
    const success = message.outcome === "ok";
    if (success !== Object.hasOwn(message, "model") || success !== Object.hasOwn(message, "thinking")) throw new Error("Invalid pane selection result");
  }
  if (message.type === "controller-result") {
    if ((message.outcome === "error") !== Object.hasOwn(message, "reason")) throw new Error("Invalid controller result");
  }
  return message as unknown as SharedPaneStubMessage | SharedPaneBrokerMessage;
}
