//! Deterministic headless self-check shared by both engine binaries.

use std::path::Path;

use crate::markdown::{parse_markdown, MdBlock};
use crate::metrics::{FRAME_GRAPH_MS, FRAME_GRAPH_TICKS_MS};
use crate::playback::Scenario;
use crate::replay::{dump_events_jsonl, ReplayController};
use crate::session_list::list_sessions;

fn fnv1a(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf29ce484222325u64;
    for byte in bytes {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

pub fn run_self_check(engine: &str, fixture_dir: &Path) -> Result<String, String> {
    let entries = list_sessions(&[fixture_dir.to_path_buf()]);
    let mut valid_sessions = 0usize;
    let mut error_entries = 0usize;
    let mut combined_events = String::new();
    let mut fixtures = Vec::new();

    for entry in &entries {
        match crate::parser::parse_session_file(&entry.path) {
            Ok(session) => {
                valid_sessions += 1;
                let dump = dump_events_jsonl(&session);
                combined_events.push_str(&dump);
                fixtures.push((entry.path.clone(), session));
            }
            Err(_) => error_entries += 1,
        }
    }
    if valid_sessions == 0 {
        return Err(format!(
            "no valid sessions found in {}",
            fixture_dir.display()
        ));
    }

    let (_, sample) = fixtures
        .iter()
        .find(|(_, s)| s.messages.len() >= 2)
        .ok_or("self-check needs a fixture with at least 2 displayed messages")?;
    let mut scenario_summary = Vec::new();
    for scenario in Scenario::ALL {
        let mut controller = ReplayController::new(sample.clone(), scenario);
        let max = controller.max_tokens();
        let initial_msgs = controller.view().messages.len();
        if scenario == Scenario::History {
            if max != 0 || initial_msgs != sample.messages.len() {
                return Err("history scenario loaded an incomplete transcript".into());
            }
        } else {
            if max == 0 {
                return Err(format!("scenario {} has no replay tokens", scenario.key()));
            }
            let mid = (max / 2) as f32 / max as f32;
            if !controller.seek_fraction(mid) {
                return Err("seek failed".into());
            }
            let mid_tokens = controller.applied_tokens();
            if !controller.seek_fraction(1.0) {
                return Err("seek end failed".into());
            }
            if controller.applied_tokens() != max {
                return Err("seek to end did not apply all tokens".into());
            }
            if !controller.seek_fraction(0.0) {
                return Err("seek start failed".into());
            }
            if controller.applied_tokens() != 0 {
                return Err("seek back to start kept tokens".into());
            }
            scenario_summary.push(format!(
                "{}:{}:{}:{}",
                scenario.key(),
                max,
                mid_tokens,
                initial_msgs
            ));
            continue;
        }
        scenario_summary.push(format!(
            "{}:{}:{}:{}",
            scenario.key(),
            max,
            max,
            initial_msgs
        ));
    }

    let md = parse_markdown(
        "## Head\n\n**bold** and `code`\n\n- a\n- b\n\n```diff\n@@ -1 +1 @@\n-old\n+new\n```\n",
    );
    if !matches!(md.first(), Some(MdBlock::Heading { level: 2, .. }))
        || !md.iter().any(|b| matches!(b, MdBlock::List { .. }))
        || !md
            .iter()
            .any(|b| matches!(b, MdBlock::CodeBlock { is_diff: true, .. }))
    {
        return Err("markdown self-check failed".into());
    }
    if FRAME_GRAPH_MS != 50.0 || FRAME_GRAPH_TICKS_MS != [0.0, 16.7, 33.3] {
        return Err("frame graph scale mismatch".into());
    }

    let hash = fnv1a(combined_events.as_bytes());
    let first_hash = fixtures
        .first()
        .map(|(_, s)| fnv1a(dump_events_jsonl(s).as_bytes()))
        .unwrap_or(0);

    // The GUI v2 adapter boundary is shared: every variant must emit the same
    // ordered adapter events and the same canonical full-history rows hash.
    let mut adapter_ledger = String::new();
    let mut rows_ledger = String::new();
    for (_, session) in &fixtures {
        adapter_ledger.push_str(&crate::gui_v2::dump_adapter_events_jsonl(session));
        rows_ledger.push_str(&crate::gui_v2::canonical_rows_json(session));
    }
    let gui_v2_events_hash = fnv1a(adapter_ledger.as_bytes());
    let gui_v2_rows_hash = fnv1a(rows_ledger.as_bytes());
    if adapter_ledger.is_empty() || rows_ledger.is_empty() {
        return Err("GUI v2 adapter produced no events".into());
    }
    let sample_rows = crate::gui_v2::canonical_rows(sample);
    if sample_rows.is_empty()
        || sample_rows.iter().any(|row| row.get("id").and_then(|v| v.as_str()).is_none())
    {
        return Err("GUI v2 adapter produced invalid rows".into());
    }
    let mut gui_replay = ReplayController::new(sample.clone(), Scenario::Streaming);
    let mid = (gui_replay.max_tokens() / 2) as f32 / gui_replay.max_tokens().max(1) as f32;
    if gui_replay.max_tokens() == 0 || !gui_replay.seek_fraction(mid) {
        return Err("GUI v2 streaming seek failed".into());
    }
    let partial = crate::gui_v2::build_rows(sample, &gui_replay, 2, true);
    if partial.is_empty() || partial == sample_rows {
        return Err("GUI v2 streaming projection did not change".into());
    }
    Ok(format!(
        "SELF_CHECK_OK engine={engine} fixtures_valid={valid_sessions} fixtures_error={error_entries} events_bytes={} events_hash={hash:016x} first_fixture_hash={first_hash:016x} gui_v2_adapter={} gui_v2_events_hash={gui_v2_events_hash:016x} gui_v2_rows_hash={gui_v2_rows_hash:016x} scenarios={} graph_ms={:.1} ticks={:?}",
        combined_events.len(),
        crate::gui_v2::ADAPTER,
        scenario_summary.join(","),
        FRAME_GRAPH_MS,
        FRAME_GRAPH_TICKS_MS
    ))
}
