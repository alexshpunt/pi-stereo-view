//! Cached view model shared by both renderers.
//!
//! Markdown blocks are parsed once per distinct source string; streaming only reparses the
//! growing block while every earlier block is a cache hit.

use std::collections::HashMap;
use std::rc::Rc;

use crate::markdown::{parse_markdown, MdBlock};
use crate::model::{Block, Message, Role};

#[derive(serde::Serialize, Clone, Debug)]
pub struct ViewMessage {
    pub id: String,
    pub role: Role,
    pub blocks: Vec<ViewBlock>,
}

#[derive(serde::Serialize, Clone, Debug)]
pub enum ViewBlock {
    Markdown(Rc<Vec<MdBlock>>),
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

impl ViewBlock {
    pub fn kind_key(&self) -> &'static str {
        match self {
            Self::Markdown(_) => "markdown",
            Self::Reasoning(_) => "reasoning",
            Self::ToolCall { .. } => "tool_call",
            Self::ToolOutput { .. } => "tool_output",
            Self::Diff(_) => "diff",
            Self::Image { .. } => "image",
        }
    }

    pub fn label(&self) -> String {
        match self {
            Self::Markdown(_) => "Markdown".into(),
            Self::Reasoning(_) => "Reasoning".into(),
            Self::ToolCall { name, .. } => format!("Tool call · {name}"),
            Self::ToolOutput { name, is_error, .. } => {
                if *is_error {
                    format!("Tool output · {name} · error")
                } else {
                    format!("Tool output · {name}")
                }
            }
            Self::Diff(_) => "Diff".into(),
            Self::Image { mime } => format!("Image · {mime}"),
        }
    }

    pub fn collapsible(&self) -> bool {
        matches!(
            self,
            Self::Reasoning(_) | Self::ToolCall { .. } | Self::ToolOutput { .. } | Self::Diff(_)
        )
    }

    pub fn default_expanded(&self) -> bool {
        self.collapsible()
    }

    pub fn plain_text(&self) -> String {
        match self {
            Self::Markdown(_) => String::new(),
            Self::Reasoning(text) | Self::Diff(text) => text.clone(),
            Self::ToolCall { arguments, .. } => arguments.clone(),
            Self::ToolOutput { text, .. } => text.clone(),
            Self::Image { mime } => format!("[image: {mime}]"),
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct ViewModel {
    pub messages: Vec<ViewMessage>,
}

impl ViewModel {
    pub fn build(messages: &[Message], cache: &mut HashMap<String, Rc<Vec<MdBlock>>>) -> Self {
        let current_texts: std::collections::HashSet<&str> = messages
            .iter()
            .flat_map(|message| &message.blocks)
            .filter_map(|block| match block {
                Block::Markdown(text) => Some(text.as_str()),
                _ => None,
            })
            .collect();
        cache.retain(|text, _| current_texts.contains(text.as_str()));
        let view_messages = messages
            .iter()
            .map(|message| ViewMessage {
                id: message.id.clone(),
                role: message.role,
                blocks: message
                    .blocks
                    .iter()
                    .map(|block| match block {
                        Block::Markdown(text) => {
                            let parsed = if let Some(parsed) = cache.get(text) {
                                parsed.clone()
                            } else {
                                let parsed = Rc::new(parse_markdown(text));
                                cache.insert(text.clone(), parsed.clone());
                                parsed
                            };
                            ViewBlock::Markdown(parsed)
                        }
                        Block::Reasoning(text) => ViewBlock::Reasoning(text.clone()),
                        Block::ToolCall { name, arguments } => ViewBlock::ToolCall {
                            name: name.clone(),
                            arguments: arguments.clone(),
                        },
                        Block::ToolOutput {
                            name,
                            text,
                            is_error,
                        } => ViewBlock::ToolOutput {
                            name: name.clone(),
                            text: text.clone(),
                            is_error: *is_error,
                        },
                        Block::Diff(text) => ViewBlock::Diff(text.clone()),
                        Block::Image { mime } => ViewBlock::Image { mime: mime.clone() },
                    })
                    .collect(),
            })
            .collect();
        Self {
            messages: view_messages,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn streaming_markdown_cache_discards_obsolete_versions() {
        let mut cache = HashMap::new();
        let mut messages = vec![Message {
            id: "reply".into(),
            role: Role::Assistant,
            blocks: vec![Block::Markdown(String::new())],
        }];
        for _ in 0..100 {
            let Block::Markdown(text) = &mut messages[0].blocks[0] else {
                unreachable!();
            };
            text.push_str("word ");
            let view = ViewModel::build(&messages, &mut cache);
            assert_eq!(view.messages.len(), 1);
        }
        assert_eq!(cache.len(), 1);
    }
}
