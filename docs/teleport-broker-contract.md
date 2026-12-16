# Managed RPC local Teleport contract (proposal)

Version 1 covers local `jump`, `back`, and `create` followed by a local jump. Remote moves keep their existing bridge. A managed RPC Pi may use this protocol only when the broker supplies `PI_HERDR_TELEPORT_SOCKET` and `PI_HERDR_TELEPORT_TOKEN` and `PI_HERDR_RPC_OWNER` equals its parent PID. Otherwise Teleport retains its existing refusal. The socket is a private Unix stream socket; requests and replies are one UTF-8 JSON object per line. Each request includes `version: 1` and `token`. The broker allows one operation at a time and uses a fresh token for each Pi launch, rejecting requests from earlier launches. Environment variables are inherited, so the owner check is also required in Teleport; the token is not a security boundary against a descendant deliberately impersonating its parent.

## Start a move

After preflight and copying the persisted session, Teleport creates a private operation record and sends:

```json
{"version":1,"token":"…","op":"restart","record":"/absolute/path/to/operation.json"}
```

The record is a mode-0600 JSON file in a mode-0700 directory, created exclusively and durably before the request. Its immutable fields are:

```json
{"version":1,"id":"UUID","source":{"cwd":"/absolute/source","session":"/absolute/source.jsonl"},"target":{"cwd":"/absolute/target","session":"/absolute/target.jsonl"},"state":"prepared"}
```

`target.cwd` may equal `source.cwd`, but `target.session` must differ from `source.session`. The broker supports managed Linux and WSL panes, not native Windows.

For the target restart, the broker resolves the installed `pi` entry and `node` executable again from its PATH. It saves both resolved paths in the target pane plan and Core recovery record before starting Pi, so recovery uses the same launch. If resolution or target startup fails, the broker follows the failure and source fallback procedure below: it restores the source plan and Core record, including the original Pi entry and Node executable.

The broker validates the record, current source identity and target, then replies `{"accepted":true}` before stopping Pi. A rejection is `{"accepted":false,"error":"…"}` and means the broker did not start the move. A disconnected request without a reply has unknown outcome: inspect the record; do not retry or delete either session. Once accepted, Teleport waits for the old Pi to stop.
The broker changes `state` to `committed` on success or to `failed` with an `error` string on failure. All other fields, including immutable identity and Teleport's own fields, are retained.

Teleport sends the request only after the source turn has ended and makes no further session writes after sending it. The broker stops the source promptly after accepting, updates the pane plan and Core recovery record, then starts the target Pi with `PI_HERDR_TELEPORT_RECORD` set to the absolute record path and a fresh token. Both processes must never write the same session concurrently. The operation record is authoritative; Teleport's own transition state follows it.

## Arrival and failure

During `session_start`, the new Pi's Teleport extension verifies its session, cwd, model, thinking level and authentication, then sends:

```json
{"version":1,"token":"…","op":"arrived","record":"/absolute/path/to/operation.json","id":"UUID"}
```

If verification fails, the target instead sends `{"version":1,"token":"…","op":"abort","record":"/absolute/path/to/operation.json","id":"UUID","error":"…"}`. The broker records failure and restores the source as below. The target must send `arrived` or `abort` during `session_start` without waiting for a reply in that hook: the broker replies only after RPC readiness, which depends on the hook returning. Failure is driven by process exit, abort, or the uniform 60-second sanity limit from acceptance of `restart`. RPC readiness may precede the arrival request on a different socket, so readiness alone does not fail the move. If no outcome arrives by the deadline, the broker fails the move with a clear error and keeps or returns the agent to the source. If Teleport receives no committed reply within 60 seconds of `arrived`, it reports an error and neither deletes the source nor injects a continuation.

After `arrived` and RPC readiness, the broker confirms the live target, durably marks the record `committed`, and replies `{"committed":true}`. Only then may Teleport delete the source session and inject the continuation. If the target cannot start or aborts, the broker records the failure reason, restores the source plan and Core record, and restarts the source Pi with the same record. On source arrival, the broker replies `{"committed":false,"error":"…"}`; Teleport continues the original task there with the failure reason. It must not delete the source.

A continuation identifies the operation by UUID in its persisted session entry. On startup, Teleport checks the active branch for that UUID before injecting: the persisted entry itself, not a separate flag written before or after injection, is the idempotency marker. This avoids the crash window between two independent writes. The target continuation says that the move completed and to continue the task; the source continuation says it failed and why. It is independent of `--herdr-workflow-recovery`.

After a crash, the broker uses the durable operation record: `committed` selects the target; any earlier state selects the source. It reconciles the plan and Core record before starting either writer. The operation record and both sessions remain available until the outcome and continuation are durable. Broker and Teleport must treat missing, malformed, unsafe or inconsistent records as requiring inspection, not guess success.
