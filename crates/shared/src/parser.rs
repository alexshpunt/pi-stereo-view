//! Read-only Pi session JSONL parser.
//!
//! Supported input is a Pi session file with a `session` header and `message` entries on the
//! active leaf path (`id` / `parentId` tree, or file order for v1 files without parent links).
//! Visible custom messages and summaries are projected from their session entries. Files are
//! opened read-only with `File::open`.

use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::Path;

use serde_json::Value;

use crate::model::{Block, Message, Role, Session};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParseError {
    pub line: Option<usize>,
    pub message: String,
}

impl std::fmt::Display for ParseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self.line {
            Some(line) => write!(f, "line {line}: {}", self.message),
            None => write!(f, "{}", self.message),
        }
    }
}

impl std::error::Error for ParseError {}

fn err(line: Option<usize>, message: impl Into<String>) -> ParseError {
    ParseError {
        line,
        message: message.into(),
    }
}

pub fn parse_session_file(path: &Path) -> Result<Session, ParseError> {
    let file = File::open(path).map_err(|e| err(None, format!("cannot open file: {e}")))?;
    let bytes = file
        .metadata()
        .map_err(|e| err(None, format!("cannot read file metadata: {e}")))?
        .len();
    let reader = BufReader::new(file);
    let mut lines = Vec::new();
    for (ix, line) in reader.lines().enumerate() {
        let line = line.map_err(|e| err(Some(ix + 1), format!("cannot read line: {e}")))?;
        lines.push(line);
    }
    let title = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("session")
        .to_string();
    let mut session = parse_session_lines(&lines, Some(path.display().to_string()), bytes, title)?;
    if let Some(name) = &session.title_override {
        session.title = name.clone();
    }
    Ok(Session {
        path: session.path,
        bytes: session.bytes,
        title: session.title,
        messages: session.messages,
    })
}

pub fn parse_session_str(
    text: &str,
    path: Option<String>,
    title: impl Into<String>,
) -> Result<Session, ParseError> {
    let lines: Vec<String> = text.lines().map(ToString::to_string).collect();
    let bytes = text.len() as u64;
    let parsed = parse_session_lines(&lines, path, bytes, title.into())?;
    Ok(Session {
        path: parsed.path,
        bytes: parsed.bytes,
        title: parsed.title_override.unwrap_or(parsed.title),
        messages: parsed.messages,
    })
}

struct ParsedSession {
    path: Option<String>,
    bytes: u64,
    title: String,
    title_override: Option<String>,
    messages: Vec<Message>,
}

fn parse_session_lines(
    lines: &[String],
    path: Option<String>,
    bytes: u64,
    title: String,
) -> Result<ParsedSession, ParseError> {
    let mut header_seen = false;
    let mut title_override = None;
    let mut entries: Vec<(usize, Value)> = Vec::new();

    for (ix, line) in lines.iter().enumerate() {
        let line_no = ix + 1;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let value: Value = serde_json::from_str(trimmed)
            .map_err(|e| err(Some(line_no), format!("invalid JSON: {e}")))?;
        let ty = value.get("type").and_then(Value::as_str).unwrap_or("");
        if !header_seen {
            if ty != "session" {
                return Err(err(
                    Some(line_no),
                    "missing Pi session header (first entry is not type=\"session\")",
                ));
            }
            header_seen = true;
            continue;
        }
        if ty == "session_info" {
            if let Some(name) = value.get("name").and_then(Value::as_str) {
                if !name.trim().is_empty() {
                    title_override = Some(name.trim().to_string());
                }
            }
        }
        entries.push((line_no, value));
    }

    if !header_seen {
        return Err(err(None, "empty file: missing Pi session header"));
    }

    let active = active_path_entries(&entries);
    let mut messages = Vec::new();
    for (line_no, value) in active {
        let projected;
        let msg = match value.get("type").and_then(Value::as_str) {
            Some("message") => match value.get("message") {
                Some(message) => message,
                None => continue,
            },
            Some("custom_message")
                if value.get("display").and_then(Value::as_bool) == Some(true) =>
            {
                projected = serde_json::json!({"role": "custom", "display": true, "content": value.get("content")});
                &projected
            }
            Some("branch_summary" | "compaction") => {
                projected =
                    serde_json::json!({"role": "branchSummary", "summary": value.get("summary")});
                &projected
            }
            _ => continue,
        };
        let id = value
            .get("id")
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .unwrap_or_else(|| format!("line-{line_no}"));
        if let Some(message) = parse_message(&id, msg, line_no)? {
            messages.push(message);
        }
    }

    Ok(ParsedSession {
        path,
        bytes,
        title,
        title_override,
        messages,
    })
}

/// Returns entries on the active branch. With id/parentId links the last entry is the leaf and
/// we walk parent pointers to the root; without links (v1 / linear) file order is used.
fn active_path_entries(entries: &[(usize, Value)]) -> Vec<(usize, Value)> {
    let has_links = entries
        .iter()
        .any(|(_, v)| v.get("parentId").map(|p| p.is_string()).unwrap_or(false));
    if !has_links {
        return entries.to_vec();
    }
    let mut by_id: HashMap<&str, usize> = HashMap::new();
    for (ix, (_, v)) in entries.iter().enumerate() {
        if let Some(id) = v.get("id").and_then(Value::as_str) {
            by_id.insert(id, ix);
        }
    }
    let Some(last) = entries.len().checked_sub(1) else {
        return Vec::new();
    };
    let mut chain = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut cursor = Some(last);
    while let Some(ix) = cursor {
        if !seen.insert(ix) {
            break;
        }
        chain.push(ix);
        let parent = entries[ix]
            .1
            .get("parentId")
            .and_then(Value::as_str)
            .and_then(|id| by_id.get(id).copied());
        cursor = parent;
    }
    chain.reverse();
    chain.into_iter().map(|ix| entries[ix].clone()).collect()
}

fn parse_message(id: &str, msg: &Value, line_no: usize) -> Result<Option<Message>, ParseError> {
    let role_str = msg.get("role").and_then(Value::as_str).unwrap_or("");
    let role = match role_str {
        "user" => Role::User,
        "assistant" => Role::Assistant,
        "toolResult" => Role::ToolResult,
        "custom" => {
            if msg.get("display").and_then(Value::as_bool) == Some(false) {
                return Ok(None);
            }
            Role::Custom
        }
        "bashExecution" => Role::ToolResult,
        "branchSummary" | "compactionSummary" => Role::Custom,
        "system" => return Ok(None),
        _ => return Ok(None),
    };

    let mut blocks = Vec::new();
    match role_str {
        "bashExecution" => {
            let command = msg.get("command").and_then(Value::as_str).unwrap_or("");
            let output = msg.get("output").and_then(Value::as_str).unwrap_or("");
            let exit_code = msg.get("exitCode").and_then(Value::as_i64);
            let text = if output.is_empty() {
                format!("$ {command}")
            } else {
                format!("$ {command}\n{output}")
            };
            blocks.push(Block::ToolOutput {
                name: "bash".into(),
                text,
                is_error: exit_code.is_some_and(|c| c != 0),
            });
        }
        "branchSummary" => {
            if let Some(summary) = msg.get("summary").and_then(Value::as_str) {
                blocks.push(Block::Markdown(summary.to_string()));
            }
        }
        "compactionSummary" => {
            if let Some(summary) = msg.get("summary").and_then(Value::as_str) {
                blocks.push(Block::Markdown(summary.to_string()));
            }
        }
        _ => {
            parse_content(&mut blocks, &role, msg);

            if blocks.is_empty() {
                if let Some(error) = msg.get("errorMessage").and_then(Value::as_str) {
                    if !error.trim().is_empty() {
                        blocks.push(Block::Markdown(error.to_string()));
                    }
                }
            }
        }
    }

    if blocks.is_empty() {
        return Ok(None);
    }
    let _ = line_no;
    Ok(Some(Message {
        id: id.to_string(),
        role,
        blocks,
    }))
}

fn parse_content(blocks: &mut Vec<Block>, role: &Role, msg: &Value) {
    let tool_name = msg
        .get("toolName")
        .and_then(Value::as_str)
        .unwrap_or("tool")
        .to_string();
    let is_error = msg.get("isError").and_then(Value::as_bool).unwrap_or(false);

    match msg.get("content") {
        Some(Value::String(text)) => {
            push_content_text(blocks, role, &tool_name, is_error, text);
        }
        Some(Value::Array(items)) => {
            for item in items {
                parse_content_block(blocks, role, &tool_name, is_error, item);
            }
        }
        _ => {}
    }

    if *role == Role::ToolResult {
        if let Some(diff) = msg
            .get("details")
            .and_then(|d| d.get("diff").or_else(|| d.get("patch")))
            .and_then(Value::as_str)
        {
            if !diff.trim().is_empty() {
                blocks.push(Block::Diff(diff.to_string()));
            }
        }
    }
}

fn push_content_text(
    blocks: &mut Vec<Block>,
    role: &Role,
    tool_name: &str,
    is_error: bool,
    text: &str,
) {
    if text.is_empty() {
        return;
    }
    match role {
        Role::ToolResult => blocks.push(Block::ToolOutput {
            name: tool_name.to_string(),
            text: text.to_string(),
            is_error,
        }),
        Role::User | Role::Assistant | Role::Custom => {
            blocks.push(Block::Markdown(text.to_string()))
        }
    }
}

fn parse_content_block(
    blocks: &mut Vec<Block>,
    role: &Role,
    tool_name: &str,
    is_error: bool,
    item: &Value,
) {
    let ty = item.get("type").and_then(Value::as_str).unwrap_or("");
    match ty {
        "text" => {
            if let Some(text) = item.get("text").and_then(Value::as_str) {
                push_content_text(blocks, role, tool_name, is_error, text);
            }
        }
        "thinking" | "reasoning" => {
            let text = item
                .get("thinking")
                .or_else(|| item.get("text"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if item.get("redacted").and_then(Value::as_bool) == Some(true) && text.is_empty() {
                blocks.push(Block::Reasoning("[redacted reasoning]".into()));
            } else if !text.is_empty() {
                blocks.push(Block::Reasoning(text.to_string()));
            }
        }
        "toolResult" => parse_content(blocks, &Role::ToolResult, item),
        "toolCall" | "tool_call" => {
            let name = item
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_string();
            let arguments = item
                .get("arguments")
                .map(|a| serde_json::to_string(a).unwrap_or_default())
                .unwrap_or_default();
            blocks.push(Block::ToolCall { name, arguments });
        }
        "image" => {
            let mime = item
                .get("mimeType")
                .or_else(|| item.get("mime_type"))
                .and_then(Value::as_str)
                .unwrap_or("image")
                .to_string();
            blocks.push(Block::Image { mime });
        }
        other => {
            if let Some(text) = item.get("text").and_then(Value::as_str) {
                push_content_text(blocks, role, tool_name, is_error, text);
            } else if !other.is_empty() {
                blocks.push(Block::Markdown(format!("[unsupported block: {other}]")));
            }
        }
    }
}
