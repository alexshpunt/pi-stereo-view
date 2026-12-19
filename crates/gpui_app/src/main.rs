use std::cell::RefCell;
use std::path::PathBuf;
use std::rc::Rc;
use std::time::{Duration, Instant};

use gpui::prelude::*;
use gpui::{
    App, AvailableSpace, Bounds, ClipboardItem, Context, DispatchPhase, Element, ElementId,
    FocusHandle, FontStyle, FontWeight, GlobalElementId, HitboxBehavior, Hsla, InspectorElementId,
    KeyDownEvent, LayoutId, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, PaintQuad,
    Pixels, Point, Render, ScrollDelta, ScrollEvent, ScrollHandle, SharedString, Size,
    StatefulInteractiveElement, StrikethroughStyle, Style, Styled, TextAlign, TextRun,
    UnderlineStyle, Window, WrappedLine, div, fill, font, point, px, relative, rgb, size,
};
use gpui_platform::application;
use lpt3057_shared::args::{AppArgs, parse_args};
use lpt3057_shared::markdown::{DiffLineKind, InlineSpan, MdBlock, diff_line_kind};
use lpt3057_shared::metrics::{FRAME_GRAPH_MS, MetricsState, ProcessSampler};
use lpt3057_shared::playback::{FollowState, Scenario};
use lpt3057_shared::replay::ReplayController;
use lpt3057_shared::session_list::{
    SessionEntry, default_fixture_dir, default_pi_sessions_dir, list_sessions,
};
use lpt3057_shared::view::{ViewBlock, ViewMessage};
use lpt3057_shared::{ParseError, Session, dump_events_jsonl, parse_session_file, run_self_check};

const ENGINE: &str = "GPUI";
const ACCENT: u32 = 0x3b6fd8;
const TEXT: u32 = 0x2b2a27;
const TEXT_DIM: u32 = 0x7d786f;
const BG: u32 = 0xfbfaf7;
const PANEL: u32 = 0xf3f1ec;
const CARD: u32 = 0xffffff;
const BORDER: u32 = 0xe4e0d8;
const GREEN: u32 = 0x2f7d32;
const RED: u32 = 0xb3261e;
const SEL_BG: u32 = 0xdbe7ff;
const USER_BUBBLE: u32 = 0xeef2fb;

fn col(hex: u32) -> Hsla {
    rgb(hex).into()
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SliderKind {
    Speed,
}

#[derive(Clone)]
struct Selection {
    id: usize,
    start: usize,
    end: usize,
    text: String,
}

struct SelectionStore {
    selection: Option<Selection>,
    dragging: bool,
    select_all: bool,
    all_text: String,
}

impl Default for SelectionStore {
    fn default() -> Self {
        Self {
            selection: None,
            dragging: false,
            select_all: false,
            all_text: String::new(),
        }
    }
}

fn hash_id(s: &str) -> usize {
    let mut hash = 0xcbf29ce484222325u64;
    for b in s.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash as usize
}

fn font_for(mono: bool, bold: bool, italic: bool) -> gpui::Font {
    let mut f = font(if mono { "Consolas" } else { "Segoe UI" });
    f.weight = FontWeight(if bold { 600.0 } else { 400.0 });
    if italic {
        f.style = FontStyle::Italic;
    }
    f
}

fn make_run(
    len: usize,
    mono: bool,
    bold: bool,
    italic: bool,
    color: Hsla,
    background: Option<Hsla>,
    underline: bool,
    strike: bool,
) -> TextRun {
    TextRun {
        len,
        font: font_for(mono, bold, italic),
        color,
        background_color: background,
        underline: underline.then(|| UnderlineStyle {
            thickness: px(1.0),
            color: Some(color),
            wavy: false,
        }),
        strikethrough: strike.then(|| StrikethroughStyle {
            thickness: px(1.0),
            color: Some(color),
        }),
    }
}

fn plain_rich(
    id: usize,
    text: String,
    mono: bool,
    font_size: f32,
    line_height: f32,
    color: u32,
    selection: Rc<RefCell<SelectionStore>>,
) -> RichText {
    let len = text.len();
    let run = make_run(len, mono, false, false, col(color), None, false, false);
    RichText {
        id,
        text: text.into(),
        runs: vec![run],
        font_size: px(font_size),
        line_height: px(line_height),
        selection,
    }
}

fn styled_runs(spans: &[InlineSpan], mono_base: bool, font_size: f32) -> (String, Vec<TextRun>) {
    let mut content = String::new();
    let mut runs = Vec::new();
    let _ = font_size;
    for span in spans {
        let start = content.len();
        content.push_str(&span.text);
        let len = content.len() - start;
        if len == 0 {
            continue;
        }
        let mono = mono_base || span.code;
        let color = if span.href.is_some() || span.code {
            col(ACCENT)
        } else if span.strike {
            col(TEXT_DIM)
        } else {
            col(TEXT)
        };
        let background = span.code.then(|| col(BORDER));
        runs.push(make_run(
            len,
            mono,
            span.bold,
            span.italic,
            color,
            background,
            span.href.is_some(),
            span.strike,
        ));
    }
    if runs.is_empty() {
        runs.push(make_run(
            0,
            mono_base,
            false,
            false,
            col(TEXT),
            None,
            false,
            false,
        ));
    }
    (content, runs)
}

fn rich_markdown(
    id: usize,
    spans: &[InlineSpan],
    mono_base: bool,
    font_size: f32,
    line_height: f32,
    selection: Rc<RefCell<SelectionStore>>,
    color_override: Option<u32>,
) -> RichText {
    let (content, mut runs) = styled_runs(spans, mono_base, font_size);
    if let Some(c) = color_override {
        for run in &mut runs {
            run.color = col(c);
        }
    }
    RichText {
        id,
        text: content.into(),
        runs,
        font_size: px(font_size),
        line_height: px(line_height),
        selection,
    }
}

struct LineRow {
    wrapped: WrappedLine,
    y: Pixels,
    base: usize,
}

struct ShapedDoc {
    lines: Vec<LineRow>,
    height: Pixels,
}

fn shape_doc(
    window: &mut Window,
    text: &SharedString,
    runs: &[TextRun],
    font_size: Pixels,
    line_height: Pixels,
    width: Pixels,
) -> Rc<ShapedDoc> {
    let wrap_width = width.max(px(1.0));
    let shaped =
        window
            .text_system()
            .shape_text(text.clone(), font_size, runs, Some(wrap_width), None);
    let wrapped_lines = match shaped {
        Ok(lines) => lines,
        Err(_) => {
            return Rc::new(ShapedDoc {
                lines: Vec::new(),
                height: line_height,
            });
        }
    };
    let full: &str = text.as_ref();
    let mut lines = Vec::new();
    let mut y = px(0.0);
    let mut cursor = 0usize;
    for wrapped in wrapped_lines {
        let wrapped_text = wrapped.text.clone();
        let line_text: &str = wrapped_text.as_ref();
        let line_len = line_text.len();
        let base = if line_text.is_empty() {
            cursor.min(full.len())
        } else {
            full[cursor.min(full.len())..]
                .find(line_text)
                .map(|i| cursor + i)
                .unwrap_or(cursor)
        };
        let advance = wrapped.size(line_height).height;
        lines.push(LineRow { wrapped, y, base });
        cursor = (base + line_len).min(full.len());
        if full[cursor..].starts_with('\n') {
            cursor += 1;
        }
        y = y + advance;
    }
    let height = y.max(line_height);
    Rc::new(ShapedDoc { lines, height })
}

fn index_at(
    doc: &ShapedDoc,
    bounds: Bounds<Pixels>,
    pos: Point<Pixels>,
    line_height: Pixels,
) -> Option<usize> {
    if doc.lines.is_empty() {
        return None;
    }
    let local_x = pos.x - bounds.left();
    let local_y = pos.y - bounds.top();
    for row in &doc.lines {
        let h = row.wrapped.size(line_height).height;
        if local_y < row.y {
            return Some(row.base);
        }
        if local_y <= row.y + h + px(0.5) {
            let local = point(local_x, local_y - row.y);
            let idx = match row.wrapped.closest_index_for_position(local, line_height) {
                Ok(index) | Err(index) => index,
            };
            return Some(row.base + idx);
        }
    }
    let last = doc.lines.last()?;
    Some(last.base + last.wrapped.len())
}

fn selection_quads(
    doc: &ShapedDoc,
    bounds: Bounds<Pixels>,
    line_height: Pixels,
    range: (usize, usize),
) -> Vec<Bounds<Pixels>> {
    let mut quads = Vec::new();
    let (sel_start, sel_end) = range;
    if sel_end <= sel_start {
        return quads;
    }
    for row in &doc.lines {
        let row_start = row.base;
        let row_len = row.wrapped.len();
        let row_end = row_start + row_len;
        if sel_end <= row_start || sel_start >= row_end {
            continue;
        }
        let local_start = sel_start.saturating_sub(row_start).min(row_len);
        let local_end = sel_end.saturating_sub(row_start).min(row_len);
        if local_end <= local_start {
            continue;
        }
        let Some(start) = row.wrapped.position_for_index(local_start, line_height) else {
            continue;
        };
        let Some(end) = row.wrapped.position_for_index(local_end, line_height) else {
            continue;
        };
        let start_line = (start.y / line_height).floor() as usize;
        let end_line = (end.y / line_height).floor() as usize;
        let total_lines = row.wrapped.wrap_boundaries().len() + 1;
        for line_idx in start_line..=end_line.min(total_lines.saturating_sub(1)) {
            let x0 = if line_idx == start_line {
                start.x
            } else {
                px(0.0)
            };
            let x1 = if line_idx == end_line {
                end.x
            } else {
                bounds.size.width
            };
            if x1 <= x0 {
                continue;
            }
            let y = bounds.top() + row.y + px(line_idx as f32 * line_height.as_f32());
            quads.push(Bounds::new(
                point(bounds.left() + x0, y + px(1.0)),
                size(x1 - x0, line_height - px(2.0)),
            ));
        }
    }
    quads
}

struct RichText {
    id: usize,
    text: SharedString,
    runs: Vec<TextRun>,
    font_size: Pixels,
    line_height: Pixels,
    selection: Rc<RefCell<SelectionStore>>,
}

impl Element for RichText {
    type RequestLayoutState = ();
    type PrepaintState = (Rc<ShapedDoc>, gpui::Hitbox);

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        window: &mut Window,
        _cx: &mut App,
    ) -> (LayoutId, Self::RequestLayoutState) {
        let mut style = Style::default();
        style.size.width = relative(1.0).into();
        let text = self.text.clone();
        let runs = self.runs.clone();
        let font_size = self.font_size;
        let line_height = self.line_height;
        let layout_id = window.request_measured_layout(
            style,
            move |known: Size<Option<Pixels>>,
                  available: Size<AvailableSpace>,
                  window: &mut Window,
                  _cx: &mut App| {
                let width = known
                    .width
                    .or(match available.width {
                        AvailableSpace::Definite(w) => Some(w),
                        _ => None,
                    })
                    .unwrap_or(px(600.0))
                    .max(px(1.0));
                let doc = shape_doc(window, &text, &runs, font_size, line_height, width);
                size(width, doc.height)
            },
        );
        (layout_id, ())
    }

    fn prepaint(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _request_layout: &mut Self::RequestLayoutState,
        window: &mut Window,
        _cx: &mut App,
    ) -> Self::PrepaintState {
        let doc = shape_doc(
            window,
            &self.text,
            &self.runs,
            self.font_size,
            self.line_height,
            bounds.size.width,
        );
        let hitbox = window.insert_hitbox(bounds, HitboxBehavior::Normal);
        (doc, hitbox)
    }

    fn paint(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _request_layout: &mut Self::RequestLayoutState,
        prepaint: &mut Self::PrepaintState,
        window: &mut Window,
        cx: &mut App,
    ) {
        let doc = prepaint.0.clone();
        let hitbox = prepaint.1.clone();
        let view_id = window.current_view();
        let selection = self.selection.clone();
        let id = self.id;
        let text = self.text.clone();
        let line_height = self.line_height;
        let doc_down = doc.clone();
        window.on_mouse_event(move |ev: &MouseDownEvent, phase, window, cx| {
            if phase != DispatchPhase::Bubble || !hitbox.is_hovered(window) {
                return;
            }
            let Some(index) = index_at(&doc_down, bounds, ev.position, line_height) else {
                return;
            };
            let mut store = selection.borrow_mut();
            store.select_all = false;
            store.dragging = true;
            store.selection = Some(Selection {
                id,
                start: index,
                end: index,
                text: String::new(),
            });
            drop(store);
            cx.notify(view_id);
        });
        let selection_move = self.selection.clone();
        let text_move = text.clone();
        let doc_move = doc.clone();
        window.on_mouse_event(move |ev: &MouseMoveEvent, phase, _window, cx| {
            if phase != DispatchPhase::Bubble || !ev.dragging() {
                return;
            }
            let mut store = selection_move.borrow_mut();
            if !store.dragging {
                return;
            }
            let Some(existing) = store.selection.as_ref() else {
                return;
            };
            if existing.id != id {
                return;
            }
            let Some(index) = index_at(&doc_move, bounds, ev.position, line_height) else {
                return;
            };
            let start = existing.start;
            let (lo, hi) = if start <= index {
                (start, index)
            } else {
                (index, start)
            };
            let safe_lo = clamp_boundary(&text_move, lo);
            let safe_hi = clamp_boundary(&text_move, hi);
            store.selection = Some(Selection {
                id,
                start: lo,
                end: hi,
                text: text_move[safe_lo..safe_hi].to_string(),
            });
            drop(store);
            cx.notify(view_id);
        });
        let selection_up = self.selection.clone();
        window.on_mouse_event(move |_ev: &MouseUpEvent, phase, _window, _cx| {
            if phase == DispatchPhase::Bubble {
                let mut store = selection_up.borrow_mut();
                if let Some(sel) = store.selection.as_ref() {
                    if sel.id == id {
                        store.dragging = false;
                    }
                }
            }
        });
        let range = {
            let store = self.selection.borrow();
            if store.select_all {
                Some((0usize, self.text.len()))
            } else if let Some(sel) = store.selection.as_ref() {
                if sel.id == self.id && sel.end > sel.start {
                    Some((sel.start.min(self.text.len()), sel.end.min(self.text.len())))
                } else {
                    None
                }
            } else {
                None
            }
        };
        if let Some(range) = range {
            for quad in selection_quads(&doc, bounds, self.line_height, range) {
                window.paint_quad(fill(quad, col(SEL_BG).opacity(0.55)) as PaintQuad);
            }
        }
        for row in &doc.lines {
            let origin = point(bounds.left(), bounds.top() + row.y);
            let _ = row.wrapped.paint_background(
                origin,
                self.line_height,
                TextAlign::Left,
                None,
                window,
                cx,
            );
            let _ = row
                .wrapped
                .paint(origin, self.line_height, TextAlign::Left, None, window, cx);
        }
    }
}

fn clamp_boundary(text: &str, mut index: usize) -> usize {
    index = index.min(text.len());
    while index > 0 && !text.is_char_boundary(index) {
        index -= 1;
    }
    index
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

#[derive(Default)]
struct StreamFrames {
    last: Option<Instant>,
    samples: std::collections::VecDeque<f64>,
}
impl StreamFrames {
    fn record(&mut self, now: Instant, playing: bool) {
        let prev = self.last;
        self.last = playing.then_some(now);
        if let (true, Some(last)) = (playing, prev) {
            self.samples
                .push_back(now.duration_since(last).as_secs_f64() * 1000.);
            if self.samples.len() > 60 {
                self.samples.pop_front();
            }
        }
    }
}
struct Playground {
    stream_frames: Rc<RefCell<StreamFrames>>,
    args: AppArgs,
    controller: ReplayController,
    metrics: Rc<RefCell<MetricsState>>,
    sampler: Option<ProcessSampler>,
    entries: Vec<SessionEntry>,
    selected_path: Option<PathBuf>,
    follow: FollowState,
    scroll: ScrollHandle,
    selection: Rc<RefCell<SelectionStore>>,
    focus_handle: FocusHandle,
    drag_slider: Option<SliderKind>,
    loop_active: bool,
    initial_scroll_done: bool,
    last_tick: Option<Instant>,
    last_sample: Instant,
    open_probe_triggered: bool,
}

fn fixture_entries(args: &AppArgs) -> Vec<SessionEntry> {
    let dir = args.fixture_dir.clone().unwrap_or_else(default_fixture_dir);
    let mut dirs = vec![dir];
    dirs.extend(args.sessions_dirs.iter().cloned());
    list_sessions(&dirs)
}

fn load_controller(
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
        None => Err(ParseError {
            line: None,
            message: "no session files found".into(),
        }),
    };
    match result {
        Ok(session) => {
            let mut controller = ReplayController::new(session, scenario);
            controller.set_speed(speed);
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

impl Playground {
    fn new(args: AppArgs, cx: &mut Context<Self>) -> Self {
        let mut dirs = args.sessions_dirs.clone();
        if dirs.is_empty() && args.session.is_none() {
            dirs.extend(default_pi_sessions_dir());
        }
        let mut entries = list_sessions(&dirs);
        entries.retain(|e| e.error.is_none() && e.message_count.is_some());
        entries.sort_by_key(|e| !e.label.contains("update-linear-finding-state-comments"));
        let history = args.scenario == Scenario::History;
        let open_started = Instant::now();
        let (mut controller, selected_path, error, _open_ms) = load_controller(
            args.session.as_ref(),
            &entries,
            Scenario::Streaming,
            args.speed.clamp(10., 640.),
        );
        if history {
            controller = ReplayController::new(controller.session.clone(), Scenario::Mixed);
            controller.set_speed(args.speed);
            controller.seek_fraction(1.);
        } else if !controller.player.playing {
            controller.toggle_play();
        }
        if error.is_none() {
            ensure_selected_entry(&mut entries, selected_path.as_ref(), &controller);
        }
        entries.sort_by_key(|e| Some(&e.path) != selected_path.as_ref());
        let mut metrics = MetricsState::new(false);
        metrics.set_open_probe_out(args.open_probe.clone());
        metrics.begin_open(open_started, controller.view().messages.len());
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_secs(1)).await;
                if this
                    .update(cx, |this, cx| {
                        this.sample_process(Instant::now());
                        cx.notify();
                    })
                    .is_err()
                {
                    break;
                }
            }
        })
        .detach();
        let mut playground = Self {
            stream_frames: Default::default(),
            selected_path: selected_path.or_else(|| args.session.clone()),
            args,
            controller,
            metrics: Rc::new(RefCell::new(metrics)),
            sampler: ProcessSampler::new(),
            entries,
            follow: FollowState::default(),

            scroll: ScrollHandle::new(),
            selection: Rc::new(RefCell::new(SelectionStore::default())),
            focus_handle: cx.focus_handle(),
            drag_slider: None,
            loop_active: false,
            initial_scroll_done: false,
            last_tick: None,
            last_sample: Instant::now(),
            open_probe_triggered: false,
        };
        if playground.controller.player.playing {
            playground.ensure_loop(cx);
        }
        playground
    }

    fn note_content_change(&mut self) {
        self.metrics
            .borrow_mut()
            .record_content_change(Instant::now());
    }

    fn sample_process(&mut self, now: Instant) {
        if now.duration_since(self.last_sample) >= Duration::from_millis(250) {
            self.last_sample = now;
            if let Some(sampler) = self.sampler.as_mut() {
                if let Some((cpu, ram)) = sampler.sample() {
                    self.metrics.borrow_mut().record_process(cpu, ram);
                }
            }
        }
    }

    fn reload_session(&mut self, path: PathBuf, cx: &mut Context<Self>) {
        let open_started = Instant::now();
        let (controller, chosen, error, _open_ms) = load_controller(
            Some(&path),
            &self.entries,
            Scenario::Streaming,
            self.controller.player.speed,
        );
        if error.is_some() {
            return;
        }
        self.controller = controller;
        self.selection = Default::default();
        self.toggle_play(cx);
        if let Some(chosen) = &chosen {
            self.args.session = Some(chosen.clone());
            ensure_selected_entry(&mut self.entries, Some(chosen), &self.controller);
        }
        self.selected_path = chosen;
        self.follow = FollowState::default();
        self.initial_scroll_done = false;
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
        self.scroll.scroll_to_bottom();
        cx.notify();
    }

    fn restart(&mut self, cx: &mut Context<Self>) {
        self.controller =
            ReplayController::new(self.controller.session.clone(), Scenario::Streaming);
        self.controller.set_speed(self.args.speed);
        self.follow.jump_to_latest();
        self.scroll.scroll_to_bottom();
        self.toggle_play(cx);
        cx.notify();
    }
    fn history(&mut self, cx: &mut Context<Self>) {
        self.controller = ReplayController::new(self.controller.session.clone(), Scenario::Mixed);
        self.controller.set_speed(self.args.speed);
        self.controller.seek_fraction(1.);
        self.controller.player.playing = false;
        self.follow.jump_to_latest();
        self.scroll.scroll_to_bottom();
        cx.notify();
    }
    fn toggle_play(&mut self, cx: &mut Context<Self>) {
        if !self.controller.player.playing
            && self.controller.player.max_tokens > 0
            && self.controller.player.position >= self.controller.player.max_tokens as f64
        {
            self.restart(cx);
            return;
        }
        if self.controller.toggle_play() {
            self.last_tick = Some(Instant::now());
            self.note_content_change();
            if self.controller.player.playing {
                self.ensure_loop(cx);
            }
            cx.notify();
        }
    }

    fn ensure_loop(&mut self, cx: &mut Context<Self>) {
        if self.loop_active {
            return;
        }
        self.loop_active = true;
        self.last_tick = Some(Instant::now());
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor()
                    .timer(Duration::from_millis(16))
                    .await;
                let keep = this
                    .update(cx, |this, cx| {
                        let now = Instant::now();
                        let dt = this
                            .last_tick
                            .map(|t| now.duration_since(t).as_secs_f64())
                            .unwrap_or(0.016);
                        this.last_tick = Some(now);
                        let changed = this.controller.tick(dt);
                        if changed {
                            this.note_content_change();
                            if this.follow.should_scroll_to_tail_after_update() {
                                this.scroll.scroll_to_bottom();
                            }
                            cx.notify();
                        }
                        this.sample_process(now);
                        let playing = this.controller.player.playing;
                        if !playing {
                            this.loop_active = false;
                            this.last_tick = None;
                        }
                        playing
                    })
                    .unwrap_or(false);
                if !keep {
                    break;
                }
            }
        })
        .detach();
    }

    fn apply_slider(&mut self, _kind: SliderKind, fraction: f32, cx: &mut Context<Self>) {
        let value = 10. + 10. * (63. * f64::from(fraction.clamp(0., 1.))).round();
        self.controller.set_speed(value);
        self.args.speed = value;
        cx.notify();
    }
    fn on_slider_down(&mut self, kind: SliderKind, fraction: f32, cx: &mut Context<Self>) {
        self.drag_slider = Some(kind);
        self.apply_slider(kind, fraction, cx);
    }

    fn on_slider_move(&mut self, kind: SliderKind, fraction: f32, cx: &mut Context<Self>) {
        if self.drag_slider == Some(kind) {
            self.apply_slider(kind, fraction, cx);
        }
    }

    fn on_slider_up(&mut self, kind: SliderKind, cx: &mut Context<Self>) {
        if self.drag_slider == Some(kind) {
            self.drag_slider = None;
            cx.notify();
        }
    }

    fn on_scroll(&mut self, event: &ScrollEvent, _window: &mut Window, cx: &mut Context<Self>) {
        let dy = match event.delta {
            ScrollDelta::Pixels(p) => p.y.as_f32(),
            ScrollDelta::Lines(p) => p.y * 20.0,
        };
        if dy > 0.5 {
            self.follow.on_user_scroll(10_000.0);
        } else {
            let max = self.scroll.max_offset().y.as_f32();
            let off = self.scroll.offset().y.as_f32();
            let distance = (max + off).max(0.0);
            self.follow.on_user_scroll(distance);
        }
        cx.notify();
    }

    fn on_key_down(&mut self, event: &KeyDownEvent, _window: &mut Window, cx: &mut Context<Self>) {
        let mods = event.keystroke.modifiers;
        let cmd = mods.control || mods.platform;
        if !cmd {
            return;
        }
        let key = event.keystroke.key.to_ascii_lowercase();
        if key == "a" {
            let mut store = self.selection.borrow_mut();
            store.select_all = true;
            store.selection = None;
            drop(store);
            cx.notify();
        } else if key == "c" {
            let store = self.selection.borrow();
            let text = if store.select_all {
                store.all_text.clone()
            } else {
                store
                    .selection
                    .as_ref()
                    .map(|s| s.text.clone())
                    .unwrap_or_default()
            };
            drop(store);
            if !text.is_empty() {
                cx.write_to_clipboard(ClipboardItem::new_string(text));
            }
        }
    }

    fn button(
        &self,
        cx: &mut Context<Self>,
        label: impl Into<String>,
        active: bool,
        handler: impl Fn(&mut Self, &mut Context<Self>) + 'static,
    ) -> gpui::AnyElement {
        let (bg, fg) = if active { (ACCENT, BG) } else { (CARD, TEXT) };
        div()
            .px(px(7.0))
            .py(px(3.0))
            .rounded(px(6.0))
            .hover(|s| s.border_color(rgb(0xc9c3b8)))
            .border_1()
            .border_color(rgb(if active { ACCENT } else { BORDER }))
            .bg(rgb(bg))
            .text_size(px(13.0))
            .line_height(px(22.))
            .text_color(rgb(fg))
            .cursor_pointer()
            .child(label.into())
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, _ev: &MouseDownEvent, _window, cx| handler(this, cx)),
            )
            .into_any_element()
    }

    fn slider(
        &self,
        cx: &mut Context<Self>,
        kind: SliderKind,
        fraction: f32,
        enabled: bool,
    ) -> gpui::AnyElement {
        let fraction = fraction.clamp(0.0, 1.0);
        let entity = cx.entity();
        let enabled_bg = rgb(ACCENT);
        let disabled_bg = rgb(0x4a5262);
        let track_bg = rgb(0x2a2f3a);
        let fill_color = if enabled { enabled_bg } else { disabled_bg };
        let prepaint = move |bounds: Bounds<Pixels>, window: &mut Window, _cx: &mut App| {
            window.insert_hitbox(bounds, HitboxBehavior::Normal)
        };
        let paint = move |bounds: Bounds<Pixels>,
                          hitbox: gpui::Hitbox,
                          window: &mut Window,
                          _cx: &mut App| {
            let e_down = entity.clone();
            let bounds_down = bounds;
            window.on_mouse_event(move |ev: &MouseDownEvent, phase, window, cx| {
                if phase == DispatchPhase::Bubble
                    && ev.button == MouseButton::Left
                    && hitbox.is_hovered(window)
                {
                    let f = ((ev.position.x - bounds_down.left()) / bounds_down.size.width)
                        .clamp(0.0, 1.0);
                    e_down.update(cx, |this, cx| this.on_slider_down(kind, f, cx));
                }
            });
            let e_move = entity.clone();
            window.on_mouse_event(move |ev: &MouseMoveEvent, phase, _window, cx| {
                if phase == DispatchPhase::Bubble && ev.dragging() {
                    let f = ((ev.position.x - bounds.left()) / bounds.size.width).clamp(0.0, 1.0);
                    e_move.update(cx, |this, cx| this.on_slider_move(kind, f, cx));
                }
            });
            let e_up = entity.clone();
            window.on_mouse_event(move |_ev: &MouseUpEvent, phase, _window, cx| {
                if phase == DispatchPhase::Bubble {
                    e_up.update(cx, |this, cx| this.on_slider_up(kind, cx));
                }
            });
            let track_top = bounds.top() + px(7.0);
            let track_h = px(4.0);
            let track = Bounds::new(
                point(bounds.left(), track_top),
                size(bounds.size.width, track_h),
            );
            window.paint_quad(fill(track, track_bg).corner_radii(px(5.0)));
            let fill_w = bounds.size.width * fraction.max(0.015);
            let fill_bounds = Bounds::new(point(bounds.left(), track_top), size(fill_w, track_h));
            window.paint_quad(fill(fill_bounds, fill_color).corner_radii(px(5.0)));
            window.paint_quad(
                fill(
                    Bounds::new(
                        point(bounds.left() + fill_w - px(6.), bounds.top() + px(2.)),
                        size(px(14.), px(14.)),
                    ),
                    rgb(ACCENT),
                )
                .corner_radii(px(7.)),
            );
        };
        div()
            .w_full()
            .h(px(18.0))
            .cursor_pointer()
            .child(gpui::canvas(prepaint, paint).w_full().h(px(18.0)))
            .into_any_element()
    }

    fn sidebar(&self, cx: &mut Context<Self>) -> gpui::AnyElement {
        let player = &self.controller.player;
        let rows = self.entries.iter().enumerate().map(|(i, e)| {
            let selected = Some(&e.path) == self.selected_path.as_ref();
            let path = e.path.clone();
            div()
                .id(("session", i))
                .cursor_pointer()
                .rounded(px(6.))
                .mb(px(2.))
                .px(px(8.))
                .py(px(8.))
                .border_l_2()
                .border_color(rgb(if selected { ACCENT } else { PANEL }))
                .bg(rgb(if selected { CARD } else { PANEL }))
                .hover(|s| s.bg(rgb(0xe9e6df)))
                .child(
                    div()
                        .truncate()
                        .font_weight(FontWeight(500.))
                        .child(e.label.clone()),
                )
                .child(
                    div()
                        .text_size(px(12.))
                        .text_color(rgb(TEXT_DIM))
                        .child(e.size_text()),
                )
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |this, _: &MouseDownEvent, _, cx| {
                        this.reload_session(path.clone(), cx)
                    }),
                )
        });
        let heading = |label: &'static str| {
            div()
                .mx(px(16.))
                .mt(px(16.))
                .mb(px(8.))
                .text_size(px(11.))
                .font_weight(FontWeight(600.))
                .text_color(rgb(TEXT_DIM))
                .child(label)
        };
        let m = self.metrics.borrow();
        let mut frames: Vec<_> = self
            .stream_frames
            .borrow()
            .samples
            .iter()
            .rev()
            .copied()
            .collect();
        let total = frames.iter().sum::<f64>();
        let fps = (total > 0.).then(|| 1000. * frames.len() as f64 / total);
        let bars = (0..60)
            .rev()
            .map(|i| {
                let ms = frames.get(i).copied().unwrap_or_default();
                div()
                    .flex_1()
                    .h(px((ms as f32 * 32. / FRAME_GRAPH_MS).clamp(1., 32.)))
                    .bg(rgb(0x9fb6e6))
            })
            .collect::<Vec<_>>();
        frames.sort_by(f64::total_cmp);
        let pct = |p: usize| {
            frames
                .get((frames.len() * p).div_ceil(100).saturating_sub(1))
                .copied()
        };
        let fmt = |v: Option<f64>, suffix: &str| {
            v.map_or_else(|| "—".into(), |x| format!("{x:.1}{suffix}"))
        };
        let stats = [
            ("FPS", fmt(fps, "")),
            (
                "Frame p50 / p95",
                format!("{} / {}", fmt(pct(50), ""), fmt(pct(95), " ms")),
            ),
            ("CPU", fmt(m.cpu_percent(), " %")),
            (
                "RAM",
                m.ram_bytes()
                    .map(lpt3057_shared::model::human_bytes)
                    .unwrap_or_else(|| "—".into()),
            ),
            ("Session open", fmt(m.open_ms(), " ms")),
            (
                "Streamed",
                format!("{} / {}", player.position as usize, player.max_tokens),
            ),
        ];
        div()
            .w(relative(0.2))
            .min_w(px(260.))
            .flex_none()
            .h_full()
            .bg(rgb(PANEL))
            .border_r_1()
            .border_color(rgb(BORDER))
            .flex()
            .flex_col()
            .text_size(px(14.))
            .line_height(px(19.))
            .child(
                div()
                    .mx(px(16.))
                    .mt(px(16.))
                    .px(px(12.))
                    .py(px(10.))
                    .rounded(px(8.))
                    .bg(rgb(CARD))
                    .border_1()
                    .border_color(rgb(BORDER))
                    .text_size(px(15.))
                    .font_weight(FontWeight(700.))
                    .child(ENGINE),
            )
            .child(heading("SESSIONS"))
            .child(
                div()
                    .id("sessions")
                    .flex_1()
                    .min_h(px(0.))
                    .px(px(8.))
                    .overflow_y_scroll()
                    .children(rows),
            )
            .child(
                div()
                    .border_t_1()
                    .border_color(rgb(BORDER))
                    .px(px(16.))
                    .py(px(12.))
                    .child(
                        div()
                            .flex()
                            .gap(px(6.))
                            .mb(px(8.))
                            .child(self.button(
                                cx,
                                if player.playing { "Pause" } else { "Play" },
                                true,
                                Self::toggle_play,
                            ))
                            .child(self.button(cx, "Restart", false, Self::restart))
                            .child(self.button(cx, "Full history", false, Self::history)),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(10.))
                            .child(div().text_color(rgb(TEXT_DIM)).child("Speed"))
                            .child(div().flex_1().child(self.slider(
                                cx,
                                SliderKind::Speed,
                                ((player.speed - 10.) / 630.) as f32,
                                true,
                            )))
                            .child(format!("{:.0} tok/s", player.speed)),
                    ),
            )
            .child(heading("STATS"))
            .child(
                div()
                    .px(px(16.))
                    .pb(px(16.))
                    .text_size(px(13.))
                    .flex()
                    .flex_col()
                    .gap(px(4.))
                    .child(
                        div()
                            .flex()
                            .items_end()
                            .gap(px(1.))
                            .h(px(32.))
                            .children(bars),
                    )
                    .children(stats.into_iter().map(|(label, value)| {
                        div()
                            .flex()
                            .justify_between()
                            .child(div().text_color(rgb(TEXT_DIM)).child(label))
                            .child(value)
                    })),
            )
            .into_any_element()
    }

    fn render_transcript(&mut self, cx: &mut Context<Self>) -> gpui::AnyElement {
        if !self.initial_scroll_done {
            self.initial_scroll_done = true;
            self.scroll.scroll_to_bottom();
        }
        let playing = self.controller.player.playing;
        let view = self.controller.view();
        let selection = &self.selection;
        selection.borrow_mut().all_text = transcript_plain_text(&view.messages);
        let mut transcript_children = Vec::new();
        let mut consumed = 0;
        for (index, message) in view.messages.iter().enumerate() {
            let mut children = Vec::new();
            let mut blocks = message.blocks.iter().enumerate().skip(consumed).peekable();
            consumed = 0;
            while let Some((i, block)) = blocks.next() {
                let id = hash_id(&format!("{}:{i}", message.id));
                match block {
                    ViewBlock::Markdown(md) => children.extend(
                        md.iter()
                            .enumerate()
                            .map(|(j, b)| render_md_block(b, id.wrapping_add(j), selection)),
                    ),
                    ViewBlock::Reasoning(t) => {
                        let mut rich =
                            plain_rich(id, t.clone(), false, 14., 22., TEXT_DIM, selection.clone());
                        rich.runs[0].font.style = FontStyle::Italic;
                        children.push(
                            div()
                                .w_full()
                                .border_l_2()
                                .border_color(rgb(BORDER))
                                .pl(px(12.))
                                .child(rich)
                                .into_any_element(),
                        );
                    }
                    ViewBlock::ToolCall { name, arguments } => {
                        let output = match blocks.peek() {
                            Some((_, ViewBlock::ToolOutput { name: n, text, .. })) if n == name => {
                                let body = text.clone();
                                blocks.next();
                                Some(body)
                            }
                            None => match view
                                .messages
                                .get(index + 1)
                                .and_then(|msg| msg.blocks.first())
                            {
                                Some(ViewBlock::ToolOutput { name: n, text, .. }) if n == name => {
                                    consumed = 1;
                                    Some(text.clone())
                                }
                                _ => None,
                            },
                            _ => None,
                        };
                        children.push(tool_card(id, name, arguments, output, selection));
                    }
                    ViewBlock::ToolOutput { name, text, .. } => {
                        children.push(tool_card(id, name, "", Some(text.clone()), selection))
                    }
                    ViewBlock::Diff(t) => children.push(render_diff(t, id, selection)),
                    ViewBlock::Image { mime } => children.push(
                        div()
                            .text_color(rgb(TEXT_DIM))
                            .child(format!("[image: {mime}]"))
                            .into_any_element(),
                    ),
                }
            }
            if children.is_empty() {
                continue;
            }
            let mut row = div().w_full().flex().flex_col().gap(px(10.));
            if message.role == lpt3057_shared::Role::User {
                row = row
                    .w(relative(0.85))
                    .ml(relative(0.15))
                    .bg(rgb(USER_BUBBLE))
                    .rounded(px(10.))
                    .px(px(14.))
                    .py(px(10.));
            }
            transcript_children.push(row.children(children).into_any_element());
        }
        if playing {
            transcript_children.push(
                div()
                    .w(px(7.))
                    .h(px(15.))
                    .bg(rgb(ACCENT))
                    .into_any_element(),
            );
        }
        div()
            .id("transcript")
            .h_full()
            .min_w(px(0.))
            .flex_1()
            .min_h(px(0.0))
            .overflow_y_scroll()
            .track_scroll(&self.scroll)
            .on_scroll(cx.listener(Self::on_scroll))
            .child(
                div().w_full().flex().justify_center().child(
                    div()
                        .w_full()
                        .max_w(px(860.0))
                        .flex()
                        .flex_col()
                        .gap(px(20.0))
                        .p(px(32.))
                        .pb(px(120.))
                        .children(transcript_children),
                ),
            )
            .into_any_element()
    }
}

fn tool_card(
    id: usize,
    name: &str,
    args: &str,
    body: Option<String>,
    selection: &Rc<RefCell<SelectionStore>>,
) -> gpui::AnyElement {
    let fields = serde_json::from_str::<serde_json::Value>(args).unwrap_or_default();
    let args = fields
        .get(if name == "bash" { "command" } else { "path" })
        .and_then(|v| v.as_str())
        .unwrap_or_default();
    let mut card = div()
        .w_full()
        .rounded(px(8.))
        .overflow_hidden()
        .bg(rgb(CARD))
        .border_1()
        .border_color(rgb(BORDER))
        .child(
            div()
                .px(px(12.))
                .py(px(7.))
                .flex()
                .gap(px(8.))
                .text_size(px(13.))
                .font_weight(FontWeight(600.))
                .child(name.to_owned())
                .child(div().flex_1().min_w(px(0.)).child(plain_rich(
                    id,
                    args.to_owned(),
                    true,
                    13.,
                    19.,
                    TEXT_DIM,
                    selection.clone(),
                ))),
        );
    if let Some(body) = body {
        card = card.child(
            div()
                .w_full()
                .border_t_1()
                .border_color(rgb(BORDER))
                .bg(rgb(0xf6f4ef))
                .px(px(12.))
                .py(px(10.))
                .child(plain_rich(
                    id.wrapping_add(1),
                    body,
                    true,
                    12.5,
                    19.,
                    TEXT,
                    selection.clone(),
                )),
        );
    }
    card.into_any_element()
}
fn transcript_plain_text(messages: &[ViewMessage]) -> String {
    let mut out = String::new();
    for msg in messages {
        out.push_str(msg.role.label());
        out.push('\n');
        for block in &msg.blocks {
            match block {
                ViewBlock::Markdown(blocks) => {
                    for md in blocks.iter() {
                        match md {
                            MdBlock::Paragraph(spans) | MdBlock::Quote(spans) => {
                                out.push_str(&lpt3057_shared::markdown::plain_text(spans));
                                out.push('\n');
                            }
                            MdBlock::Heading { spans, .. } => {
                                out.push_str(&lpt3057_shared::markdown::plain_text(spans));
                                out.push('\n');
                            }
                            MdBlock::CodeBlock { code, .. } => {
                                out.push_str(code);
                                out.push('\n');
                            }
                            MdBlock::List { items, .. } => {
                                for item in items {
                                    out.push_str(&lpt3057_shared::markdown::plain_text(item));
                                    out.push('\n');
                                }
                            }
                            MdBlock::Rule => out.push('\n'),
                        }
                    }
                }
                ViewBlock::Reasoning(text) | ViewBlock::Diff(text) => {
                    out.push_str(text);
                    out.push('\n');
                }
                ViewBlock::ToolCall { arguments, .. } => {
                    out.push_str(arguments);
                    out.push('\n');
                }
                ViewBlock::ToolOutput { text, .. } => {
                    out.push_str(text);
                    out.push('\n');
                }
                ViewBlock::Image { mime } => {
                    out.push_str(&format!("[image: {mime}]\n"));
                }
            }
        }
    }
    out
}

fn render_md_block(
    block: &MdBlock,
    id: usize,
    selection: &Rc<RefCell<SelectionStore>>,
) -> gpui::AnyElement {
    match block {
        MdBlock::Paragraph(spans) => div()
            .w_full()
            .child(rich_markdown(
                id,
                spans,
                false,
                14.0,
                22.0,
                selection.clone(),
                None,
            ))
            .into_any_element(),
        MdBlock::Heading { level, spans } => {
            let size = match level {
                1 => 21.0,
                2 => 17.0,
                3 => 15.0,
                _ => 14.0,
            };
            div()
                .w_full()
                .child(rich_markdown(
                    id,
                    spans,
                    false,
                    size,
                    size + 6.0,
                    selection.clone(),
                    None,
                ))
                .into_any_element()
        }
        MdBlock::CodeBlock {
            lang,
            code,
            is_diff,
        } => {
            if *is_diff {
                return render_diff(code, id, selection);
            }
            let mut children: Vec<gpui::AnyElement> = Vec::new();
            if !lang.is_empty() {
                children.push(
                    div()
                        .text_size(px(10.0))
                        .text_color(rgb(TEXT_DIM))
                        .child(lang.clone())
                        .into_any_element(),
                );
            }
            children.push(
                div()
                    .w_full()
                    .child(plain_rich(
                        id.wrapping_add(7),
                        code.trim_end().to_string(),
                        true,
                        12.5,
                        19.0,
                        TEXT,
                        selection.clone(),
                    ))
                    .into_any_element(),
            );
            div()
                .w_full()
                .flex()
                .flex_col()
                .gap(px(4.0))
                .px(px(10.0))
                .py(px(8.0))
                .rounded_md()
                .bg(rgb(CARD))
                .border_1()
                .border_color(rgb(BORDER))
                .children(children)
                .into_any_element()
        }
        MdBlock::List {
            ordered,
            start,
            items,
        } => {
            let rows = items
                .iter()
                .enumerate()
                .map(|(i, item)| {
                    let marker = if *ordered {
                        format!("{}.", start + i as u64)
                    } else {
                        "•".to_string()
                    };
                    div()
                        .w_full()
                        .flex()
                        .flex_row()
                        .items_start()
                        .gap(px(8.0))
                        .child(
                            div()
                                .text_size(px(12.0))
                                .text_color(rgb(TEXT_DIM))
                                .child(marker),
                        )
                        .child(div().flex_1().min_w(px(0.0)).child(rich_markdown(
                            id.wrapping_add(i * 17 + 3),
                            item,
                            false,
                            14.0,
                            22.0,
                            selection.clone(),
                            None,
                        )))
                        .into_any_element()
                })
                .collect::<Vec<_>>();
            div()
                .w_full()
                .flex()
                .flex_col()
                .gap(px(4.0))
                .pl(px(8.0))
                .children(rows)
                .into_any_element()
        }
        MdBlock::Quote(spans) => div()
            .w_full()
            .flex()
            .flex_row()
            .items_start()
            .gap(px(8.0))
            .child(div().w(px(3.0)).h(px(18.0)).rounded_md().bg(rgb(ACCENT)))
            .child(div().flex_1().min_w(px(0.0)).child(rich_markdown(
                id,
                spans,
                false,
                14.0,
                22.0,
                selection.clone(),
                Some(TEXT_DIM),
            )))
            .into_any_element(),
        MdBlock::Rule => div().w_full().h(px(1.0)).bg(rgb(BORDER)).into_any_element(),
    }
}

fn render_diff(
    text: &str,
    id_base: usize,
    selection: &Rc<RefCell<SelectionStore>>,
) -> gpui::AnyElement {
    let rows = text
        .lines()
        .enumerate()
        .map(|(i, line)| {
            let kind = diff_line_kind(line);
            let (fg, bg) = match kind {
                DiffLineKind::Added => (GREEN, Some(0xe9f5e9)),
                DiffLineKind::Removed => (RED, Some(0xfcecea)),
                DiffLineKind::Hunk => (ACCENT, None),
                DiffLineKind::Meta => (TEXT_DIM, None),
                DiffLineKind::Context => (TEXT, None),
            };
            let mut row = div()
                .w_full()
                .px(px(8.0))
                .py(px(1.0))
                .rounded_sm()
                .child(plain_rich(
                    id_base.wrapping_add(i * 13 + 11),
                    line.to_string(),
                    true,
                    12.5,
                    19.0,
                    fg,
                    selection.clone(),
                ));
            if let Some(bg) = bg {
                row = row.bg(rgb(bg));
            }
            row.into_any_element()
        })
        .collect::<Vec<_>>();
    div()
        .w_full()
        .flex()
        .flex_col()
        .gap(px(1.0))
        .px(px(10.0))
        .py(px(8.0))
        .rounded_md()
        .bg(rgb(CARD))
        .border_1()
        .border_color(rgb(BORDER))
        .children(rows)
        .into_any_element()
}

impl Render for Playground {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if self.args.open_probe.is_some()
            && !self.open_probe_triggered
            && self.metrics.borrow().frame_count() > 0
        {
            self.open_probe_triggered = true;
            if let Some(path) = self.selected_path.clone() {
                self.reload_session(path, cx);
            }
        }
        let metrics = self.metrics.clone();
        let stream_frames = self.stream_frames.clone();
        let playing = self.controller.player.playing;
        let controls = self.sidebar(cx);
        let transcript = self.render_transcript(cx);
        let focus = self.focus_handle.clone();
        div()
            .w_full()
            .h_full()
            .flex()
            .flex_row()
            .bg(rgb(BG))
            .text_color(rgb(TEXT))
            .font_family("Segoe UI")
            .track_focus(&self.focus_handle)
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |_this, _ev: &MouseDownEvent, window, cx| {
                    window.focus(&focus, cx);
                }),
            )
            .on_key_down(cx.listener(Self::on_key_down))
            .on_children_prepainted(move |_bounds, _window, _cx| {
                let now = Instant::now();
                let mut m = metrics.borrow_mut();
                stream_frames.borrow_mut().record(now, playing);
                m.record_frame(now);
                m.on_paint_callback(now);
            })
            .child(controls)
            .child(transcript)
    }
}

fn main() {
    let (args, _rest) = match parse_args(std::env::args().skip(1)) {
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
        match run_self_check("gpui", &fixture_dir) {
            Ok(line) => println!("{line}"),
            Err(e) => {
                eprintln!("self-check failed: {e}");
                std::process::exit(1);
            }
        }
        return;
    }

    application().run(move |cx: &mut App| {
        let args_for_window = args.clone();
        let bounds = Bounds::centered(None, size(px(1480.0), px(912.0)), cx);
        cx.open_window(
            gpui::WindowOptions {
                window_bounds: Some(gpui::WindowBounds::Windowed(bounds)),
                titlebar: Some(gpui::TitlebarOptions {
                    title: Some("Pi Renderer Playground — GPUI".into()),
                    ..Default::default()
                }),
                ..Default::default()
            },
            move |_window, cx| {
                let args = args_for_window.clone();
                cx.new(move |cx| Playground::new(args, cx))
            },
        )
        .detach_and_log_err(cx);
        cx.activate(true);
    });
}
