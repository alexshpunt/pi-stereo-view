//! Domain model for the displayed Pi session transcript.

use serde::Serialize;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Session {
    pub path: Option<String>,
    pub bytes: u64,
    pub title: String,
    pub messages: Vec<Message>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    User,
    Assistant,
    ToolResult,
    Custom,
}

impl Role {
    pub fn label(self) -> &'static str {
        match self {
            Self::User => "User",
            Self::Assistant => "Assistant",
            Self::ToolResult => "Tool result",
            Self::Custom => "Custom",
        }
    }

    pub fn key(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Assistant => "assistant",
            Self::ToolResult => "tool_result",
            Self::Custom => "custom",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Message {
    pub id: String,
    pub role: Role,
    pub blocks: Vec<Block>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BlockKind {
    Markdown,
    Reasoning,
    ToolCall,
    ToolOutput,
    Diff,
    Image,
}

impl BlockKind {
    pub fn key(self) -> &'static str {
        match self {
            Self::Markdown => "markdown",
            Self::Reasoning => "reasoning",
            Self::ToolCall => "tool_call",
            Self::ToolOutput => "tool_output",
            Self::Diff => "diff",
            Self::Image => "image",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Block {
    Markdown(String),
    Reasoning(String),
    ToolCall {
        name: String,
        arguments: String,
    },
    ToolOutput {
        name: String,
        text: String,
        is_error: bool,
    },
    Diff(String),
    Image {
        mime: String,
    },
}

impl Block {
    pub fn kind(&self) -> BlockKind {
        match self {
            Self::Markdown(_) => BlockKind::Markdown,
            Self::Reasoning(_) => BlockKind::Reasoning,
            Self::ToolCall { .. } => BlockKind::ToolCall,
            Self::ToolOutput { .. } => BlockKind::ToolOutput,
            Self::Diff(_) => BlockKind::Diff,
            Self::Image { .. } => BlockKind::Image,
        }
    }

    pub fn text(&self) -> &str {
        match self {
            Self::Markdown(text) | Self::Reasoning(text) | Self::Diff(text) => text,
            Self::ToolCall { arguments, .. } => arguments,
            Self::ToolOutput { text, .. } => text,
            Self::Image { .. } => "",
        }
    }

    pub fn append_text(&mut self, delta: &str) {
        match self {
            Self::Markdown(text) | Self::Reasoning(text) | Self::Diff(text) => text.push_str(delta),
            Self::ToolCall { arguments, .. } => arguments.push_str(delta),
            Self::ToolOutput { text, .. } => text.push_str(delta),
            Self::Image { .. } => {}
        }
    }

    /// Label used by collapsible block headers.
    pub fn label(&self) -> String {
        match self {
            Self::Markdown(_) => "Markdown".to_string(),
            Self::Reasoning(_) => "Reasoning".to_string(),
            Self::ToolCall { name, .. } => format!("Tool call · {name}"),
            Self::ToolOutput { name, is_error, .. } => {
                if *is_error {
                    format!("Tool output · {name} · error")
                } else {
                    format!("Tool output · {name}")
                }
            }
            Self::Diff(_) => "Diff".to_string(),
            Self::Image { mime } => format!("Image · {mime}"),
        }
    }

    /// Whether this block is presented inside an expand/collapse disclosure.
    pub fn collapsible(&self) -> bool {
        matches!(
            self,
            Self::Reasoning(_) | Self::ToolCall { .. } | Self::ToolOutput { .. } | Self::Diff(_)
        )
    }

    /// Whether the block starts expanded. Every foldable block (reasoning, tool
    /// calls/results and diffs) starts expanded so the same transcript work is
    /// visible by default in the Playground and its benchmarks.
    pub fn default_expanded(&self) -> bool {
        self.collapsible()
    }
}

pub fn human_bytes(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < 1024 * 1024 {
        format!("{:.1} KiB", bytes as f64 / 1024.0)
    } else {
        format!("{:.1} MiB", bytes as f64 / (1024.0 * 1024.0))
    }
}
