//! Deterministic simulated RPC replay stream.
//!
//! A simulator token is one contiguous run of non-whitespace characters together with the
//! whitespace around it: leading whitespace joins the first token, trailing whitespace stays
//! with the token that precedes it. A whitespace-only block is one token. This definition is
//! intentionally simple and identical for both engines; 80 simulator tokens/s therefore moves
//! roughly 80 words or punctuation groups per second.

use std::cell::{Ref, RefCell};
use std::collections::HashMap;
use std::rc::Rc;

use serde::Serialize;

use crate::markdown::MdBlock;
use crate::model::{Block, Message, Role, Session};
use crate::playback::{Player, Scenario};
use crate::view::ViewModel;

pub fn tokenize(text: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    if text.is_empty() {
        return tokens;
    }
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    let mut i = 0usize;
    let mut token_start = 0usize;
    let mut seen_word = false;
    while i < chars.len() {
        if chars[i].1.is_whitespace() {
            i += 1;
            continue;
        }
        // Start of a non-whitespace run. If there was no previous word (leading whitespace),
        // token_start is 0; otherwise it was set after the previous word.
        seen_word = true;
        while i < chars.len() && !chars[i].1.is_whitespace() {
            i += 1;
        }
        // Consume trailing whitespace as part of this token.
        while i < chars.len() && chars[i].1.is_whitespace() {
            i += 1;
        }
        let end = if i < chars.len() {
            chars[i].0
        } else {
            text.len()
        };
        tokens.push(text[token_start..end].to_string());
        token_start = end;
    }
    if tokens.is_empty() && seen_word {
        tokens.push(text.to_string());
    } else if tokens.is_empty() && !text.is_empty() {
        tokens.push(text.to_string());
    }
    tokens
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ReplayEventKind {
    MessageStart { role: String },
    BlockStart { block_kind: String, label: String },
    Token { text: String },
    BlockEnd,
    MessageEnd,
}

/// Minimal incremental transcript change emitted by [`ReplayController`] when updates are enabled.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ReplayDelta {
    MessageAdded { id: String, role: String },
    BlockAdded { id: String, block_index: usize, block: Block },
    TokenAppended { id: String, block_index: usize, text: String },
}

/// Batch of transcript updates consumed by incremental/native front ends.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TranscriptUpdate {
    Reset,
    Deltas(Vec<ReplayDelta>),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReplayEvent {
    /// Position in the full event list (stable across engine front ends).
    pub index: usize,
    /// Message index in the session's displayed-message list.
    pub message_index: usize,
    pub message_id: String,
    pub block_index: Option<usize>,
    /// Completed tokens in this event list before this event.
    pub boundary: usize,
    /// For Token events: 0-based ordinal in this event list.
    pub token_ordinal: Option<usize>,
    pub kind: ReplayEventKind,
}

/// Clear block payload while keeping its variant and metadata.
pub fn empty_like(block: &Block) -> Block {
    match block {
        Block::Markdown(_) => Block::Markdown(String::new()),
        Block::Reasoning(_) => Block::Reasoning(String::new()),
        Block::ToolCall { name, .. } => Block::ToolCall {
            name: name.clone(),
            arguments: String::new(),
        },
        Block::ToolOutput { name, is_error, .. } => Block::ToolOutput {
            name: name.clone(),
            text: String::new(),
            is_error: *is_error,
        },
        Block::Diff(_) => Block::Diff(String::new()),
        Block::Image { mime } => Block::Image { mime: mime.clone() },
    }
}

fn build_message_events(
    message_index: usize,
    message: &Message,
    start_event_index: usize,
    next_ordinal: &mut usize,
) -> Vec<ReplayEvent> {
    let mut events = Vec::new();
    let boundary = *next_ordinal;
    push_event(
        &mut events,
        message_index,
        &message.id,
        start_event_index,
        boundary,
        None,
        ReplayEventKind::MessageStart {
            role: message.role.key().to_string(),
        },
    );
    for (block_index, block) in message.blocks.iter().enumerate() {
        push_event(
            &mut events,
            message_index,
            &message.id,
            start_event_index,
            *next_ordinal,
            Some(block_index),
            ReplayEventKind::BlockStart {
                block_kind: block.kind().key().to_string(),
                label: block.label(),
            },
        );
        for token in tokenize(block.text()) {
            let ordinal = *next_ordinal;
            events.push(ReplayEvent {
                index: start_event_index + events.len(),
                message_index,
                message_id: message.id.clone(),
                block_index: Some(block_index),
                boundary: ordinal,
                token_ordinal: Some(ordinal),
                kind: ReplayEventKind::Token { text: token },
            });
            *next_ordinal += 1;
        }
        push_event(
            &mut events,
            message_index,
            &message.id,
            start_event_index,
            *next_ordinal,
            Some(block_index),
            ReplayEventKind::BlockEnd,
        );
    }
    push_event(
        &mut events,
        message_index,
        &message.id,
        start_event_index,
        *next_ordinal,
        None,
        ReplayEventKind::MessageEnd,
    );
    events
}

fn push_event(
    events: &mut Vec<ReplayEvent>,
    message_index: usize,
    message_id: &str,
    start_event_index: usize,
    boundary: usize,
    block_index: Option<usize>,
    kind: ReplayEventKind,
) {
    events.push(ReplayEvent {
        index: start_event_index + events.len(),
        message_index,
        message_id: message_id.to_string(),
        block_index,
        boundary,
        token_ordinal: None,
        kind,
    });
}

/// Build the complete ordered event stream for every displayed message in the session.
pub fn build_events(session: &Session) -> Vec<ReplayEvent> {
    let mut events = Vec::new();
    let mut next_ordinal = 0usize;
    for (index, message) in session.messages.iter().enumerate() {
        let mut ev = build_message_events(index, message, events.len(), &mut next_ordinal);
        events.append(&mut ev);
    }
    events
}

fn build_range_events(
    session: &Session,
    first_message: usize,
    start_event_index: usize,
) -> Vec<ReplayEvent> {
    let mut events = Vec::new();
    let mut next_ordinal = 0usize;
    for (offset, message) in session.messages.iter().enumerate().skip(first_message) {
        let mut ev = build_message_events(
            offset,
            message,
            start_event_index + events.len(),
            &mut next_ordinal,
        );
        events.append(&mut ev);
    }
    events
}

#[derive(Serialize)]
struct DumpEvent<'a> {
    index: usize,
    message: usize,
    message_id: &'a str,
    block: Option<usize>,
    boundary: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    token_ordinal: Option<usize>,
    event: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    role: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    block_kind: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<&'a str>,
}

/// Deterministic JSONL event log used to compare ordered event output between engines.
pub fn dump_events_jsonl(session: &Session) -> String {
    let events = build_events(session);
    let mut out = String::new();
    for event in &events {
        let (name, role, block_kind, label, text) = match &event.kind {
            ReplayEventKind::MessageStart { role } => {
                ("message_start", Some(role.as_str()), None, None, None)
            }
            ReplayEventKind::BlockStart { block_kind, label } => (
                "block_start",
                None,
                Some(block_kind.as_str()),
                Some(label.as_str()),
                None,
            ),
            ReplayEventKind::Token { text } => ("token", None, None, None, Some(text.as_str())),
            ReplayEventKind::BlockEnd => ("block_end", None, None, None, None),
            ReplayEventKind::MessageEnd => ("message_end", None, None, None, None),
        };
        let line = DumpEvent {
            index: event.index,
            message: event.message_index,
            message_id: &event.message_id,
            block: event.block_index,
            boundary: event.boundary,
            token_ordinal: event.token_ordinal,
            event: name,
            role,
            block_kind,
            label,
            text,
        };
        out.push_str(&serde_json::to_string(&line).expect("serialize event"));
        out.push('\n');
    }
    out
}

/// Stateful playback controller shared by both renderers.
///
/// The controller owns the parsed session, the current visible messages, the cached view model
/// and the `Player` state (speed, position, pause). Engines only read `view()` and call
/// `tick()`/`seek_fraction()`/etc.
pub struct ReplayController {
    pub session: Session,
    pub scenario: Scenario,
    pub player: Player,
    events: Vec<ReplayEvent>,
    base_message_indices: Vec<usize>,
    messages: Vec<Message>,
    applied_tokens: usize,
    next_event: usize,
    current_block_kind: Option<String>,
    cached_view: RefCell<Option<ViewModel>>,
    markdown_cache: RefCell<HashMap<String, Rc<Vec<MdBlock>>>>,
    track_updates: bool,
    pending_reset: bool,
    pending_deltas: Vec<ReplayDelta>,
}

impl ReplayController {
    pub fn new(session: Session, scenario: Scenario) -> Self {
        let turn_start = session
            .messages
            .iter()
            .rposition(|m| m.role == Role::User)
            .unwrap_or(0);
        let (base_message_indices, first_stream_message, max_tokens) = match scenario {
            Scenario::History => (
                (0..session.messages.len()).collect::<Vec<_>>(),
                session.messages.len(),
                0usize,
            ),
            Scenario::Streaming => {
                let base = if session.messages.is_empty() {
                    Vec::new()
                } else {
                    vec![turn_start]
                };
                let events = build_range_events(&session, turn_start + 1, 0);
                let max = events
                    .iter()
                    .filter(|e| matches!(e.kind, ReplayEventKind::Token { .. }))
                    .count();
                (base, turn_start + 1, max)
            }
            Scenario::Mixed => {
                let base = (0..session.messages.len().min(turn_start + 1)).collect::<Vec<_>>();
                let events = build_range_events(&session, turn_start + 1, 0);
                let max = events
                    .iter()
                    .filter(|e| matches!(e.kind, ReplayEventKind::Token { .. }))
                    .count();
                (base, turn_start + 1, max)
            }
        };

        let events = if scenario == Scenario::History {
            Vec::new()
        } else {
            build_range_events(&session, first_stream_message, 0)
        };

        let mut controller = Self {
            session,
            scenario,
            player: Player::new(scenario, max_tokens),
            events,
            base_message_indices,
            messages: Vec::new(),
            applied_tokens: 0,
            next_event: 0,
            current_block_kind: None,
            cached_view: RefCell::new(None),
            markdown_cache: RefCell::new(HashMap::new()),
            track_updates: false,
            pending_reset: false,
            pending_deltas: Vec::new(),
        };
        controller.rebuild(0);
        controller
    }

    pub fn max_tokens(&self) -> usize {
        self.player.max_tokens
    }

    pub fn applied_tokens(&self) -> usize {
        self.applied_tokens
    }

    pub fn visible_messages(&self) -> &[Message] {
        &self.messages
    }

    /// Opt in to incremental transcript deltas. Other front ends never call this and keep the
    /// original whole-view behavior and memory.
    pub fn enable_transcript_updates(&mut self) {
        self.track_updates = true;
        self.pending_reset = true;
        self.pending_deltas.clear();
    }

    /// Take the pending transcript update: a full reset marker or the accumulated deltas.
    pub fn take_transcript_update(&mut self) -> Option<TranscriptUpdate> {
        if !self.track_updates {
            return None;
        }
        if self.pending_reset {
            self.pending_reset = false;
            self.pending_deltas.clear();
            return Some(TranscriptUpdate::Reset);
        }
        if self.pending_deltas.is_empty() {
            None
        } else {
            Some(TranscriptUpdate::Deltas(std::mem::take(
                &mut self.pending_deltas,
            )))
        }
    }

    pub fn view(&self) -> Ref<'_, ViewModel> {
        if self.cached_view.borrow().is_none() {
            let view = ViewModel::build(&self.messages, &mut self.markdown_cache.borrow_mut());
            *self.cached_view.borrow_mut() = Some(view);
        }
        Ref::map(self.cached_view.borrow(), |view| {
            view.as_ref().expect("view built")
        })
    }

    pub fn invalidate_view(&self) {
        self.cached_view.borrow_mut().take();
    }

    fn rebuild(&mut self, target_tokens: usize) {
        self.messages.clear();
        for &index in &self.base_message_indices {
            if let Some(message) = self.session.messages.get(index) {
                self.messages.push(message.clone());
            }
        }
        self.applied_tokens = 0;
        self.next_event = 0;
        self.current_block_kind = None;
        if self.scenario != Scenario::History {
            self.apply_to_target(target_tokens);
        }
        self.cached_view.get_mut().take();
        if self.track_updates {
            self.pending_reset = true;
            self.pending_deltas.clear();
        }
    }

    fn apply_to_target(&mut self, target: usize) {
        if target < self.applied_tokens {
            let base = self.base_message_indices.clone();
            self.messages.clear();
            for &index in &base {
                if let Some(message) = self.session.messages.get(index) {
                    self.messages.push(message.clone());
                }
            }
            self.applied_tokens = 0;
            self.next_event = 0;
            if self.track_updates {
                self.pending_reset = true;
                self.pending_deltas.clear();
            }
        }
        while self.next_event < self.events.len() {
            let event = self.events[self.next_event].clone();
            let max_tokens = self.player.max_tokens;
            let apply = match event.kind {
                ReplayEventKind::Token { .. } => {
                    event.token_ordinal.is_some_and(|ordinal| ordinal < target)
                }
                _ => event.boundary < target || (target >= max_tokens && event.boundary <= target),
            };
            if !apply {
                break;
            }
            self.apply_event(&event);
            self.next_event += 1;
        }
        self.cached_view.get_mut().take();
    }

    fn apply_event(&mut self, event: &ReplayEvent) {
        match &event.kind {
            ReplayEventKind::MessageStart { role } => {
                if let Some(template) = self.session.messages.get(event.message_index) {
                    self.messages.push(Message {
                        id: template.id.clone(),
                        role: template.role,
                        blocks: Vec::new(),
                    });
                    if self.track_updates && !self.pending_reset {
                        self.pending_deltas.push(ReplayDelta::MessageAdded {
                            id: template.id.clone(),
                            role: role.clone(),
                        });
                    }
                }
            }
            ReplayEventKind::BlockStart { block_kind, .. } => {
                self.current_block_kind = Some(block_kind.clone());
                if let (Some(template), Some(block_index)) = (
                    self.session.messages.get(event.message_index),
                    event.block_index,
                ) {
                    if let Some(block) = template.blocks.get(block_index) {
                        let empty = empty_like(block);
                        if let Some(message) = self.messages.last_mut() {
                            let id = message.id.clone();
                            message.blocks.push(empty.clone());
                            if self.track_updates && !self.pending_reset {
                                self.pending_deltas.push(ReplayDelta::BlockAdded {
                                    id,
                                    block_index,
                                    block: empty,
                                });
                            }
                        }
                    }
                }
            }
            ReplayEventKind::Token { text } => {
                if let Some(message) = self.messages.last_mut() {
                    let id = message.id.clone();
                    let block_index = message.blocks.len().saturating_sub(1);
                    if let Some(block) = message.blocks.last_mut() {
                        block.append_text(text);
                    }
                    if self.track_updates && !self.pending_reset {
                        self.pending_deltas.push(ReplayDelta::TokenAppended {
                            id,
                            block_index,
                            text: text.clone(),
                        });
                    }
                }
                self.applied_tokens += 1;
            }
            ReplayEventKind::BlockEnd => {
                self.current_block_kind = None;
            }
            ReplayEventKind::MessageEnd => {}
        }
    }

    /// Advance playback by `dt_secs` of wall time. Returns true when visible content changed.
    pub fn tick(&mut self, dt_secs: f64) -> bool {
        let before_pos = self.player.position;
        let before_tokens = self.applied_tokens;
        let changed_pos = self.player.tick(dt_secs);
        if self.scenario == Scenario::History || !changed_pos {
            return false;
        }
        let target = self.applied_tokens_target();
        if target != self.applied_tokens {
            self.apply_to_target(target);
            return true;
        }
        before_pos != self.player.position && before_tokens == self.applied_tokens && false
    }

    fn applied_tokens_target(&self) -> usize {
        (self.player.position.floor() as usize).min(self.player.max_tokens)
    }

    pub fn toggle_play(&mut self) -> bool {
        if self.scenario == Scenario::History || self.player.max_tokens == 0 {
            return false;
        }
        if self.player.position >= self.player.max_tokens as f64 {
            self.player.position = 0.0;
            self.rebuild(0);
        }
        self.player.playing = !self.player.playing;
        self.player.last_tick = None;
        true
    }

    pub fn pause(&mut self) -> bool {
        let was = self.player.playing;
        self.player.playing = false;
        was
    }

    pub fn restart(&mut self) -> bool {
        if self.scenario == Scenario::History {
            return false;
        }
        self.player.position = 0.0;
        self.player.playing = false;
        self.rebuild(0);
        true
    }

    pub fn seek_fraction(&mut self, fraction: f32) -> bool {
        if self.scenario == Scenario::History || self.player.max_tokens == 0 {
            return false;
        }
        let fraction = fraction.clamp(0.0, 1.0);
        self.player.position = fraction as f64 * self.player.max_tokens as f64;
        if fraction >= 1.0 {
            self.player.playing = false;
        }
        let target = self.applied_tokens_target();
        if target < self.applied_tokens {
            self.rebuild(target);
        } else {
            self.apply_to_target(target);
        }
        true
    }

    pub fn set_speed(&mut self, speed: f64) -> bool {
        if self.scenario == Scenario::History {
            return false;
        }
        self.player.set_speed(speed);
        true
    }

    pub fn status(&self) -> &'static str {
        if self.scenario == Scenario::History {
            "Full history"
        } else if self.player.playing {
            "Playing"
        } else if self.player.max_tokens == 0 && self.events.is_empty() {
            "No reply to replay"
        } else if self.player.position >= self.player.max_tokens as f64 {
            "Finished"
        } else if self.player.position <= 0.0 {
            "Ready"
        } else {
            "Paused"
        }
    }

    /// Progress 0.0..=1.0 for the seek control and status text.
    pub fn progress(&self) -> f32 {
        if self.scenario == Scenario::History {
            return 1.0;
        }
        if self.player.max_tokens == 0 {
            return 1.0;
        }
        (self.player.position / self.player.max_tokens as f64).clamp(0.0, 1.0) as f32
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokenizer_groups_words_with_surrounding_whitespace() {
        assert_eq!(tokenize(""), Vec::<String>::new());
        assert_eq!(tokenize("   "), vec!["   ".to_string()]);
        assert_eq!(
            tokenize("let rate = 80;\n"),
            vec!["let ", "rate ", "= ", "80;\n"]
        );
        assert_eq!(tokenize("hello   world"), vec!["hello   ", "world"]);
        assert_eq!(tokenize("  lead"), vec!["  lead"]);
    }
}
