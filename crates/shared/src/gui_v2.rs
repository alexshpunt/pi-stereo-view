//! Adapter from the shared saved-session replay to the real Stereo View GUI v2
//! wire protocol (`rows` + `ready` JSON-lines packets) and a canonical adapter
//! event ledger used to compare the three variants.
//!
//! The model is read-only and synthetic: timestamps are deterministic and no
//! host, Pi process or session file is queried or modified.

use crate::model::{Block, Message, Role, Session};
use crate::playback::Scenario;
use crate::replay::{build_events, ReplayController, ReplayEventKind};
use serde_json::{json, Value};

pub const ADAPTER: &str = "lpt-3061-gui-v2-v1";
const BASE_TIMESTAMP_MS: i64 = 1_767_261_600_000;

pub fn fnv1a(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf29ce484222325u64;
    for byte in bytes {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn fnv_hex(bytes: &[u8]) -> String {
    format!("{:016x}", fnv1a(bytes))
}

fn block_row_id(message: &Message, index: usize) -> String {
    format!("e:{}:b{}", message.id, index)
}

fn user_text(message: &Message) -> String {
    let mut parts = Vec::new();
    for block in &message.blocks {
        match block {
            Block::Markdown(text) => parts.push(text.clone()),
            Block::Image { mime } => parts.push(format!("[image: {mime}]")),
            Block::Reasoning(text) => parts.push(text.clone()),
            Block::Diff(text) => parts.push(format!("```diff\n{text}\n```")),
            Block::ToolCall { name, arguments } => {
                parts.push(format!("`{name}` {arguments}"));
            }
            Block::ToolOutput { name, text, .. } => parts.push(format!("`{name}`\n{text}")),
        }
    }
    parts.join("\n\n")
}

fn assistant_text(message: &Message) -> String {
    user_text(message)
}

fn tool_args(arguments: &str) -> Value {
    serde_json::from_str::<Value>(arguments).unwrap_or_else(|_| json!(arguments))
}

fn row_text(kind: &str, id: String, text: String, turn: u32, revision: u64, ts: i64, streaming: bool) -> Value {
    json!({
        "id": id,
        "kind": kind,
        "text": text,
        "turn": turn,
        "timestamp": ts,
        "entryTimestamp": ts,
        "truncated": false,
        "textVersion": revision,
        "saved": true,
        "streaming": streaming
    })
}

/// Build GUI v2 `HistoryRow` wire objects from the controller's current visible
/// messages. The same function serves all scenarios and seeks; streaming flags
/// only describe whether the final message is still being replayed.
pub fn build_rows(
    _session: &Session,
    controller: &ReplayController,
    revision: u64,
    streaming_active: bool,
) -> Vec<Value> {
    let visible = controller.visible_messages();
    let last_visible_index = visible.len().saturating_sub(1);
    let mut rows: Vec<Value> = Vec::new();
    let mut turn = 0u32;
    let mut seq = 0i64;
    let mut tool_rows: Vec<(String, usize)> = Vec::new();

    for (message_index, message) in visible.iter().enumerate() {
        let ts = BASE_TIMESTAMP_MS + seq * 1000;
        seq += 1;
        let is_last = message_index == last_visible_index;
        match message.role {
            Role::User => {
                turn = turn.saturating_add(1).max(1);
                let text = user_text(message);
                if !text.is_empty() || message.blocks.is_empty() {
                    rows.push(row_text(
                        "user",
                        format!("e:{}:user", message.id),
                        text,
                        turn,
                        revision,
                        ts,
                        false,
                    ));
                }
            }
            Role::Assistant | Role::Custom => {
                let message_turn = turn.max(1);
                let mut message_row_inserted = false;
                for (block_index, block) in message.blocks.iter().enumerate() {
                    let id = block_row_id(message, block_index);
                    let streaming = streaming_active && is_last && block_index + 1 == message.blocks.len();
                    match block {
                        Block::Markdown(text) => {
                            message_row_inserted = true;
                            rows.push(row_text(
                                "assistant",
                                format!("{id}:markdown"),
                                text.clone(),
                                message_turn,
                                revision,
                                ts + block_index as i64 * 10,
                                streaming,
                            ));
                        }
                        Block::Diff(text) => {
                            message_row_inserted = true;
                            rows.push(row_text(
                                "assistant",
                                format!("{id}:diff"),
                                format!("```diff\n{text}\n```"),
                                message_turn,
                                revision,
                                ts + block_index as i64 * 10,
                                streaming,
                            ));
                        }
                        Block::Image { mime } => {
                            message_row_inserted = true;
                            rows.push(row_text(
                                "assistant",
                                format!("{id}:image"),
                                format!("*[image: {mime}]*"),
                                message_turn,
                                revision,
                                ts + block_index as i64 * 10,
                                streaming,
                            ));
                        }
                        Block::Reasoning(text) => {
                            message_row_inserted = true;
                            rows.push(json!({
                                "id": format!("{id}:reasoning"),
                                "kind": "reasoning",
                                "text": text,
                                "turn": message_turn,
                                "timestamp": ts + block_index as i64 * 10,
                                "entryTimestamp": ts,
                                "truncated": false,
                                "textVersion": revision,
                                "saved": true,
                                "streaming": streaming
                            }));
                        }
                        Block::ToolCall { name, arguments } => {
                            message_row_inserted = true;
                            let row = json!({
                                "id": format!("{id}:tool"),
                                "kind": "tool",
                                "name": name,
                                "status": "completed",
                                "args": tool_args(arguments),
                                "callId": format!("synthetic-{}-{}", message.id, block_index),
                                "turn": message_turn,
                                "startedAt": ts + block_index as i64 * 10,
                                "startSource": "recorded",
                                "durationMs": 0,
                                "version": revision
                            });
                            rows.push(row);
                            tool_rows.push((name.clone(), rows.len() - 1));
                        }
                        Block::ToolOutput { .. } => {}
                    }
                }
                if !message_row_inserted {
                    let text = assistant_text(message);
                    rows.push(row_text(
                        "assistant",
                        format!("e:{}:text", message.id),
                        text,
                        message_turn,
                        revision,
                        ts,
                        streaming_active && is_last,
                    ));
                }
            }
            Role::ToolResult => {
                let message_turn = turn.max(1);
                for (block_index, block) in message.blocks.iter().enumerate() {
                    if let Block::ToolOutput { name, text, is_error } = block {
                        // Pair a tool output with the most recent call of the same
                        // name so the GUI v2 Activity card shows one call + result.
                        if let Some((_, row_index)) = tool_rows
                            .iter()
                            .rev()
                            .find(|(tool_name, _)| tool_name == name)
                        {
                            if let Some(row) = rows.get_mut(*row_index) {
                                row["status"] = json!(if *is_error { "failed" } else { "completed" });
                                row["result"] = json!({
                                    "content": [{ "type": "text", "text": text }],
                                    "details": { "text": text }
                                });
                                row["responseUsage"] = Value::Null;
                            }
                        } else {
                            rows.push(json!({
                                "id": format!("{}:output", block_row_id(message, block_index)),
                                "kind": "tool",
                                "name": name,
                                "status": if *is_error { "failed" } else { "completed" },
                                "args": { "output": text },
                                "turn": message_turn,
                                "startedAt": ts + block_index as i64 * 10,
                                "startSource": "recorded",
                                "durationMs": 0,
                                "version": revision
                            }));
                        }
                    } else if let Block::Diff(text) = block {
                        rows.push(row_text(
                            "assistant",
                            format!("{}:diff", block_row_id(message, block_index)),
                            format!("```diff\n{text}\n```"),
                            message_turn,
                            revision,
                            ts + block_index as i64 * 10,
                            false,
                        ));
                    }
                }
            }
        }
    }

    // The real saved session must remain complete: return every visible row.
    rows
}

/// Concatenate the fixture title and every visible message/block text to keep
/// the session identity in hashes without reading any other file.
pub fn session_fingerprint(session: &Session) -> String {
    let fingerprint = format!("{}\n{}\n", session.title, session.bytes);
    fnv_hex(fingerprint.as_bytes())
}

/// Canonical adapter-boundary event ledger: one line per shared replay event,
/// annotated with the GUI v2 row identity it updates.
pub fn adapter_events(session: &Session) -> Vec<Value> {
    let events = build_events(session);
    let mut out = Vec::with_capacity(events.len());
    for event in &events {
        let message = &session.messages[event.message_index];
        let block = event
            .block_index
            .and_then(|index| message.blocks.get(index));
        let (row_kind, row_id) = match &event.kind {
            ReplayEventKind::MessageStart { role } => (
                if role == "user" { "user" } else { "assistant" },
                format!("e:{}:message", message.id),
            ),
            _ => {
                let (kind, suffix) = match block {
                    Some(Block::Markdown(_)) => ("assistant", "markdown"),
                    Some(Block::Reasoning(_)) => ("reasoning", "reasoning"),
                    Some(Block::ToolCall { .. }) => ("tool", "tool"),
                    Some(Block::ToolOutput { .. }) => ("tool", "output"),
                    Some(Block::Diff(_)) => ("assistant", "diff"),
                    Some(Block::Image { .. }) => ("assistant", "image"),
                    None => ("assistant", "unknown"),
                };
                let id = event
                    .block_index
                    .map(|index| block_row_id(message, index))
                    .unwrap_or_else(|| format!("e:{}:block", message.id));
                (kind, format!("{id}:{suffix}"))
            }
        };
        let mut value = json!({
            "index": event.index,
            "message": event.message_index,
            "message_id": event.message_id,
            "block": event.block_index,
            "boundary": event.boundary,
            "row_id": row_id,
            "row_kind": row_kind
        });
        let object = value.as_object_mut().expect("json object");
        match &event.kind {
            ReplayEventKind::MessageStart { role } => {
                object.insert("event".into(), json!("row_message_start"));
                object.insert("role".into(), json!(role));
            }
            ReplayEventKind::BlockStart { block_kind, label } => {
                object.insert("event".into(), json!("row_block_start"));
                object.insert("block_kind".into(), json!(block_kind));
                object.insert("label".into(), json!(label));
            }
            ReplayEventKind::Token { text } => {
                object.insert("event".into(), json!("row_token"));
                object.insert("text".into(), json!(text));
                object.insert("token_ordinal".into(), json!(event.token_ordinal));
            }
            ReplayEventKind::BlockEnd => {
                object.insert("event".into(), json!("row_block_end"));
            }
            ReplayEventKind::MessageEnd => {
                object.insert("event".into(), json!("row_message_end"));
            }
        }
        out.push(value);
    }
    out
}

pub fn dump_adapter_events_jsonl(session: &Session) -> String {
    let mut out = String::new();
    for event in adapter_events(session) {
        out.push_str(&serde_json::to_string(&event).expect("serialize adapter event"));
        out.push('\n');
    }
    out
}

pub fn adapter_events_hash(session: &Session) -> String {
    fnv_hex(dump_adapter_events_jsonl(session).as_bytes())
}

/// Canonical full-history GUI v2 rows at revision 1, used as the parity target
/// for the broker and actual renderer harness.
pub fn canonical_rows(session: &Session) -> Vec<Value> {
    let controller = ReplayController::new(session.clone(), Scenario::History);
    build_rows(session, &controller, 1, false)
}

pub fn canonical_rows_json(session: &Session) -> String {
    serde_json::to_string(&canonical_rows(session)).expect("serialize rows")
}

pub fn rows_hash(rows: &[Value]) -> String {
    let text = serde_json::to_string(rows).expect("serialize rows");
    fnv_hex(text.as_bytes())
}

pub fn canonical_rows_hash(session: &Session) -> String {
    fnv_hex(canonical_rows_json(session).as_bytes())
}

pub fn history_meta(rows: &[Value], revision: u64) -> Value {
    let first = rows.first().and_then(|r| r.get("id")).cloned().unwrap_or(Value::Null);
    let last = rows.last().and_then(|r| r.get("id")).cloned().unwrap_or(Value::Null);
    json!({
        "generation": revision,
        "branch": 0,
        "sessionId": "saved-session-replay",
        "before": 1,
        "start": 0,
        "total": rows.len(),
        "first": first,
        "last": last,
        "complete": true,
        "sourceCount": rows.len()
    })
}

pub fn display_meta() -> Value {
    json!({
        "showTimestamps": false,
        "showModelUsage": false,
        "showCopyButtons": true,
        "showToolDurations": true,
        "turns": false,
        "turnHover": false,
        "goTo": "off",
        "openedWorkView": "window"
    })
}

pub fn ready_packet(rows: &[Value], revision: u64, busy: bool) -> Value {
    json!({
        "type": "ready",
        "count": rows.len(),
        "omitted": 0,
        "busy": busy,
        "failure": null,
        "refreshFailure": null,
        "display": display_meta(),
        "history": history_meta(rows, revision),
        "composer": {
            "writable": false,
            "busy": busy,
            "sessionId": "saved-session-replay",
            "model": "saved-session-replay",
            "thinking": "off",
            "models": [],
            "footer": [
                {
                    "id": "lpt3061-source",
                    "text": "Saved-session replay · read only"
                }
            ]
        }
    })
}

pub fn rows_packet(rows: &[Value]) -> Value {
    json!({ "type": "rows", "at": 0, "rows": rows })
}
