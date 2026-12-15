/** Attachment version for the local port adapter. Its pi-* pipe records are local transport only,
 * not a complete network, recovery, or replay protocol. Incompatible versions must not attach. */
export const RPC_PANE_BROKER_PROTOCOL_VERSION = 1 as const;

/** Identity supplied by an authenticated stub for a Pi it already owns. */
export interface RpcPaneAttachment {
  protocolVersion: typeof RPC_PANE_BROKER_PROTOCOL_VERSION;
  childId: string;
  pid: number;
}

/** Wire protocol for the shared service. This is separate from the local port adapter above. */
export const SHARED_PANE_PROTOCOL_VERSION = 2 as const;

/**
 * A Unix stream carries UTF-8 JSONL envelopes. Every envelope carrying a Pi JSON
 * payload is followed by one raw Pi JSON line: `record`, `history-head`, `mutation`,
 * `pending-ui-upsert`, `pending-ui-response`, and completed `mutation-result`.
 * All other envelopes stand alone. byteLength is the exact number of UTF-8 bytes
 * in the raw line, excluding its LF delimiter.
 * Raw lines are never JSON-escaped into an envelope or truncated. Enforce both
 * limits while reading, before buffering an unbounded line. Invalid JSON, an
 * oversized line or a length mismatch fails that pane closed with a malformed gap:
 * a visible pane automatically falls back to TUI; a headless pane waits or restarts
 * according to its recovery trigger. Never silently skip a malformed frame.
 */
export const SHARED_PANE_MAX_ENVELOPE_BYTES = 64 * 1024;
export const SHARED_PANE_MAX_PI_LINE_BYTES = 128 * 1024 * 1024;

/** Canonical Core endpoint and incarnation, never the broker generation. Core has no
 * incarnation ID: use the PID from server.status on this socket together with Linux
 * /proc/<pid>/stat starttime, and re-check status and liveness at start to fence a
 * restart race. hello.generation is a protocol version, not a Core incarnation. */
export interface SharedCoreIdentity {
  endpoint: string;
  generation: string;
}

/**
 * Each broker attachment has a unique, unpredictable generation. Every message after
 * registration is fenced by this generation; neither side accepts an earlier attachment.
 * These identifiers are opaque and must not contain capabilities or other secrets.
 */
export interface SharedPaneFence {
  brokerGeneration: string;
  paneId: string;
}

/** Pane settings are explicit; the shared broker must not change its process-global
 * cwd or environment. Bridge tokens stay private and are never logged or labelled. */
export interface SharedPaneControllerMetadata {
  cwd: string;
  agentDir: string;
  /** Stub-owned pane directory; its listener names are not available to the broker. */
  directory: string;
  terminal?: string;
  model: string;
  thinking: string;
  leafId: string | null;
  /** Initial attachment only; reattach obtains a current boundary independently. */
  initialBoundary: { dev: number; ino: number; size: number } | null;
  piVersion?: string;
  verboseStartup?: boolean;
  holdWritesUntilReady?: boolean;
  /** Stable Pi-side tokens generated and retained by the stub before Pi starts. */
  bridgeTokens: { terminal: string; ask: string; process?: string };
}

/**
 * The 0700 runtime directory and Unix socket establish the trust boundary: the same
 * Unix uid is trusted (as is root). No SO_PEERCRED or native addon is required; a
 * hostile same-uid process is out of scope. The stub generates an unguessable
 * capability at start and retains it for its lifetime. The broker binds it to paneId
 * at initial registration and checks it at reattach; it separates pane routes, not
 * hostile same-uid processes. Never log it, expose it in Core labels or pass it to Pi.
 * Verify Core incarnation, pane root, child and session identity independently.
 */
export type SharedPaneBridgeState = Record<"terminal" | "ask" | "process", { connected: boolean; everConnected: boolean }>;

export type SharedPaneRegister = {
  type: "register";
  protocolVersion: typeof SHARED_PANE_PROTOCOL_VERSION;
  registrationCapability: string;
  core: SharedCoreIdentity;
  paneId: string;
  rootPid: number;
  childId: string;
  childPid: number;
  /** Decimal Linux /proc/<childPid>/stat starttime (field 22), captured immediately after spawn. */
  childStartTime: string;
  sessionId: string;
  sessionFile: string;
  headless: boolean;
  controller: SharedPaneControllerMetadata;
  attachment: "initial" | "reattach";
  /** Stub-observed bridge connections for this Pi incarnation; required on reattach. */
  bridgeState?: SharedPaneBridgeState;
  /** Epoch and last acknowledged record retained by the stub. */
  stream: SharedPanePosition;
  /** First record of the earliest turn without an acknowledged post-persistence settled head; null otherwise. */
  turnStart: SharedPanePosition | null;
};

export type SharedPaneRegistration =
  | { type: "registered"; protocolVersion: typeof SHARED_PANE_PROTOCOL_VERSION; fence: SharedPaneFence }
  /** No old-protocol compatibility: visible panes fall back; headless panes restart. */
  | { type: "incompatible"; supportedVersion: number }
  | { type: "registration-rejected"; reason: string };

/** Epoch changes when the Pi stream is replaced; records start at 1. Position 0 is before the first record. */
export interface SharedPanePosition {
  epoch: string;
  sequence: number;
}

/**
 * A complete, ordered Pi RPC JSON record. The stub retains all records from the
 * earliest turn without an acknowledged post-persistence settled head, including acknowledged
 * records; it frees that window only after that settled head is pinned and acknowledged. A new
 * controller rebuilds persisted state from the session file and get_state, then
 * replays the live turn from that boundary. No separate snapshot format is needed.
 */
export interface SharedPaneRecord extends SharedPaneFence, SharedPanePosition {
  type: "record";
  byteLength: number;
}

/** On reattach the stub sends its latest pinned stereo-history-head status before
 * ordinary replay, even when its original position was already acknowledged. This
 * frame does not advance acknowledgement; replay still starts at after + 1. The
 * broker must verify the head against the session and its boundary, and ensure the
 * position is not later than the snapshot barrier. Missing or unverifiable proof
 * makes reattachment unsafe. The raw payload is the original Pi status record. */
export interface SharedPaneHistoryHead extends SharedPaneFence, SharedPanePosition {
  type: "history-head";
  byteLength: number;
}

/** Cumulative acknowledgement after controller processing, not after socket receipt.
 * Ack does not free records from a turn until its settled history head is also acknowledged. */
export interface SharedPaneAck extends SharedPaneFence, SharedPanePosition {
  type: "ack";
}

/** Request records strictly after this position. Reattach starts before turnStart; an epoch mismatch is a gap. */
export interface SharedPaneReplay extends SharedPaneFence {
  type: "replay";
  after: SharedPanePosition;
}

/** Missing, invalid or unavailable records make recovery fail closed, never silently skip. */
export interface SharedPaneGap extends SharedPaneFence {
  type: "gap";
  requested: SharedPanePosition;
  earliestAvailable: SharedPanePosition | null;
  reason: "epoch" | "missing" | "quota" | "storage" | "malformed";
}

/**
 * On attachment the receiver starts with an empty set. The initial snapshot is a
 * sequence of upserts, all at the snapshot revision, followed by a barrier at that
 * revision and stream position; an empty snapshot sends just the barrier. Subsequent
 * changes have strictly consecutive revisions. A replacement applies every change
 * through the barrier, re-shows unresolved requests, and does not report reattachment
 * until both stream and UI revision reach that barrier. Missing revisions or an
 * inconsistent barrier fail closed. Upserts carry the original Pi request as raw JSON.
 * Pi RPC silently resolves dialogs on timeout or AbortSignal without a cancellation
 * record. Until subsequent stream events establish that the owning step moved on,
 * a snapshot can therefore re-show a stale dialog. Pi ignores a response for an
 * unknown request ID; the stub does not attempt to reproduce Pi's timer. Call ownership
 * is inferred only when exactly one tool is active and is otherwise ambiguous.
 */
export type SharedPanePendingUi = SharedPaneFence & (
  | { type: "pending-ui-upsert"; revision: number; requestId: string; byteLength: number }
  | { type: "pending-ui-remove"; revision: number; requestId: string }
  | { type: "pending-ui-barrier"; revision: number; position: SharedPanePosition }
);

/**
 * The stub atomically accepts a response or cancel by requestId at most once.
 * Writing the response line to Pi stdin is its commit point: the claimed request is
 * removed with a new revision and is never re-shown, even if the broker disconnects.
 * A response or cancel not yet accepted when the broker is gone is never sent
 * automatically; the still-pending request is re-shown after reattach. An stdin
 * write failure ends this Pi incarnation rather than reattaching it.
 */
export interface SharedPaneUiResponse extends SharedPaneFence {
  type: "pending-ui-response";
  requestId: string;
  byteLength: number;
}

/**
 * Reattachment is not initial launch: never spawn or kill the owned Pi or validate a
 * stale initial history boundary. Rebuild stream, pending UI, bridges and coherent
 * snapshot before this message; no mutations are accepted until it is sent. If any
 * transient state cannot be restored, report unrecoverable rather than publishing it.
 */
export type SharedPaneRecovery =
  | (SharedPaneFence & { type: "reattached"; position: SharedPanePosition; uiRevision: number })
  | (SharedPaneFence & { type: "unrecoverable"; reason: string });

/**
 * Stub-local recovery trigger. The 60-second default is configurable and applies only
 * to visible panes; headless panes wait without a deadline. An incompatible visible
 * pane or unrecoverable transient state falls back immediately. An incompatible
 * headless pane restarts on a new stub. Automatic transitions abort the turn, fence
 * the old writer, reopen the same session and send the distinct prompt «продолжай».
 */
export type SharedPaneRecoveryTrigger =
  | { type: "recovery-timeout" }
  | { type: "protocol-incompatible" }
  | { type: "unrecoverable-state"; reason: string };

/**
 * Each mutation has an ID unique to the pane. Its commit point is the stub writing
 * the request to Pi stdin. A disconnect after that point without a result means
 * outcome unknown: reconcile from authoritative state, never resend that requestId.
 * Rejected means the request is guaranteed not to have reached Pi. A fallback
 * continue prompt is a new mutation, not a replay of an uncertain operation.
 */
export interface SharedPaneMutation extends SharedPaneFence {
  type: "mutation";
  requestId: string;
  byteLength: number;
}

export type SharedPaneMutationResult = SharedPaneFence & (
  | { type: "mutation-result"; requestId: string; outcome: "completed"; byteLength: number }
  | { type: "mutation-result"; requestId: string; outcome: "rejected"; reason: string }
  | { type: "mutation-result"; requestId: string; outcome: "unknown" }
);

/** The stub keeps stable Pi-facing listeners and tokens. The broker binds separate
 * GUI and bridge sockets in its own private per-generation directory and publishes
 * their targets in controller-start. It cleans only its own directory, never the
 * stub-owned directory. The broker accepts the same bridge tokens. Proxy connections
 * are fenced and closed when the generation changes. Reconnection and pending state
 * must be verified, not assumed. */
export type SharedPaneControllerToStub = SharedPaneFence & (
  | { type: "controller-start"; requestId: string; socket: string; bridgeTargets: { terminal: string; ask: string; process?: string } }
  | { type: "controller-ready"; requestId: string }
  | { type: "controller-status"; state: "idle" | "working" | "blocked" | "error" }
  | { type: "controller-startup-phase"; phase: number; label: string; writer: boolean }
  | { type: "controller-startup-progress"; phase: number; value: number }
  /** deadline is Unix epoch milliseconds; each process converts it to its own monotonic clock. */
  | { type: "controller-stop"; requestId: string; mode: "gui" | "tui"; model: string; thinking: string; deadline: number; attempt?: string }
  | { type: "controller-exit"; reason?: string }
);

/** A disconnect before an acknowledged transition has an unknown outcome and must
 * not automatically repeat it. Start and ready fail rather than report success until
 * Core independently confirms the route and Pi/session identity. Runtime updates
 * restart the shared broker rather than replacing it in place. */
export type SharedPaneStubToController = SharedPaneFence & (
  | { type: "controller-result"; requestId: string; outcome: "ok" }
  | { type: "controller-result"; requestId: string; outcome: "error"; reason: string }
  | { type: "controller-close"; reason?: string }
);

/** Normal pane closure destroys registration; socket loss/detach does not. */
export interface SharedPaneClose extends SharedPaneFence {
  type: "pane-close";
}

/** A move retires this attachment before launching its replacement. The reply is sent
 * only after its controller closes, its capability-bound registration is removed and
 * the pane reservation is released. Losing the reply leaves the outcome unknown. */
export type SharedPaneRetirement = SharedPaneFence & ({ type: "pane-retire" } | { type: "pane-retired" });

/** The active controller asks Pi for its validated current model and thinking mode. */
export type SharedPaneSelection = SharedPaneFence & ({ type: "pane-selection"; requestId: string } |
  { type: "pane-selection-result"; requestId: string; outcome: "ok"; model: string; thinking: string } |
  { type: "pane-selection-result"; requestId: string; outcome: "error" });

export type SharedPaneStubMessage = SharedPaneRegister | SharedPaneRecord | SharedPaneHistoryHead | SharedPaneGap | SharedPanePendingUi | SharedPaneMutationResult | SharedPaneClose | SharedPaneStubToController | Extract<SharedPaneRetirement, { type: "pane-retire" }> | Extract<SharedPaneSelection, { type: "pane-selection" }>;
export type SharedPaneBrokerMessage = SharedPaneRegistration | SharedPaneAck | SharedPaneReplay | SharedPaneRecovery | SharedPaneMutation | SharedPaneUiResponse | SharedPaneControllerToStub | Extract<SharedPaneRetirement, { type: "pane-retired" }> | Extract<SharedPaneSelection, { type: "pane-selection-result" }>;
