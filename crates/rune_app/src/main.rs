use std::cell::RefCell;

use std::path::PathBuf;
use std::rc::Rc;
use std::time::{Duration, Instant};

use lpt3057_shared::args::{AppArgs, parse_args};
use lpt3057_shared::markdown::{DiffLineKind, InlineSpan, MdBlock, diff_line_kind};
use lpt3057_shared::metrics::{MetricsState, ProcessSampler};
use lpt3057_shared::parity::{self, ParityHandle};
use lpt3057_shared::playback::Scenario;
use lpt3057_shared::replay::ReplayController;
use lpt3057_shared::session_list::{
    SessionEntry, default_fixture_dir, default_pi_sessions_dir, list_sessions,
};
use lpt3057_shared::view::ViewBlock;
use lpt3057_shared::{Session, dump_events_jsonl, parse_session_file, run_self_check};
use rune::{
    App, AppSpec, Color, Cx, Drag, El, FrameEncoded, FramePresented, FrameStage, ScrollSource,
    ScrollSpec, Span, StageBoundary, TextStyle, Tx, col, el, rich, row, text,
};

fn accent() -> Color {
    Color::srgb(0x3b6fd8)
}
fn ink() -> Color {
    Color::srgb(0x2b2a27)
}
fn muted() -> Color {
    Color::srgb(0x7d786f)
}
fn line() -> Color {
    Color::srgb(0xe4e0d8)
}
fn white() -> Color {
    Color::srgb(0xffffff)
}

#[derive(Default)]
struct StreamFrames {
    active: bool,
    previous: Option<Instant>,
    intervals: std::collections::VecDeque<f64>,
}

impl StreamFrames {
    fn set_active(&mut self, active: bool) {
        self.active = active;
        if !active {
            self.previous = None;
        }
    }

    fn record(&mut self, now: Instant) {
        if !self.active {
            return;
        }
        if let Some(last) = self.previous.replace(now) {
            if self.intervals.len() == 60 {
                self.intervals.pop_front();
            }
            self.intervals
                .push_back((now - last).as_secs_f64() * 1000.0);
        }
    }
}

struct State {
    stream: Rc<RefCell<StreamFrames>>,
    args: AppArgs,
    controller: ReplayController,
    metrics: Rc<RefCell<MetricsState>>,
    sampler: Option<ProcessSampler>,
    entries: Vec<SessionEntry>,
    selected_path: Option<PathBuf>,
    last_tick_secs: Option<f64>,
    last_sample_secs: f64,
    load_error: Option<String>,
    pending_scroll: bool,
    open_probe_triggered: bool,
    parity: Option<ParityHandle>,
    requested_scenario: Scenario,
    last_progress_secs: f64,
}

fn fixture_entries(args: &AppArgs) -> Vec<SessionEntry> {
    let mut dirs = args.sessions_dirs.clone();
    if let Some(dir) = &args.fixture_dir {
        dirs.push(dir.clone());
    }
    if dirs.is_empty() && args.session.is_none() {
        dirs.extend(default_pi_sessions_dir());
    }
    list_sessions(&dirs)
        .into_iter()
        .filter(|e| e.error.is_none() && e.message_count.unwrap_or(0) > 0)
        .collect()
}

fn load_controller(
    args: &AppArgs,
    path: Option<&PathBuf>,
    entries: &[SessionEntry],
    scenario: Scenario,
    speed: f64,
) -> (
    ReplayController,
    Option<PathBuf>,
    Option<String>,
    Option<f64>,
) {
    let chosen = path.cloned().or_else(|| {
        entries
            .iter()
            .find(|e| e.error.is_none())
            .map(|e| e.path.clone())
    });
    let started = Instant::now();
    let result = match &chosen {
        Some(p) => parse_session_file(p),
        None => Err(lpt3057_shared::ParseError {
            line: None,
            message: "no session files found".into(),
        }),
    };
    match result {
        Ok(session) => {
            let mut controller = ReplayController::new(session, scenario);
            controller.set_speed(speed);
            if args.autoplay && scenario != Scenario::History && !controller.player.playing {
                controller.toggle_play();
            }
            let open_ms = started.elapsed().as_secs_f64() * 1000.0;
            (controller, chosen, None, Some(open_ms))
        }
        Err(error) => (
            ReplayController::new(
                Session {
                    path: chosen.as_ref().map(|p| p.display().to_string()),
                    bytes: 0,
                    title: "No session".into(),
                    messages: Vec::new(),
                },
                scenario,
            ),
            chosen,
            Some(error.to_string()),
            None,
        ),
    }
}

fn ensure_selected_entry(
    entries: &mut Vec<SessionEntry>,
    selected: Option<&PathBuf>,
    controller: &ReplayController,
) {
    let Some(path) = selected else { return };
    if entries.iter().any(|entry| &entry.path == path) {
        return;
    }
    let session = &controller.session;
    entries.push(SessionEntry {
        path: path.clone(),
        label: if session.title.trim().is_empty() {
            path.file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("session")
                .to_string()
        } else {
            session.title.clone()
        },
        bytes: session.bytes,
        message_count: if session.messages.is_empty() && session.bytes == 0 {
            None
        } else {
            Some(session.messages.len())
        },
        error: None,
    });
}

fn init_state(args: AppArgs) -> State {
    let mut entries = fixture_entries(&args);
    let requested_scenario = args.scenario;
    let parity = parity::from_env("plain-rune");
    let open_started = Instant::now();
    if let Some(p) = &parity {
        p.borrow_mut().open_begin(open_started, "startup", 0);
    }
    let (mut controller, selected_path, load_error, open_ms) = load_controller(
        &args,
        args.session.as_ref(),
        &entries,
        args.scenario,
        args.speed,
    );
    if let Some(p) = &parity {
        p.borrow_mut().open_parsed(
            Instant::now(),
            open_ms.unwrap_or(0.0),
            controller.view().messages.len(),
        );
    }
    if args.autoplay && args.scenario != Scenario::History && !controller.player.playing {
        controller.toggle_play();
    }
    if load_error.is_none() {
        ensure_selected_entry(&mut entries, selected_path.as_ref(), &controller);
    }
    entries.sort_by_key(|e| Some(&e.path) != selected_path.as_ref());
    let mut metrics = MetricsState::new(true);
    metrics.set_open_probe_out(args.open_probe.clone());
    metrics.begin_open(open_started, controller.view().messages.len());
    let selected_path = selected_path.or_else(|| args.session.clone());
    State {
        args,
        controller,
        stream: Default::default(),
        metrics: Rc::new(RefCell::new(metrics)),
        sampler: ProcessSampler::new(),
        entries,
        selected_path,
        last_tick_secs: None,
        last_sample_secs: 0.0,
        load_error,
        pending_scroll: true,
        open_probe_triggered: false,
        parity,
        requested_scenario,
        last_progress_secs: -1.0,
    }
}

impl State {
    fn record_parity_action(&self, action: &'static str, source: &'static str) {
        if let Some(p) = &self.parity {
            let c = &self.controller;
            let rows = c.view().messages.len();
            p.borrow_mut().action(
                Instant::now(),
                action,
                source,
                self.requested_scenario.key(),
                c.player.speed,
                c.player.playing,
                c.applied_tokens(),
                c.max_tokens(),
                c.progress(),
                rows,
            );
        }
    }

    fn note_content_change(&mut self) {
        self.metrics
            .borrow_mut()
            .record_content_change(Instant::now());
    }

    fn reload_session(&mut self, path: PathBuf) {
        let open_started = Instant::now();
        let expected_rows = self
            .entries
            .iter()
            .find(|e| e.path == path)
            .and_then(|e| e.message_count)
            .unwrap_or(0);
        if let Some(p) = &self.parity {
            p.borrow_mut()
                .open_begin(open_started, "reload", expected_rows);
        }
        let (controller, chosen, error, open_ms) = load_controller(
            &self.args,
            Some(&path),
            &self.entries,
            self.controller.scenario,
            self.controller.player.speed,
        );
        if let Some(p) = &self.parity {
            p.borrow_mut().open_parsed(
                Instant::now(),
                open_ms.unwrap_or(0.0),
                controller.view().messages.len(),
            );
        }
        *self.stream.borrow_mut() = StreamFrames::default();
        self.controller = controller;
        if let Some(chosen) = &chosen {
            self.args.session = Some(chosen.clone());
            ensure_selected_entry(&mut self.entries, Some(chosen), &self.controller);
        }
        self.selected_path = chosen;
        self.load_error = error;
        self.pending_scroll = true;
        if self.args.open_probe.is_some() {
            self.metrics
                .borrow_mut()
                .begin_open_probe(open_started, self.controller.view().messages.len());
        } else {
            self.metrics
                .borrow_mut()
                .begin_open(open_started, self.controller.view().messages.len());
        }
        self.note_content_change();
    }

    fn restart(&mut self) {
        self.stream.borrow_mut().set_active(false);
        self.controller.restart();
        self.controller.toggle_play();
        self.last_tick_secs = None;
        self.pending_scroll = true;
        self.record_parity_action("restart", "ui");
    }
}

fn stage_name(stage: FrameStage) -> &'static str {
    match stage {
        FrameStage::Redraw => "redraw",
        FrameStage::DisplayLink => "display_link",
        FrameStage::Acquire => "acquire",
        FrameStage::Runtime => "runtime",
        FrameStage::View => "view",
        FrameStage::Commit => "commit",
        FrameStage::Layout => "layout",
        FrameStage::Text => "text",
        FrameStage::GlyphAtlas => "glyph_atlas",
        FrameStage::Paint => "paint",
        FrameStage::Apply => "apply",
        FrameStage::Upload => "upload",
        FrameStage::Encode => "encode",
        FrameStage::Submit => "submit",
        FrameStage::Present => "present",
        FrameStage::TextWarm => "text_warm",
        FrameStage::SystemFontFallback => "system_font_fallback",
        FrameStage::Input => "input",
        FrameStage::Motion => "motion",
        FrameStage::A11y => "a11y",
        FrameStage::Poll => "poll",
        FrameStage::Damage => "damage",
        FrameStage::Occlude => "occlude",
        FrameStage::Layers => "layers",
        _ => "other",
    }
}

fn main() {
    let (mut args, rest) = match parse_args(std::env::args().skip(1)) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("argument error: {e}");
            std::process::exit(2);
        }
    };
    let fixture_dir = args.fixture_dir.clone().unwrap_or_else(default_fixture_dir);
    if args.dump_gui_v2_events || args.dump_gui_v2_rows {
        let entries = fixture_entries(&args);
        let path = args.session.clone().or_else(|| {
            entries
                .iter()
                .find(|e| e.error.is_none())
                .map(|e| e.path.clone())
        });
        match path.and_then(|p| parse_session_file(&p).ok()) {
            Some(session) => {
                if args.dump_gui_v2_events {
                    print!(
                        "{}",
                        lpt3057_shared::gui_v2::dump_adapter_events_jsonl(&session)
                    );
                } else {
                    println!("{}", lpt3057_shared::gui_v2::canonical_rows_json(&session));
                }
                return;
            }
            None => {
                eprintln!("no readable session for GUI v2 adapter dump");
                std::process::exit(1);
            }
        }
    }
    if args.dump_events {
        let entries = fixture_entries(&args);
        let path = args.session.clone().or_else(|| {
            entries
                .iter()
                .find(|e| e.error.is_none())
                .map(|e| e.path.clone())
        });
        match path.and_then(|p| parse_session_file(&p).ok()) {
            Some(session) => {
                print!("{}", dump_events_jsonl(&session));
                return;
            }
            None => {
                eprintln!("no readable session for --events");
                std::process::exit(1);
            }
        }
    }
    if args.self_check {
        match run_self_check("rune", &fixture_dir) {
            Ok(line) => println!("{line}"),
            Err(e) => {
                eprintln!("self-check failed: {e}");
                std::process::exit(1);
            }
        }
        return;
    }

    let requested_scenario = args.scenario;
    let history = requested_scenario == Scenario::History;
    args.scenario = Scenario::Mixed;
    args.autoplay = true;
    let mut state = init_state(args);
    state.requested_scenario = requested_scenario;
    if history {
        state.controller.seek_fraction(1.0);
    }
    state.record_parity_action("open", "startup");
    let stream_hook = state.stream.clone();
    let metrics_hook = state.metrics.clone();
    let presented_hook = state.metrics.clone();
    let parity_frame_hook = state.parity.clone();
    let parity_presented_hook = state.parity.clone();
    let parity_stage_hook = state.parity.clone();
    let spec = AppSpec {
        poll: Some(poll),
        families: ("Segoe UI", "Consolas"),
        ..AppSpec::without_init("Pi Renderer Playground — Rune", (1480.0, 912.0), rune_view)
    };
    let app = App::new(spec)
        .with_state(state)
        .args(rest)
        .on_frame_encoded(move |frame: &FrameEncoded| {
            let now = Instant::now();
            let mut metrics = metrics_hook.borrow_mut();
            if frame.outcome() == rune::FrameOutcome::Drawn {
                stream_hook.borrow_mut().record(now);
                metrics.record_frame(now);
                metrics.on_frame_encoded(frame.seq(), frame.at());
                if let Some(stats) = frame.gpu_stats() {
                    metrics.record_gpu_ms(stats.gpu_us.map(|us| us as f64 / 1000.0));
                }
            }
            drop(metrics);
            if let Some(p) = &parity_frame_hook {
                let outcome = match frame.outcome() {
                    rune::FrameOutcome::Drawn => "drawn",
                    rune::FrameOutcome::Unchanged => "unchanged",
                    rune::FrameOutcome::Skipped => "skipped",
                    _ => "other",
                };
                let cache = frame
                    .cache_counts()
                    .map(|c| (c.memo_hits, c.memo_misses, c.paint_hits, c.paint_misses));
                let gpu_us = frame.gpu_stats().and_then(|g| g.gpu_us);
                let mut rec = p.borrow_mut();
                rec.frame_encoded(
                    frame.seq(),
                    outcome,
                    Some(frame.at()),
                    frame.started(),
                    frame.update_ms(),
                    frame.encode_ms(),
                    gpu_us,
                    frame.present_returned(),
                    frame.presents_at(),
                    frame.paint_passes(),
                    cache,
                );
                if frame.outcome() == rune::FrameOutcome::Drawn {
                    rec.open_first_frame(now, Some(frame.seq()));
                }
            }
        })
        .on_frame_presented(move |frame: &FramePresented| {
            presented_hook
                .borrow_mut()
                .on_frame_presented(frame.seq(), frame.presented_at());
            if let Some(p) = &parity_presented_hook {
                p.borrow_mut()
                    .presented(Instant::now(), frame.seq(), frame.presented_at());
            }
        })
        .on_frame_stage(move |event| {
            if let Some(p) = &parity_stage_hook {
                let begin = event.boundary() == StageBoundary::Begin;
                p.borrow_mut().stage_boundary(
                    "rune",
                    stage_name(event.stage()),
                    event.seq(),
                    begin,
                    event.at(),
                );
            }
        });
    app.run();
}

fn poll(s: &mut State, secs: f64, tx: &mut Tx) -> bool {
    let dt = match s.last_tick_secs {
        Some(last) => (secs - last).max(0.0),
        None => 0.0,
    };
    s.last_tick_secs = Some(secs);
    let before_pos = s.controller.player.position;
    let changed = s.controller.tick(dt);
    if changed {
        s.metrics.borrow_mut().record_content_change(Instant::now());
    }
    if s.controller.player.playing {
        tx.wake_after(Duration::from_millis(16));
    } else {
        tx.wake_after(Duration::from_millis(250));
    }
    let sample = secs - s.last_sample_secs >= 0.25;
    if sample {
        s.last_sample_secs = secs;
        if let Some(sampler) = s.sampler.as_mut() {
            if let Some((cpu, ram)) = sampler.sample() {
                s.metrics.borrow_mut().record_process(cpu, ram);
                if let Some(p) = &s.parity {
                    p.borrow_mut().process(Instant::now(), cpu, ram);
                }
            }
        }
    }
    let position_changed = s.controller.player.position != before_pos;
    if s.pending_scroll {
        tx.scroll_to_bottom_instant("transcript");
        s.pending_scroll = false;
    }
    if s.args.open_probe.is_some()
        && !s.open_probe_triggered
        && s.metrics.borrow().frame_count() > 0
    {
        s.open_probe_triggered = true;
        if let Some(path) = s.selected_path.clone() {
            s.reload_session(path);
            s.record_parity_action("open_probe", "script");
        }
    }
    if secs - s.last_progress_secs >= 0.1 {
        s.last_progress_secs = secs;
        if let Some(p) = &s.parity {
            let c = &s.controller;
            let rows = c.view().messages.len();
            p.borrow_mut().progress(
                Instant::now(),
                s.requested_scenario.key(),
                c.player.speed,
                c.player.playing,
                c.applied_tokens(),
                c.max_tokens(),
                c.progress(),
                rows,
            );
        }
    }
    changed || position_changed || sample
}

#[cfg(test)]
mod telemetry_tests {
    use super::*;

    #[test]
    fn sub_token_polls_do_not_create_frame_events() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures");
        let args = AppArgs {
            fixture_dir: Some(root.clone()),
            session: Some(root.join("long-transcript.jsonl")),
            scenario: Scenario::Streaming,
            speed: 10.0,
            ..AppArgs::default()
        };
        let mut state = init_state(args);
        let mut tx = Tx::default();
        assert!(state.controller.toggle_play());
        poll(&mut state, 0.0, &mut tx);
        poll(&mut state, 0.01, &mut tx);
        assert_eq!(state.controller.applied_tokens(), 0);
        let now = Instant::now();
        state.metrics.borrow_mut().on_frame_encoded(1, now);
        state.metrics.borrow_mut().on_frame_presented(1, Some(now));
        assert_eq!(state.metrics.borrow().event_to_paint_proxy_ms(), None);
        assert_eq!(state.metrics.borrow().event_to_display_ms(), None);

        poll(&mut state, 0.2, &mut tx);
        assert!(state.controller.applied_tokens() > 0);
        let encoded = Instant::now();
        state.metrics.borrow_mut().on_frame_encoded(2, encoded);
        state
            .metrics
            .borrow_mut()
            .on_frame_presented(2, Some(encoded));
        let metrics = state.metrics.borrow();
        assert!(metrics.event_to_paint_proxy_ms().is_some());
        assert!(metrics.event_to_display_ms().is_some());
    }
}

fn mono(size: f32) -> TextStyle {
    TextStyle::new(size, 400.0).mono()
}

fn label(value: impl Into<String>, size: f32, color: Color) -> El {
    text(value.into())
        .font(TextStyle::new(size, 400.0))
        .color(color)
}

fn button(title: &str, active: bool, action: fn(&mut State)) -> El {
    row()
        .px(9.0)
        .h(31.0)
        .center_y()
        .radius(6.0)
        .fill(if active { accent() } else { white() })
        .border(1.0, if active { accent() } else { line() })
        .hover_fill(if active {
            Color::srgb(0x315fc0)
        } else {
            Color::srgb(0xe9e6df)
        })
        .child(label(title, 14.0, if active { white() } else { ink() }))
        .on_press(move |s: &mut State, tx: &mut Tx| {
            action(s);
            tx.request_poll();
        })
}

fn controls(s: &State) -> El {
    let playing = s.controller.player.playing;
    let speed = s.controller.player.speed;
    let fraction = ((speed - 10.0) / 630.0).clamp(0.0, 1.0) as f32;
    let actions = row()
        .gap(6.0)
        .child(button(
            if playing { "Pause" } else { "Play" },
            playing,
            |s| {
                s.controller.toggle_play();
                s.last_tick_secs = None;
                let action = if s.controller.player.playing {
                    "play"
                } else {
                    "pause"
                };
                s.record_parity_action(action, "ui");
            },
        ))
        .child(button("Restart", false, State::restart))
        .child(button("Full history", false, |s| {
            s.controller.seek_fraction(1.0);
            s.pending_scroll = true;
            s.record_parity_action("full_history", "ui");
        }));
    let slider = row()
        .key("speed")
        .grow(1.0)
        .min_w(0.0)
        .h(20.0)
        .center_y()
        .child(el().grow(fraction).w(0.0).h(5.0).radius(3.0).fill(accent()))
        .child(el().w(14.0).h(14.0).radius(7.0).fill(accent()))
        .child(
            el().grow(1.0 - fraction)
                .w(0.0)
                .h(5.0)
                .radius(3.0)
                .fill(Color::srgb(0xd0cec8)),
        )
        .on_drag(|s: &mut State, d: &mut Drag, _: &mut Tx| {
            if matches!(d.phase, rune::Phase::Down | rune::Phase::Move) {
                let f = ((d.x - 7.0) / (d.w - 14.0).max(1.0)).clamp(0.0, 1.0);
                let previous = s.controller.player.speed;
                s.controller
                    .set_speed(10.0 + 10.0 * (63.0 * f as f64).round());
                if s.controller.player.speed != previous {
                    s.record_parity_action("speed", "ui");
                }
            }
        });
    col()
        .w_full()
        .px(16.0)
        .pt(12.0)
        .pb(20.0)
        .gap(8.0)
        .child(actions)
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(label("Speed", 14.0, muted()))
                .child(slider)
                .child(label(format!("{speed:.0} tok/s"), 14.0, ink())),
        )
}

fn heading(title: &str) -> El {
    row().px(16.0).pt(16.0).pb(8.0).child(
        text(title.to_owned())
            .font(TextStyle::new(11.0, 600.0))
            .color(muted()),
    )
}

fn stats(s: &State) -> El {
    let m = s.metrics.borrow();
    let mut samples: Vec<_> = s.stream.borrow().intervals.iter().rev().copied().collect();
    let total = samples.iter().sum::<f64>();
    let fps = (total > 0.0).then(|| format!("{:.0}", samples.len() as f64 * 1000.0 / total));
    let graph = row()
        .w_full()
        .h(32.0)
        .gap(1.0)
        .items_end()
        .children((0..60).rev().map(|i| {
            let h = (samples.get(i).copied().unwrap_or_default() * 1.6).clamp(1.0, 32.0);
            el().grow(1.0).h(h as f32).fill(Color::srgb(0x9fb6e6))
        }));
    samples.sort_by(f64::total_cmp);
    let n = samples.len();
    let frame = if n == 0 {
        None
    } else {
        Some(format!(
            "{:.1} / {:.1} ms",
            samples[n / 2],
            samples[n * 95 / 100]
        ))
    };
    let rows = [
        ("FPS", fps),
        ("Frame p50 / p95", frame),
        ("CPU", m.cpu_percent().map(|x| format!("{x:.0} %"))),
        ("RAM", m.ram_bytes().map(lpt3057_shared::model::human_bytes)),
        ("Session open", m.open_ms().map(|x| format!("{x:.0} ms"))),
        (
            "Streamed",
            Some(format!(
                "{} / {} tok",
                s.controller.applied_tokens(),
                s.controller.max_tokens()
            )),
        ),
    ];
    col()
        .w_full()
        .px(16.0)
        .pt(8.0)
        .pb(16.0)
        .gap(4.0)
        .child(graph)
        .child(el().h(2.0))
        .children(rows.into_iter().map(|(key, value)| {
            row()
                .w_full()
                .h(17.0)
                .justify_between()
                .child(label(key, 13.0, muted()))
                .child(label(value.unwrap_or_else(|| "—".into()), 13.0, ink()))
        }))
}

fn sidebar(s: &State) -> El {
    let entries = s.entries.iter().enumerate().map(|(idx, e)| {
        let selected = s.selected_path.as_ref() == Some(&e.path);
        let path = e.path.clone();
        let item = row()
            .key(format!("session-{idx}"))
            .w_full()
            .radius(6.0)
            .items_stretch();
        let item = if selected {
            item.fill(white()).child(el().w(3.0).fill(accent()))
        } else {
            item.hover_fill(Color::srgb(0xe9e6df))
        };
        item.child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .pl(if selected { 7.0 } else { 10.0 })
                .pr(10.0)
                .py(8.0)
                .gap(2.0)
                .child(
                    text(e.label.clone())
                        .font(TextStyle::new(14.0, 500.0))
                        .color(ink())
                        .w_full()
                        .truncate(),
                )
                .child(label(e.size_text(), 12.0, muted())),
        )
        .on_press(move |s: &mut State, tx: &mut Tx| {
            s.reload_session(path.clone());
            s.record_parity_action("open", "ui");
            s.last_tick_secs = None;
            tx.request_poll();
        })
    });
    col()
        .w_frac(0.2)
        .min_w(260.0)
        .h_full()
        .fill(Color::srgb(0xf3f1ec))
        .child(
            col().w_full().pt(16.0).px(16.0).child(
                row()
                    .w_full()
                    .h(42.0)
                    .px(12.0)
                    .center_y()
                    .radius(8.0)
                    .fill(white())
                    .border(1.0, line())
                    .child(text("Rune").font(TextStyle::new(15.0, 700.0)).color(ink())),
            ),
        )
        .child(heading("SESSIONS"))
        .child(
            col()
                .key("sessions")
                .grow(1.0)
                .min_h(0.0)
                .w_full()
                .scroll(ScrollSpec {
                    stick_bottom: false,
                })
                .child(col().w_full().px(8.0).gap(2.0).children(entries)),
        )
        .child(el().w_full().h(1.0).fill(line()))
        .child(controls(s))
        .child(heading("STATS"))
        .child(stats(s))
}
fn code_view(body: &str, diff: bool) -> El {
    let mut spans = Vec::new();
    if diff {
        let mut start = 0;
        for l in body.split_inclusive('\n') {
            let end = start + l.len();
            let color = match diff_line_kind(l) {
                DiffLineKind::Added => Color::srgb(0x2f7d32),
                DiffLineKind::Removed => Color::srgb(0xb3261e),
                _ => ink(),
            };
            spans.push(Span::new(start, end).color(color));
            start = end;
        }
    }
    col()
        .w_full()
        .px(12.0)
        .py(10.0)
        .radius(8.0)
        .fill(Color::srgb(0xf6f4ef))
        .child(
            rich(body.to_owned(), spans)
                .font(mono(12.5))
                .color(ink())
                .w_full()
                .wrap()
                .selectable(true),
        )
}

fn tool(name: &str, args: &str, body: Option<&str>) -> El {
    let mut card = col()
        .w_full()
        .radius(8.0)
        .border(1.0, line())
        .fill(white())
        .child(
            row()
                .w_full()
                .px(12.0)
                .py(7.0)
                .gap(8.0)
                .child(
                    text(name.to_owned())
                        .font(TextStyle::new(13.0, 600.0))
                        .color(ink()),
                )
                .child(
                    text(args.to_owned())
                        .font(mono(13.0))
                        .color(muted())
                        .grow(1.0)
                        .min_w(0.0)
                        .wrap()
                        .selectable(true),
                ),
        );
    if let Some(output) = body {
        card = card
            .child(el().w_full().h(1.0).fill(line()))
            .child(code_view(output, false));
    }
    card
}

fn transcript(s: &State) -> El {
    let view = s.controller.view();
    let row_count = view.messages.len();
    let mut chat = col()
        .w_full()
        .max_w(860.0)
        .px(32.0)
        .pt(32.0)
        .pb(120.0)
        .gap(10.0)
        .selection_group(true);
    for (row_index, message) in view.messages.iter().enumerate() {
        let role = message.role;
        let mut blocks = message.blocks.iter().peekable();
        let mut rows: Vec<El> = Vec::with_capacity(message.blocks.len());
        while let Some(block) = blocks.next() {
            let item = match block {
                ViewBlock::Markdown(parts) => col()
                    .w_full()
                    .gap(8.0)
                    .children(parts.iter().map(render_md_block)),
                ViewBlock::Reasoning(body) => row()
                    .w_full()
                    .gap(12.0)
                    .items_stretch()
                    .child(el().w(2.0).fill(line()))
                    .child(
                        rich(body.clone(), vec![Span::new(0, body.len()).italic()])
                            .font(TextStyle::new(14.0, 400.0))
                            .color(muted())
                            .wrap()
                            .grow(1.0)
                            .min_w(0.0)
                            .selectable(true),
                    ),
                ViewBlock::ToolCall { name, arguments } => {
                    let mut output = None;
                    if let Some(ViewBlock::ToolOutput {
                        name: other, text, ..
                    }) = blocks.peek().copied()
                    {
                        if name == other {
                            output = Some(text.as_str());
                            blocks.next();
                        }
                    }
                    let args =
                        serde_json::from_str::<serde_json::Value>(arguments).unwrap_or_default();
                    let key = if name == "bash" { "command" } else { "path" };
                    tool(name, args[key].as_str().unwrap_or_default(), output)
                }
                ViewBlock::ToolOutput { name, text, .. } => tool(name, "", Some(text)),
                ViewBlock::Diff(body) => code_view(body, true),
                ViewBlock::Image { mime } => label(format!("Image · {mime}"), 13.0, muted()),
            };
            let item = if role == lpt3057_shared::Role::User {
                row().w_full().child(el().w_frac(0.15)).child(
                    col()
                        .w_frac(0.85)
                        .px(14.0)
                        .py(10.0)
                        .radius(10.0)
                        .fill(Color::srgb(0xeef2fb))
                        .child(item),
                )
            } else {
                item
            };
            rows.push(if matches!(block, ViewBlock::Markdown(_)) {
                col().w_full().pb(10.0).child(item)
            } else {
                item
            });
        }
        let mut row_el = col().w_full().gap(10.0).children(rows);
        if let Some(p) = s.parity.clone() {
            row_el = row_el.on_intersection(Default::default(), move |_: &mut State, entry, tx| {
                if entry.is_intersecting {
                    p.borrow_mut()
                        .visible(Instant::now(), row_index, row_index + 1, row_count);
                }
                tx.live_only();
            });
        }
        chat = chat.child(row_el);
    }
    if s.controller.player.playing {
        chat = chat.child(el().w(7.0).h(15.0).fill(accent()));
    }
    let view_el = col()
        .key("transcript")
        .grow(1.0)
        .min_w(0.0)
        .h_full()
        .scroll(ScrollSpec { stick_bottom: true })
        .child(row().w_full().justify_center().child(chat));
    if let Some(p) = s.parity.clone() {
        view_el.on_scroll_offset(move |pos: rune::ScrollPos| {
            let source = match pos.source {
                ScrollSource::None => "none",
                ScrollSource::Direct => "direct",
                ScrollSource::Momentum => "momentum",
                ScrollSource::EdgeReturn => "edge_return",
                ScrollSource::Programmatic => "programmatic",
                _ => "other",
            };
            let at_bottom = (pos.offset[1] - pos.max[1]).abs() <= 0.5;
            p.borrow_mut().scroll(
                Instant::now(),
                pos.offset[1],
                pos.max[1],
                pos.viewport[1],
                pos.drawn[1],
                source,
                at_bottom,
            );
        })
    } else {
        view_el
    }
}

fn rune_view(s: &State, cx: &mut Cx<State>) -> El {
    let (win_w, win_h) = cx.window_size();
    let rows = s.controller.view().messages.len();
    if let Some(p) = &s.parity {
        let mut rec = p.borrow_mut();
        rec.meta_once(
            s.requested_scenario.key(),
            s.args.speed,
            s.controller.player.speed,
            s.controller.max_tokens(),
            rows,
            false,
            (win_w, win_h),
        );
        rec.set_rows(rows);
        rec.resize(Instant::now(), win_w, win_h);
    }
    s.stream
        .borrow_mut()
        .set_active(s.controller.player.playing);
    row()
        .w_full()
        .h_full()
        .fill(Color::srgb(0xfbfaf7))
        .child(sidebar(s))
        .child(el().w(1.0).h_full().fill(line()))
        .child(transcript(s))
}
fn render_md_block(block: &MdBlock) -> El {
    match block {
        MdBlock::Paragraph(spans) => rich_spans(spans, 14.0, 400.0),
        MdBlock::Heading { level, spans } => {
            let size = match level {
                1 => 21.0,
                2 => 17.0,
                3 => 15.0,
                _ => 14.0,
            };
            rich_spans(spans, size, 600.0)
        }
        MdBlock::CodeBlock { code, is_diff, .. } => code_view(code, *is_diff),
        MdBlock::List {
            ordered,
            start,
            items,
        } => {
            let rows = items.iter().enumerate().map(|(i, item)| {
                let marker = if *ordered {
                    format!("{}.", start + i as u64)
                } else {
                    "•".into()
                };
                row()
                    .key(format!("li-{i}"))
                    .w_full()
                    .gap(8.0)
                    .items_start()
                    .child(
                        text(marker)
                            .font(TextStyle::new(12.0, 500.0))
                            .color(muted()),
                    )
                    .child(rich_spans(item, 14.0, 400.0).grow(1.0).min_w(0.0))
            });
            col().w_full().gap(4.0).pl(8.0).children(rows)
        }
        MdBlock::Quote(spans) => row()
            .w_full()
            .gap(8.0)
            .items_stretch()
            .child(el().w(3.0).radius(2.0).fill(accent()))
            .child(
                rich_spans(spans, 14.0, 400.0)
                    .grow(1.0)
                    .min_w(0.0)
                    .color(muted()),
            ),
        MdBlock::Rule => el().w_full().h(1.0).fill(line()),
    }
}

fn rich_spans(spans: &[InlineSpan], size: f32, weight: f32) -> El {
    let mut content = String::new();
    let mut styled: Vec<Span> = Vec::new();
    for span in spans {
        let start = content.len();
        content.push_str(&span.text);
        let end = content.len();
        if end == start {
            continue;
        }
        let mut r = Span::new(start, end);
        let mut style = false;
        if span.bold {
            r = r.bold();
            style = true;
        }
        if span.italic {
            r = r.italic();
            style = true;
        }
        if span.strike {
            r = r.color(muted());
            style = true;
        }
        if span.code {
            r = r.mono().color(accent()).bg(Color::srgb(0xf6f4ef), 2.0);
            style = true;
        }
        if span.href.is_some() {
            r = r.color(accent()).underline(accent());
            style = true;
        }
        if style {
            styled.push(r);
        }
    }
    let el = rich(content, styled)
        .font(TextStyle::new(size, weight))
        .color(ink())
        .w_full()
        .selectable(true)
        .selection_color(accent());
    el
}
