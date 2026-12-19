//! Shared integration-style checks over synthetic fixtures and replay boundaries.

use lpt3057_shared::markdown::{MdBlock, parse_markdown};
use lpt3057_shared::metrics::{FRAME_GRAPH_MS, MetricsState};
use lpt3057_shared::playback::Scenario;
use lpt3057_shared::replay::{ReplayController, ReplayEventKind, build_events, dump_events_jsonl};
use lpt3057_shared::{Role, parse_session_str};

const LINEAR: &str = r#"{"type":"session","version":2,"id":"linear"}
{"type":"message","id":"m1","parentId":null,"message":{"role":"user","content":[{"type":"text","text":"Hello **world**"}]}}
{"type":"message","id":"m2","parentId":"m1","message":{"role":"assistant","content":[{"type":"thinking","thinking":"step one"},{"type":"text","text":"Answer with `code`."},{"type":"toolCall","name":"read","arguments":{"path":"a.md"}}]}}
{"type":"message","id":"m3","parentId":"m2","message":{"role":"toolResult","toolName":"read","content":[{"type":"text","text":"file contents"}],"details":{"diff":"@@ -1 +1 @@\n-old\n+new\n"}}}
"#;

#[test]
fn parser_builds_unified_blocks_and_reports_errors() {
    let session = parse_session_str(LINEAR, None, "linear").expect("valid synthetic session");
    assert_eq!(session.messages.len(), 3);
    assert_eq!(session.messages[0].role, Role::User);
    let kinds: Vec<_> = session.messages[1]
        .blocks
        .iter()
        .map(|b| b.kind().key())
        .collect();
    assert_eq!(kinds, vec!["reasoning", "markdown", "tool_call"]);
    assert!(matches!(
        &session.messages[2].blocks[0],
        lpt3057_shared::Block::ToolOutput { .. }
    ));
    assert!(
        matches!(&session.messages[2].blocks[1], lpt3057_shared::Block::Diff(d) if d.contains("-old"))
    );

    let bad = parse_session_str("{\"type\":\"session\"}\nnot json\n", None, "bad").unwrap_err();
    assert_eq!(bad.line, Some(2));
    let missing = parse_session_str("{\"type\":\"message\"}\n", None, "missing").unwrap_err();
    assert_eq!(missing.line, Some(1));
}

#[test]
fn active_branch_ignores_off_path_messages() {
    let text = r#"{"type":"session","version":3,"id":"branch"}
{"type":"message","id":"a","parentId":null,"message":{"role":"user","content":"root"}}
{"type":"message","id":"b","parentId":"a","message":{"role":"assistant","content":"branch-b"}}
{"type":"message","id":"c","parentId":"a","message":{"role":"assistant","content":"branch-c"}}
{"type":"message","id":"d","parentId":"c","message":{"role":"user","content":"leaf"}}
"#;
    let session = parse_session_str(text, None, "branch").unwrap();
    let texts: Vec<_> = session
        .messages
        .iter()
        .map(|m| m.blocks[0].text().to_string())
        .collect();
    assert_eq!(texts, vec!["root", "branch-c", "leaf"]);
}

#[test]
fn event_stream_is_deterministic_and_matches_ordinals() {
    let session = parse_session_str(LINEAR, None, "linear").unwrap();
    let events = build_events(&session);
    let tokens: Vec<_> = events
        .iter()
        .filter(|e| matches!(e.kind, ReplayEventKind::Token { .. }))
        .collect();
    assert!(!tokens.is_empty());
    for (i, event) in tokens.iter().enumerate() {
        assert_eq!(event.token_ordinal, Some(i));
    }
    let dump = dump_events_jsonl(&session);
    assert_eq!(dump.lines().count(), events.len());
    let dump2 = dump_events_jsonl(&session);
    assert_eq!(dump, dump2);
    assert!(dump.contains("\"event\":\"message_start\""));
}

#[test]
fn scenarios_preload_the_expected_messages_and_seek_deterministically() {
    let session = parse_session_str(LINEAR, None, "linear").unwrap();
    let mut streaming = ReplayController::new(session.clone(), Scenario::Streaming);
    assert_eq!(streaming.view().messages.len(), 1);
    assert_eq!(streaming.view().messages[0].role, Role::User);

    let mut mixed = ReplayController::new(session.clone(), Scenario::Mixed);
    assert_eq!(mixed.view().messages.len(), 1);

    let mut history = ReplayController::new(session, Scenario::History);
    assert_eq!(history.view().messages.len(), 3);
    assert_eq!(history.max_tokens(), 0);
    assert!(!history.seek_fraction(0.5));

    let mut controller = ReplayController::new(
        parse_session_str(LINEAR, None, "linear").unwrap(),
        Scenario::Streaming,
    );
    let max = controller.max_tokens();
    assert!(max > 0);
    assert!(controller.seek_fraction(0.5));
    let mid_tokens = controller.applied_tokens();
    assert!(mid_tokens > 0 && mid_tokens < max);
    let mid_dump = controller.view().messages.clone();
    assert!(controller.seek_fraction(1.0));
    assert_eq!(controller.applied_tokens(), max);
    assert!(controller.seek_fraction(0.0));
    assert_eq!(controller.applied_tokens(), 0);
    assert!(controller.seek_fraction(0.5));
    assert_eq!(controller.applied_tokens(), mid_tokens);
    assert_eq!(
        format!("{:?}", controller.view().messages),
        format!("{:?}", mid_dump)
    );
    assert_eq!(controller.view().messages.len(), mid_dump.len());
}

#[test]
fn historical_turn_streams_all_following_messages() {
    let session = parse_session_str(LINEAR, None, "linear").unwrap();
    let mut controller = ReplayController::new(session, Scenario::Streaming);
    assert!(controller.seek_fraction(1.0));
    let view = controller.view();
    assert_eq!(view.messages.len(), 3);
    assert_eq!(view.messages[1].role, Role::Assistant);
    assert!(
        view.messages[1]
            .blocks
            .iter()
            .any(|b| b.kind_key() == "tool_call")
    );
    assert_eq!(view.messages[2].role, Role::ToolResult);
    assert_eq!(controller.status(), "Finished");
}

#[test]
fn markdown_and_graph_constants_are_stable() {
    let blocks = parse_markdown(
        "# H1\n\nParagraph with **bold**, *italic*, `code` and [link](https://example.invalid).\n\n> quote\n\n1. one\n2. two\n\n```diff\n@@ -1 +1 @@\n-a\n+b\n```\n",
    );
    assert!(matches!(blocks[0], MdBlock::Heading { level: 1, .. }));
    assert!(matches!(
        blocks.last(),
        Some(MdBlock::CodeBlock { is_diff: true, .. })
    ));
    assert_eq!(FRAME_GRAPH_MS, 50.0);
    let mut metrics = MetricsState::new(false);
    assert!(metrics.fps(std::time::Instant::now()).is_none());
    metrics.record_process(Some(42.0), Some(1024));
    assert_eq!(metrics.cpu_percent(), Some(42.0));
    assert_eq!(metrics.ram_bytes(), Some(1024));
}

#[test]
fn parser_keeps_visible_session_entries_on_the_active_branch() {
    let input = r#"{"type":"session","version":3,"id":"synthetic"}
{"type":"message","id":"root","parentId":null,"message":{"role":"user","content":"root"}}
{"type":"custom_message","id":"off","parentId":"root","display":true,"content":"off branch"}
{"type":"custom_message","id":"visible","parentId":"root","display":true,"content":"visible custom"}
{"type":"custom_message","id":"hidden","parentId":"visible","display":false,"content":"hidden custom"}
{"type":"branch_summary","id":"branch","parentId":"hidden","fromId":"off","summary":"branch summary"}
{"type":"compaction","id":"compact","parentId":"branch","summary":"compaction summary","tokensBefore":100,"firstKeptEntryId":"root"}
"#;
    let session = parse_session_str(input, None, "synthetic").unwrap();
    let contents: Vec<_> = session
        .messages
        .iter()
        .map(|message| message.blocks[0].text())
        .collect();
    assert_eq!(
        contents,
        [
            "root",
            "visible custom",
            "branch summary",
            "compaction summary"
        ]
    );
}

#[test]
fn image_only_reply_is_visible_in_streaming_and_mixed_scenarios() {
    let input = r#"{"type":"session","version":3,"id":"synthetic"}
{"type":"message","id":"user","parentId":null,"message":{"role":"user","content":"question"}}
{"type":"message","id":"reply","parentId":"user","message":{"role":"assistant","content":[{"type":"image","mimeType":"image/png","data":""}]}}
"#;
    let session = parse_session_str(input, None, "synthetic").unwrap();
    for scenario in [Scenario::Streaming, Scenario::Mixed] {
        let controller = ReplayController::new(session.clone(), scenario);
        assert_eq!(controller.visible_messages().len(), 2);
        assert!(matches!(
            controller.visible_messages()[1].blocks[0],
            lpt3057_shared::Block::Image { .. }
        ));
    }
}

#[test]
fn gui_v2_adapter_rows_and_events_are_deterministic_and_seekable() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../fixtures/renderer-notes.jsonl");
    let session = lpt3057_shared::parse_session_file(&path).unwrap();
    let rows = lpt3057_shared::gui_v2::canonical_rows(&session);
    assert!(rows.len() >= 4);
    assert_eq!(
        lpt3057_shared::gui_v2::canonical_rows_hash(&session),
        lpt3057_shared::gui_v2::canonical_rows_hash(&session)
    );
    let kinds: Vec<_> = rows
        .iter()
        .filter_map(|row| row.get("kind").and_then(|v| v.as_str()))
        .collect();
    assert!(kinds.contains(&"user"));
    assert!(kinds.contains(&"assistant"));
    assert!(kinds.contains(&"reasoning"));
    assert!(kinds.contains(&"tool"));
    let events = lpt3057_shared::gui_v2::dump_adapter_events_jsonl(&session);
    assert!(events.lines().count() > 10);
    assert!(events.contains("\"event\":\"row_token\""));

    let mut streaming = ReplayController::new(session.clone(), Scenario::Streaming);
    let max = streaming.max_tokens();
    assert!(max > 0);
    let start = lpt3057_shared::gui_v2::build_rows(&session, &streaming, 1, true);
    assert!(streaming.seek_fraction(0.5));
    let mid_first = lpt3057_shared::gui_v2::build_rows(&session, &streaming, 2, true);
    assert!(streaming.seek_fraction(0.0));
    assert!(streaming.seek_fraction(0.5));
    let mid_second = lpt3057_shared::gui_v2::build_rows(&session, &streaming, 2, true);
    assert_eq!(mid_first, mid_second);
    assert_ne!(start, mid_first);
    assert!(streaming.seek_fraction(1.0));
    let done = lpt3057_shared::gui_v2::build_rows(&session, &streaming, 3, false);
    assert!(done.len() > start.len());
    assert!(
        done.iter()
            .any(|row| row["id"].as_str().is_some_and(|id| id.contains(":tool")))
    );
    let history = ReplayController::new(session.clone(), Scenario::History);
    let full = lpt3057_shared::gui_v2::build_rows(&session, &history, 3, false);
    assert!(full.len() >= done.len());
    let ready = lpt3057_shared::gui_v2::ready_packet(&done, 3, false);
    assert_eq!(ready["type"], "ready");
    assert_eq!(ready["count"], done.len());
    assert_eq!(ready["composer"]["writable"], false);
    assert!(ready["composer"]["footer"].is_array());
    assert_eq!(
        ready["composer"]["footer"][0]["text"],
        "Saved-session replay · read only"
    );
}
