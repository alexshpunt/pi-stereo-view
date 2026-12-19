//! Engine-independent pieces of the LPT-3057 renderer playground.
//!
//! The Rune and GPUI front ends share this crate for:
//! - read-only parsing of saved Pi session JSONL files,
//! - the deterministic simulated RPC replay stream (tokenizer, events, playback),
//! - Markdown/rich-block view models,
//! - metrics arithmetic and units.
//!
//! Nothing in this crate opens a file for writing.

pub mod args;
pub mod gui_v2;
pub mod markdown;
pub mod metrics;
pub mod model;
pub mod parity;
pub mod parser;
pub mod playback;
pub mod replay;
pub mod selfcheck;
pub mod session_list;
pub mod view;

pub use markdown::{diff_line_kind, parse_markdown, DiffLineKind, InlineSpan, MdBlock};
pub use gui_v2::{adapter_events_hash, canonical_rows_hash, ADAPTER};
pub use metrics::{MetricsState, ProcessSampler, FRAME_GRAPH_MS};
pub use model::{Block, BlockKind, Message, Role, Session};
pub use parser::{parse_session_file, parse_session_str, ParseError};
pub use parity::{ParityHandle, ParityRecorder, PARITY_ENV, PARITY_SCHEMA};
pub use playback::{FollowState, Player, Scenario};
pub use replay::{
    build_events, dump_events_jsonl, empty_like, tokenize, ReplayController, ReplayEvent,
    ReplayEventKind,
};
pub use selfcheck::run_self_check;
pub use session_list::{list_sessions, SessionEntry};
pub use view::{ViewBlock, ViewMessage, ViewModel};
