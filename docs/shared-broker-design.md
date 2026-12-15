# GUI v2 shared broker design (LPT-2818)

Status: design accepted with changes on 2026-12-14. Phase 2 began after LPT-2817's App, Pi Agent IDE and Stereo changes merged; the controller seam is the first implementation step.

## Teleport shared-pane marker

The shared pane launcher sets `PI_STEREO_SHARED_PANE=1` in its Pi child environment. This is an internal contract with Pi Agent Teleport: while the marker is present, Teleport refuses remote `jump` and remote `back` before staging, because the remote bridge does not participate in shared-pane writer retirement. Local moves use the shared Teleport protocol. Ordinary TUI Pi processes are not marked.

## Summary

- Each pane has a small stub that owns Pi, its pipes and the recovery path.
- Panes sharing a Core, Unix user and Pi runtime share one broker and one watchdog.
- The watchdog restarts a crashed broker; a missed heartbeat leads to SIGKILL and restart.
- Deployment is a plain broker restart, without hot swap or waiting for idle.
- The picture may be blank for a few seconds while stubs reconnect.
- Stubs keep pending dialogs and ask requests; the new broker shows them again and rebuilds streaming state.
- After 60 seconds by default without recovery, a visible pane automatically falls back to TUI; headless panes wait.
- Fallback aborts the current turn, reopens the same session in TUI and automatically sends a new continue prompt.
- Unrecoverable visible state or an incompatible protocol triggers immediate fallback; old protocol versions are not supported.
- An incompatible headless helper is aborted and restarted headless on a new stub with the same session and a continue prompt.
- Direct GUI v2 helpers have no manual view switch; automatic fallback still applies to visible panes.
- Implement the controller seam, then the stub and broker in parallel, then integrate and measure.
- Show the before/after measurements to the user; enable shared mode by default for new panes only after approval.
- Remove the old per-pane path only when no live panes use it.

## Objective and current behavior

Replace the per-pane Node broker Worker and history index Worker with a shared service per Core, Unix user and Pi runtime. Each Pi remains a child of its pane stub, not of the broker. Ordinary broker restart must not restart Pi or silently repeat a user action. A shared broker is a larger failure domain, so recovery and isolation are prerequisites.

Today `src/rpc-pane-supervisor.mjs` is the Core-visible pane root and owns the Pi child, its pipes, the private escape listener and lifecycle. It creates a broker Worker; `serveRpcPane` creates Pi through a worker transport, creates GUI and extension hubs, indexes history and publishes readiness. Loss of the Worker currently drains and discards Pi output, leaving an already-ready GUI pane for manual TUI recovery. The broker startup path assumes a new child and can kill it during cleanup. Neither behavior is an attach protocol.

## Topology and ownership

```text
Core (pane identity and recovery)                 per Core / user / runtime
  └─ pane root: thin stub ── owns child ── Pi       watchdog / flock holder
       ├─ existing private /e escape                 └─ shared broker
       ├─ existing private /s GUI proxy ──────────────┤
       ├─ stable extension listeners ─────────────────┤ per-pane controllers
       └─ Pi stdio, disk spool and control ───────────┤
                                                       └─ shared history worker
```

The stub remains the root PID reported to Core; Pi remains its child. It owns the pane directory, `s` and `e` endpoints, stable extension bridge endpoint names and tokens, Pi stdin/stdout, pending extension UI requests, and a private control connection to the service. It does not import large broker or Pi UI modules. `s` proxies GUI connections to the pane's broker controller; `e` is independent of the broker. Extension endpoints are stable proxies, including terminal, ask and headless process bridges. Preserve Teleport's separately owned channel and inventory other environment-provided sockets. Verify each bridge's reconnect behavior rather than assuming it.

The broker hosts isolated per-pane controllers and a shared history worker or bounded pool, with fair scheduling and cancellation. Slow clients and malformed streams cannot block other panes. The broker never owns or kills Pi. Initial launch and reattachment are separate paths: reattachment must not spawn Pi, validate against a stale initial history boundary, or run startup cleanup that kills Pi. Retain the existing session, position, fence and model checks for initial starts and view transitions.

Scope the service by canonical Core endpoint and generation, Unix user and Pi runtime installation path or version. Different runtimes get separate brokers, avoiding the current process-global Node module-resolution hook mixing installations. One runtime normally means one broker per Core. A private user-owned runtime directory and short Unix socket names protect endpoints. Pass pane settings explicitly and avoid process-global `process.env` or `cwd` mutations.

**Decided, user, 2026-12-14, LPT-2817 option C:** helpers started directly in GUI v2 have no manual TUI/GUI v1 view switch. Visible panes, including such helpers, still use automatic TUI fallback on failure; headless helpers follow the headless recovery rules below.

## Security boundary

The broker and its stubs trust processes running under the same Unix uid. The service directory is owner-only (0700), but no mutual authentication between same-uid processes is provided. Herdr Core already allows same-uid clients to read pane output, send input and close panes, and session files are writable by that uid. An authenticated handshake would need a new Core feature to bootstrap a secret. Registration checks the Pi's parent and process start times against the stub and the Core labels to catch identity mismatches, not to defend against a malicious process of the same uid. Registration capabilities provide continuity across broker restarts, not initial peer authentication.

## Watchdog and election

Runtime directories and deployment restarts are scoped by a hash of the stable Core endpoint and Unix uid; restarting a development Core never retires a different Core's watchdogs.

Use `flock`, as in the existing writer lock, to elect one tiny watchdog per Core/user/runtime. Its OS-held lock lasts for the service lifetime and releases when it dies. A candidate obtains the lock before binding or unlinking the service socket, publishes a fresh generation after listening, and releases it after shutdown. Losers connect to the winner with bounded retry/backoff. Never break a lock merely because a PID file is old, a timeout fired or a process is stopped. Verify socket ownership, directory ownership/mode and Core identity; only the lock holder cleans a stale socket.

The broker exits when the watchdog dies, for example via a watchdog-owned child/control connection; stubs fence the old generation and elect a replacement. Make exit and fencing effective even if the broker is unresponsive, so a replacement cannot coexist as a writer with its predecessor. The watchdog monitors heartbeats; after a configured heartbeat timeout it sends SIGKILL, waits for broker exit, then restarts it. It also restarts a crashed broker with bounded backoff. It must not be parented to a pane or exit when the first pane closes. An idle grace period after the last pane unregisters is cancellable by a serialized registration. Count the watchdog in memory comparisons.

A watchdog that itself hangs while holding `flock` must not be bypassed: doing so risks two brokers. Keep the watchdog tiny. This exceptional case may remain visibly degraded if it cannot be avoided; retain the independent escape path. Test lock release, process death, hangs and fencing; no separate lock-selection research spike is required.

## Attachment, streams and recovery

1. The stub creates the private pane directory, stable token material, escape and proxy listeners before spawning Pi with their fixed paths/tokens. It records Core root PID, child PID, session ID/file, runtime and an unguessable registration capability. Capability material never enters Core labels, logs, child output or shell environments; extension-specific tokens follow their existing private environment contracts.
2. The stub registers over the private local service socket. The broker checks the Core generation, Pi parent and process start times, and Core labels, then receives per-pane launch metadata; the stub checks broker generation and protocol version. The broker checks registration capability continuity on reattachment. Retain Core/Pi identity and session checks and the existing authentication of extension bridge connections.
3. On initial attachment, initialize session/history and wait for Core readiness before enabling writes. On reattachment, use stream epochs and sequence numbers, a replay window and explicit gap detection. Obtain Pi state and history head, rebuild streaming state and queues, restore bridge state, and publish a coherent fresh GUI snapshot before accepting writes. The stub remembers pending extension UI requests, including dialogs and asks; the new broker shows them again. Clients reconnect through `s`, and old-generation incremental messages cannot follow the new snapshot. Never treat a reattachment as a new session.
4. **Design choice:** keep complete, ordered Pi RPC records in a disk-backed stub spool with a large measured margin, so a headless Pi practically never pauses during a broker outage. Select its quota and retention from workload measurements; protect spool files as private session data and remove them on confirmed cleanup. Acknowledge records only after controller processing and detect duplicates. Storage is finite: disk-full, quota, malformed data or a replay gap must not silently discard output or claim recovery. An unrecoverable visible pane takes the automatic fallback below; headless panes wait for recovery and can experience backpressure if storage fills. Record and surface headless storage failures without pretending uninterrupted execution is guaranteed.
5. Every mutation has a request ID and a clear point of ownership. If the broker dies after forwarding a command but before its reply, report **outcome unknown**. Never automatically resend the cut-off prompt, tool action, ask submission, handoff or attachment cleanup. Reconcile from authoritative Pi/bridge state where possible. Preserve the accepted-attachment cleanup fence and renderer composer data. The new continue prompt in fallback is a distinct instruction, not a replay of the uncertain command.

When a broker or GUI v2 cannot recover within the configurable recovery wait (default **60 seconds**), a visible pane automatically falls back to TUI. Unrecoverable transient state, including a dialog, ask or stream that cannot be rebuilt, causes immediate automatic fallback instead. Abort the current turn as Esc does, stop the RPC Pi and reopen the same session in TUI through the existing GUI-to-TUI path, then automatically send a new continue prompt. The agent sees the interrupted call in session history and decides how to proceed. Preserve the transition fence: do not open a second writer while the old Pi can still write. If abort, session reopening or delivery of continue fails, report the failure explicitly and do not claim recovery or resend an uncertain action.

A headless pane has no TUI and waits during ordinary broker outages. Inventory pending UI, streaming, terminal/background work, queued send, compaction, Teleport and headless messages; prove replay and reconstruction rather than assuming saved history contains every transient state. A controller failure is scoped to its pane. Headless protocol incompatibility follows the separate restart rule below.

## Routing, protocol, deployment and rollout

The rollout scopes one broker and watchdog to each Herdr Core, Unix uid and canonical Pi runtime. The broker loads Pi code, so panes using different Pi installations must not share it. Normally all panes use the same runtime and share one broker; after a Pi upgrade, existing panes may keep the old broker until they exit while new panes use a broker for the new runtime.

Keep the current version-1 Core route and pane-private `s` path initially. App `agents::rpc_pane` checks that route owner is the actual pane root and `pi.rpcOwner`, and that Pi PID and session agree. It derives emergency `e` from `s`. Pointing that route straight at a shared socket would violate these checks and sever the independent escape path. A stub-owned proxy preserves them and parked recovery's separate v1 validation and command restrictions. Test live and parked records and stale PID/session rejection. This Core route version is separate from the stub-to-broker protocol; no relaxation of identity checks is permitted.

Deploy by restarting the broker: stop the old process and start the new one without hot swap or waiting for idle. The picture may go blank for a few seconds while stubs reattach; Pi remains owned by the stub. Keep the stub-to-broker protocol small and versioned, but do **not** support previous incompatible protocol versions. Fence the old generation, replay records and reopen writes only after reattachment checks. An incompatible visible stub immediately performs the abort, TUI reopen and continue fallback above. An incompatible headless helper aborts its turn and is restarted headless on a new compatible stub with the same session, then receives a new continue prompt automatically. Fence the old Pi before starting its replacement, retain headless identity and parent delivery, and report a failed transition without silently duplicating the helper or prompt. Never use today's per-pane `idleForUpdate` restart for broker deployment.

Keep shared mode behind the explicit `PI_STEREO_SHARED_BROKER=1` opt-in initially; all other values retain the old path. The default spool quota is 256 MiB per pane, optionally overridden by `PI_STEREO_SHARED_SPOOL_BYTES`. Spool files live under `<agentDir>/herdr-orchestration/pane-recovery/live-<pid>-<starttime>-*/spool-*`, not the socket directory; a tmpfs or RAMFS state directory uses the old backend. A new stub sweeps storage owned by dead stub incarnations. Visible recovery defaults to 60 seconds and can be overridden by `PI_STEREO_SHARED_RECOVERY_MS`; headless recovery has no deadline. Part 4 will replace the opt-in environment variable with a setting. Existing panes stay on their original path; do not mass-restart them. Show the user the controlled before/after measurements. Only after the user's OK enable shared mode by default for new panes. Retire the old per-pane path once no live panes use it. If shared startup fails before Pi launches, the old path can be used; after launch, never start a second writer for that session as a fallback.

## Phase 2 plan

**Start gate:** wait until all LPT-2817 changes merge: alexshpunt/herdr-app#339, alexshpunt/pi-agent-ide#1226 and its Stereo part. Rebase the plan and inspect those merged entry points before assigning changes. Proposed new file names are boundaries, not claims that files already exist. Keep the old backend as the default until the rollout gate is met.

### 1. Controller seam

- **Delivers:** an attachable per-pane controller separate from fresh-child creation and cleanup, with unchanged existing behavior and a versioned stub/broker contract for parts 2 and 3.
- **Files:** `scripts/serve-herdr-rpc-preview.ts`, `src/rpc-pane-process.ts`, `src/rpc-pane-runtime.ts` and relevant bridge modules. Reconcile the merged LPT-2817 direct/headless entry before touching `src/rpc-headless-launch.ts`.
- **Tests:** extend `test/rpc-pane-child-transport.test.ts`, existing startup/pipe and bridge tests; add contract coverage that attach never spawns or kills an existing Pi.
- **Private instance proof:** old per-pane GUI and headless startup, streaming, transitions and cleanup behave as before with real isolated Pi processes.
- **Parallel:** App contract review and measurement preparation can run alongside this part. Parts 2 and 3 start once the seam and protocol contract are published.

### 2. Stub, spool and fallback

- **Delivers:** stable listeners, registration identity checks, ordered disk spool, pending UI storage, generation fencing and the 60-second default. Implement immediate visible fallback, abort/reopen/continue and incompatible headless restart, including exactly one active session writer and no replay of uncertain commands.
- **Files:** `src/rpc-pane-supervisor.mjs`, `src/rpc-pane-startup.ts`, new `src/rpc-pane-spool.*`, `src/rpc-headless-launch.ts` and any merged LPT-2817 direct-entry integration needed for restart and parent notification.
- **Tests:** add spool ordering/ack, quota/disk failure and pending-dialog replay tests; extend `test/rpc-pane-supervisor-restart.integration.test.ts`, `test/rpc-pane-switch.integration.test.ts` and `test/rpc-pane-headless.integration.test.ts` for timeout, immediate failure, interrupted turn, continue and single-writer fencing. Test delivery failures and no manual helper view switch.
- **Private instance proof:** kill a test broker mid-stream and mid-dialog; verify restored state, then exercise timed and immediate fallback. Verify incompatible headless restart preserves session and parent delivery. Check the original Pi is stopped before its replacement starts.
- **Parallel:** part 3 after part 1's shared contract, with separate files and contract fixtures. Coordinate any common interface edits with its owner.

### 3. Shared broker, index and watchdog

- **Delivers:** runtime-keyed broker service, `flock` election, heartbeat/SIGKILL, broker exit with watchdog, fencing, isolated controllers and shared history scheduling.
- **Files:** new `src/shared-broker-*` and `src/shared-broker-watchdog.*`, `src/rpc-history-index.ts`, `src/rpc-history-index-worker.ts`, and controller wiring from part 1.
- **Tests:** add watchdog and service tests for concurrent election, heartbeat hang, watchdog death, stale generations, last-close/register races, runtime separation and per-pane failure isolation. Extend `test/rpc-history-index.test.ts` for fair shared scheduling.
- **Private instance proof:** multiple isolated panes attach to one broker; kill and hang it, confirm watchdog restart and reattachment, and verify unaffected Pi PIDs and session identities. Kill the watchdog and demonstrate old-broker fencing and safe election.
- **Parallel:** part 2 after part 1; App contract review can proceed separately. End-to-end tests require both parts 2 and 3.

### 4. App integration, measurement and rollout

- **Delivers:** integrated reconnect and automatic fallback, headless replacement and parent delivery, preserved Core route and parked recovery checks, and a measured rollout recommendation. No automatic default change before the user's approval.
- **Files:** Stereo integration tests and, as needed, the herdr-app `agents::rpc_pane` and `parked.rs` route/recovery owners and App orchestration touched by LPT-2817, plus their tests. Inspect the merged App and IDE paths before editing; preserve their ownership and contracts.
- **Tests:** add end-to-end coverage for plain deploy, incompatible versions for visible and headless panes, transient UI reconstruction, 60-second fallback, private endpoint authorization, stale identities, and old/new backend coexistence while old panes drain.
- **Private instance proof:** run the complete workflow with isolated real Pi sessions, including interrupted mid-turn fallback and automatic continue, headless replacement, App reconnect and parked recovery. Gather the controlled measurements below and show them to the user before enabling the default.
- **Parallel:** App contract review and test design can run with parts 2 and 3; final integration and measurement require both. Old-path removal is a later step after approval and after the last old pane exits.

## Verification and measurement

Use deterministic unit and integration tests plus isolated real-process fixtures, not a live user pane. Cover concurrent starts, watchdog death/hang, PID reuse, broker crash and restart during idle, streaming, compaction, dialog/ask, terminal/background work, headless messages and Teleport. Cover replay gaps, quota and disk errors, unknown command outcomes, duplicate records, stale generation, cross-pane isolation, identity/session mismatch, fallback, headless restart, protocol incompatibility, permissions and cleanup. Verify all extension reconnection and snapshots before enabling recovery. Existing `rpc-pane-*`, bridge, history, headless and deploy suites are regression baselines; add App tests for both route validators.

Measure before and after on the user's laptop with the user's real Pi setup: latest Pi, the user's extensions and settings, at 1, 4 and 8 panes, both idle and after the same fixed workload. Define and record the workload before running it, keep history and cache conditions comparable, and repeat samples. The controlled **before** runs use the same private instance in old per-pane mode; controlled **after** runs use shared mode on that instance with the same workload. Include a no-pane baseline, watchdog, shared broker, history worker, stubs and Pi processes. Capture RSS and PSS/private memory using `/proc/<pid>/smaps_rollup` where available; do not sum RSS as though shared pages were private. Report total incremental memory, per-pane slope, shared intercept, process/thread counts, startup and reattach time, variance, plus spool/disk and CPU overhead. If low pane counts use more memory, report the crossover.

Read-only samples of existing live process `smaps_rollup` are context only, not the controlled before-side comparison. Identify process roles without exposing session contents or secrets. Run all controlled workloads in a private Core instance or throwaway profile on the user's laptop, with copies of the user's extensions and settings and the same latest Pi. Use disposable synthetic sessions, distinct endpoints and paths, and no existing pane IDs or session files. Do not send commands to, signal, restart, force GC or take heap snapshots of the user's live panes. Keep the fixture process tree separate and clean up only that tree and its files. Record commands, runtime versions, process tree and aggregate results without credentials or private session content.
