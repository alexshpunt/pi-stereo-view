use std::borrow::Cow;
use std::cell::{Cell, RefCell};
use std::io::Write;
use std::path::PathBuf;
use std::rc::Rc;
use std::time::{Duration, Instant, SystemTime};

use lpt3057_shared::args::{AppArgs, parse_args};
use lpt3057_shared::markdown::{InlineSpan, MdBlock};
use lpt3057_shared::metrics::{MetricsState, ProcessSampler};
use lpt3057_shared::model::Block;
use lpt3057_shared::parity::{self, ParityHandle};
use lpt3057_shared::playback::{MAX_SPEED, MIN_SPEED, Scenario};
use lpt3057_shared::replay::{ReplayController, ReplayDelta, TranscriptUpdate};
use lpt3057_shared::session_list::{SessionEntry, default_pi_sessions_dir, list_sessions};
use lpt3057_shared::{Session, parse_markdown, parse_session_file};
use rquickjs::{Array, Context, Ctx, Function, IntoJs, Object, Value as JsValue};
use rquickjs_jit::{JitConfig, JitRuntime, JitTierPolicy};
use rune::{
    App, AppSpec, Color, Cx, Drag, El, FrameEncoded, FramePresented, FrameStage, GrowthSpec,
    ScrollSource, ScrollSpec, Span, StageBoundary, TextStyle, Tx, col, el, memo, rich, row, text,
};
use serde_json::json;

const JIT_VIEW_NAMES: [&str; 6] = [
    "messageNode",
    "sidebar",
    "root",
    "reset",
    "delta",
    "setLive",
];

fn parse_jit_value(value: &str) -> Result<bool, String> {
    match value {
        "off" => Ok(false),
        "on" => Ok(true),
        _ => Err(format!("invalid --jit value: {value} (expected off|on)")),
    }
}

/// Consumes `--jit=off` / `--jit off` (and `--jit=on`) before shared argument
/// parsing, so Rune never sees the engine-only flag.
fn consume_jit_args() -> Result<(bool, Vec<String>), String> {
    let mut enabled = true;
    let mut rest = Vec::new();
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        if let Some(value) = arg.strip_prefix("--jit=") {
            enabled = parse_jit_value(value)?;
        } else if arg == "--jit" {
            let value = args.next().ok_or("--jit needs off|on")?;
            enabled = parse_jit_value(&value)?;
        } else {
            rest.push(arg);
        }
    }
    Ok((enabled, rest))
}

/// Matches Herdr's reference test-release JIT configuration: builder defaults
/// (release call=32, loop=56, Automatic, workers=1, queue=256, attempts=4);
/// debug builds keep their test workload on thresholds u32::MAX as Herdr does.
fn reference_jit_config() -> JitConfig {
    let builder = JitConfig::builder();
    #[cfg(debug_assertions)]
    let builder = builder.call_threshold(u32::MAX).loop_threshold(u32::MAX);
    builder.build().expect("valid reference JIT configuration")
}

fn build_jit_runtime(enabled: bool) -> Option<(JitRuntime, parity::JitMeta)> {
    if enabled {
        let config = reference_jit_config();
        let policy = match config.tier_policy() {
            JitTierPolicy::Automatic => "automatic",
            JitTierPolicy::BaselineOnly => "baseline_only",
            JitTierPolicy::Optimize => "optimize",
        };
        let runtime = JitRuntime::builder().config(config.clone()).build().ok()?;
        let meta = parity::JitMeta {
            enabled: true,
            call_threshold: config.call_threshold(),
            loop_threshold: config.loop_threshold(),
            tier_policy: policy,
            workers: config.workers() as u32,
            max_queue_len: config.max_queue_len() as u32,
            native_enabled: runtime.metrics().native_enabled(),
        };
        Some((runtime, meta))
    } else {
        let runtime = JitRuntime::builder().build_interpreter().ok()?;
        let meta = parity::JitMeta {
            enabled: false,
            call_threshold: 0,
            loop_threshold: 0,
            tier_policy: "interpreter",
            workers: 0,
            max_queue_len: 0,
            native_enabled: false,
        };
        Some((runtime, meta))
    }
}

#[derive(Default)]
struct StreamFrames {
    previous: Option<Instant>,
    intervals: std::collections::VecDeque<f64>,
    reload: Option<SystemTime>,
    reload_ms: Option<f64>,
}
impl StreamFrames {
    fn record(&mut self, now: Instant) {
        if let Some(t) = self.reload.take() {
            self.reload_ms = t.elapsed().ok().map(|d| d.as_secs_f64() * 1000.);
            eprintln!("JS reload to drawn ms: {:?}", self.reload_ms);
        }
        if let Some(last) = self.previous.replace(now) {
            let dt = now - last;
            if dt < Duration::from_millis(250) {
                if self.intervals.len() == 60 {
                    self.intervals.pop_front();
                }
                self.intervals.push_back(dt.as_secs_f64() * 1000.);
            }
        }
    }
}

fn js_inline_array<'js>(ctx: &Ctx<'js>, spans: &[InlineSpan]) -> rquickjs::Result<Array<'js>> {
    let arr = Array::new(ctx.clone())?;
    for (i, span) in spans.iter().enumerate() {
        let obj = Object::new(ctx.clone())?;
        obj.set("text", span.text.clone())?;
        obj.set("bold", span.bold)?;
        obj.set("italic", span.italic)?;
        obj.set("code", span.code)?;
        obj.set("strike", span.strike)?;
        match &span.href {
            Some(href) => obj.set("href", href.clone())?,
            None => obj.set("href", JsValue::new_null(ctx.clone()))?,
        }
        arr.set(i, obj.into_value())?;
    }
    Ok(arr)
}

fn js_md_block<'js>(ctx: &Ctx<'js>, block: &MdBlock) -> rquickjs::Result<JsValue<'js>> {
    match block {
        MdBlock::Rule => "Rule".into_js(ctx),
        MdBlock::Paragraph(spans) => {
            let obj = Object::new(ctx.clone())?;
            obj.set("Paragraph", js_inline_array(ctx, spans)?.into_value())?;
            Ok(obj.into_value())
        }
        MdBlock::Heading { level, spans } => {
            let inner = Object::new(ctx.clone())?;
            inner.set("level", *level)?;
            inner.set("spans", js_inline_array(ctx, spans)?.into_value())?;
            let obj = Object::new(ctx.clone())?;
            obj.set("Heading", inner.into_value())?;
            Ok(obj.into_value())
        }
        MdBlock::CodeBlock {
            lang,
            code,
            is_diff,
        } => {
            let inner = Object::new(ctx.clone())?;
            inner.set("lang", lang.clone())?;
            inner.set("code", code.clone())?;
            inner.set("is_diff", *is_diff)?;
            let obj = Object::new(ctx.clone())?;
            obj.set("CodeBlock", inner.into_value())?;
            Ok(obj.into_value())
        }
        MdBlock::List {
            ordered,
            start,
            items,
        } => {
            let inner = Object::new(ctx.clone())?;
            inner.set("ordered", *ordered)?;
            inner.set("start", *start)?;
            let arr = Array::new(ctx.clone())?;
            for (i, item) in items.iter().enumerate() {
                arr.set(i, js_inline_array(ctx, item)?.into_value())?;
            }
            inner.set("items", arr.into_value())?;
            let obj = Object::new(ctx.clone())?;
            obj.set("List", inner.into_value())?;
            Ok(obj.into_value())
        }
        MdBlock::Quote(spans) => {
            let obj = Object::new(ctx.clone())?;
            obj.set("Quote", js_inline_array(ctx, spans)?.into_value())?;
            Ok(obj.into_value())
        }
    }
}

fn host_parse_markdown<'js>(ctx: Ctx<'js>, text: String) -> rquickjs::Result<JsValue<'js>> {
    let arr = Array::new(ctx.clone())?;
    for (i, block) in parse_markdown(&text).iter().enumerate() {
        arr.set(i, js_md_block(&ctx, block)?)?;
    }
    Ok(arr.into_value())
}

fn js_block<'js>(
    ctx: &Ctx<'js>,
    block: &Block,
    source: Option<(usize, usize)>,
) -> rquickjs::Result<JsValue<'js>> {
    let obj = Object::new(ctx.clone())?;
    obj.set("k", block.kind().key())?;
    match block {
        Block::ToolCall { name, .. } => obj.set("name", name.as_str())?,
        Block::ToolOutput { name, is_error, .. } => {
            obj.set("name", name.as_str())?;
            obj.set("err", *is_error)?;
        }
        Block::Image { mime } => obj.set("mime", mime.as_str())?,
        _ => {}
    }
    if let Some((message, index)) = source {
        obj.set("messageIndex", message as f64)?;
        obj.set("blockIndex", index as f64)?;
        // Only these estimates use line counts. Markdown stays completely cold.
        let breaks = match block {
            Block::ToolOutput { .. } | Block::Diff(_) | Block::Reasoning(_) => {
                block.text().bytes().filter(|&b| b == b'\n').count()
            }
            _ => 0,
        };
        obj.set("lines", (breaks + 1) as f64)?;
    } else {
        obj.set("text", block.text())?;
    }
    Ok(obj.into_value())
}

fn js_message<'js>(
    ctx: &Ctx<'js>,
    message: &lpt3057_shared::model::Message,
    deferred: Option<usize>,
) -> rquickjs::Result<JsValue<'js>> {
    let obj = Object::new(ctx.clone())?;
    obj.set("id", message.id.clone())?;
    obj.set("role", message.role.key())?;
    let blocks = Array::new(ctx.clone())?;
    for (i, block) in message.blocks.iter().enumerate() {
        blocks.set(i, js_block(ctx, block, deferred.map(|m| (m, i)))?)?;
    }
    obj.set("blocks", blocks.into_value())?;
    Ok(obj.into_value())
}

fn js_prop<'js>(obj: &Object<'js>, key: &str) -> Option<JsValue<'js>> {
    match obj.get::<_, JsValue>(key) {
        Ok(value) if !value.is_null() && !value.is_undefined() => Some(value),
        _ => None,
    }
}

fn js_str(obj: &Object<'_>, key: &str) -> Option<String> {
    js_prop(obj, key).and_then(|value| value.as_string().and_then(|string| string.to_string().ok()))
}

fn value_f64(value: &JsValue<'_>) -> Option<f64> {
    value
        .as_number()
        .or_else(|| value.as_int().map(|n| n as f64))
}

fn js_f64(obj: &Object<'_>, key: &str) -> Option<f64> {
    js_prop(obj, key).and_then(|value| value_f64(&value))
}

fn js_bool(obj: &Object<'_>, key: &str) -> bool {
    js_prop(obj, key)
        .and_then(|value| value.as_bool())
        .unwrap_or(false)
}

fn color_of(value: &JsValue<'_>) -> Color {
    Color::srgb(value_f64(value).unwrap_or_default() as u32)
}

// Buffer spans until Rune gives us the frame sequence. Poll can precede
// redraw, so a sequence captured at the start of view would miss deltas.
#[derive(Clone, Default)]
struct Profile(Option<Rc<RefCell<FrameProfile>>>);

struct FrameProfile {
    spans: Vec<StageSpan>,
    rows: RowWork,
    latest_rows: usize,
    op_open: bool,
    op_full_history: bool,
    call_diag: bool,
    views: [parity::JitViewCount; 6],
    jit: parity::JitSnapshot,
}

impl FrameProfile {
    fn new(call_diag: bool) -> Self {
        Self {
            spans: Vec::new(),
            rows: RowWork::default(),
            latest_rows: 0,
            op_open: true,
            op_full_history: false,
            call_diag,
            views: [parity::JitViewCount::default(); 6],
            jit: parity::JitSnapshot::default(),
        }
    }

    fn op_for(&self, scope: &str) -> Option<&'static str> {
        if scope != "js" {
            return None;
        }
        if self.op_full_history {
            Some("full_history")
        } else if self.op_open {
            Some("open")
        } else {
            None
        }
    }
}

#[derive(Default)]
struct RowWork {
    requests: u64,
    native_builds: u64,
    js_builds: u64,
    js_hits: u64,
    hydrated_rows: u64,
    hydrated_blocks: u64,
    hydrated_bytes: u64,
    appended: u64,
}

struct StageSpan {
    scope: &'static str,
    stage: &'static str,
    op: Option<&'static str>,
    start: Instant,
    end: Instant,
}

impl Profile {
    fn count(&self, update: impl FnOnce(&mut RowWork)) {
        if let Some(frame) = &self.0 {
            update(&mut frame.borrow_mut().rows);
        }
    }

    fn start(&self) -> Option<Instant> {
        self.0.as_ref().map(|_| Instant::now())
    }

    fn mark(
        &self,
        start: Option<Instant>,
        scope: &'static str,
        stage: &'static str,
    ) -> Option<Instant> {
        let start = start?;
        let end = Instant::now();
        let mut frame = self.0.as_ref()?.borrow_mut();
        let op = frame.op_for(scope);
        let spans = &mut frame.spans;
        // Synchronous host callbacks finish before their caller. Keep the
        // original timestamps and emit only the gaps around nested work.
        let first = spans.partition_point(|span| span.end <= start);
        let mut cursor = start;
        for index in first..spans.len() {
            let child_start = spans[index].start;
            let child_end = spans[index].end;
            if cursor < child_start {
                spans.push(StageSpan {
                    scope,
                    stage,
                    op,
                    start: cursor,
                    end: child_start,
                });
            }
            cursor = child_end;
        }
        if cursor < end {
            spans.push(StageSpan {
                scope,
                stage,
                op,
                start: cursor,
                end,
            });
        }
        if first < spans.len().saturating_sub(1) {
            spans[first..].sort_unstable_by_key(|span| span.end);
        }
        Some(end)
    }

    fn call_diag_enabled(&self) -> bool {
        self.0
            .as_ref()
            .is_some_and(|frame| frame.borrow().call_diag)
    }

    fn record_view(&self, name: &'static str, native_entries: u64, acquisitions: u64) {
        if let Some(frame) = &self.0
            && let Some(index) = JIT_VIEW_NAMES
                .iter()
                .position(|candidate| *candidate == name)
        {
            let mut frame = frame.borrow_mut();
            let view = &mut frame.views[index];
            view.calls = view.calls.saturating_add(1);
            view.native_entries_delta = view.native_entries_delta.saturating_add(native_entries);
            view.native_acquisitions_delta =
                view.native_acquisitions_delta.saturating_add(acquisitions);
        }
    }

    fn set_rows(&self, rows: usize) {
        if let Some(frame) = &self.0 {
            frame.borrow_mut().latest_rows = rows;
        }
    }

    fn rows_ready(&self) -> bool {
        self.0
            .as_ref()
            .is_some_and(|frame| frame.borrow().latest_rows > 0)
    }

    fn begin_open(&self) {
        if let Some(frame) = &self.0 {
            let mut frame = frame.borrow_mut();
            frame.op_open = true;
            frame.latest_rows = 0;
        }
    }

    fn close_open_if_rows(&self) {
        if let Some(frame) = &self.0 {
            let mut frame = frame.borrow_mut();
            if frame.latest_rows > 0 {
                frame.op_open = false;
            }
        }
    }

    fn begin_full_history(&self) {
        if let Some(frame) = &self.0 {
            frame.borrow_mut().op_full_history = true;
        }
    }

    fn end_full_history(&self) {
        if let Some(frame) = &self.0 {
            frame.borrow_mut().op_full_history = false;
        }
    }

    fn update_jit(&self, jit: &JitRuntime) {
        if let Some(frame) = &self.0 {
            let metrics = jit.metrics();
            frame.borrow_mut().jit = parity::JitSnapshot {
                native_enabled: metrics.native_enabled(),
                installed: metrics.installed,
                tier2_entries: metrics.tier2_entries,
                native_entries: metrics.native_entries,
                native_acquisitions: metrics.native_acquisitions,
                osr_entries: metrics.osr_entries,
                queued: metrics.queued,
                compile_failures: metrics.compile_failures,
            };
        }
    }

    fn flush(&self, rec: &mut parity::ParityRecorder, seq: u64) {
        if let Some(frame) = &self.0 {
            let mut frame = frame.borrow_mut();
            let rows = std::mem::take(&mut frame.rows);
            let jit = frame.jit;
            let views: Vec<(&'static str, parity::JitViewCount)> = if frame.call_diag {
                JIT_VIEW_NAMES
                    .iter()
                    .zip(frame.views.iter())
                    .map(|(name, count)| (*name, *count))
                    .collect()
            } else {
                Vec::new()
            };
            rec.quickjs_frame(
                seq,
                rows.requests,
                rows.native_builds,
                rows.js_builds,
                rows.js_hits,
                rows.hydrated_rows,
                rows.hydrated_blocks,
                rows.hydrated_bytes,
                rows.appended,
                jit,
                &views,
            );
            if frame.call_diag {
                frame.views = [parity::JitViewCount::default(); 6];
            }
            for span in frame.spans.drain(..) {
                if let Some(op) = span.op {
                    rec.stage_span_op(span.scope, span.stage, op, None, span.start, span.end);
                } else {
                    rec.stage_span(span.scope, span.stage, Some(seq), span.start, span.end);
                }
            }
        }
    }
}

struct Script {
    profile: Profile,
    path: PathBuf,
    modified: SystemTime,
    // Context must drop before the JIT guard/runtime that owns its backend.
    context: Context,
    jit: JitRuntime,
    jit_meta: parity::JitMeta,
}

#[derive(Debug)]
struct LayoutMeta {
    keys: Vec<String>,
    versions: Vec<u64>,
    estimates: Vec<u64>,
    order_version: u64,
}

struct DeltaOutcome {
    appended: LayoutMeta,
    changed: Vec<(usize, u64, f32)>,
}

fn markdown_callback<'js>(ctx: Ctx<'js>, profile: Profile) -> rquickjs::Result<Function<'js>> {
    Function::new(ctx, move |ctx: Ctx<'js>, text: String| {
        let start = profile.start();
        let result = host_parse_markdown(ctx, text);
        profile.mark(start, "host", "markdown");
        result
    })
}

impl Script {
    fn load(path: PathBuf, profile: Profile, jit_enabled: bool) -> Option<Self> {
        let modified = path.metadata().ok()?.modified().ok()?;
        let source = std::fs::read_to_string(&path).ok()?;
        let (jit, jit_meta) = build_jit_runtime(jit_enabled)?;
        let context = Context::full(&jit).ok()?;
        let installed = context
            .with(|ctx| -> Option<()> {
                let parse = markdown_callback(ctx.clone(), profile.clone()).ok()?;
                ctx.globals().set("__parseMarkdown", parse).ok()?;
                let eval_start = profile.start();
                let eval_result = ctx.eval::<(), _>(source);
                profile.mark(eval_start, "js", "load");
                eval_result.ok()?;
                for name in [
                    "reset",
                    "delta",
                    "setLive",
                    "root",
                    "sidebar",
                    "messageNode",
                    "pendingBlocks",
                    "stats",
                ] {
                    ctx.globals().get::<_, Function>(name).ok()?;
                }
                Some(())
            })
            .is_some();
        if !installed {
            return None;
        }
        Some(Self {
            path,
            modified,
            profile,
            context,
            jit,
            jit_meta,
        })
    }

    fn poll_jit(&self) {
        if self.jit.has_jit() {
            self.jit.jit().poll();
        }
    }

    fn update_jit_snapshot(&self) {
        self.profile.update_jit(&self.jit);
    }

    fn begin_view_diag(&self) -> Option<(u64, u64)> {
        if !self.profile.call_diag_enabled() {
            return None;
        }
        let metrics = self.jit.metrics();
        Some((metrics.native_entries, metrics.native_acquisitions))
    }

    fn end_view_diag(&self, name: &'static str, before: Option<(u64, u64)>) {
        let Some((entries_before, acquisitions_before)) = before else {
            return;
        };
        let metrics = self.jit.metrics();
        self.profile.record_view(
            name,
            metrics.native_entries.saturating_sub(entries_before),
            metrics
                .native_acquisitions
                .saturating_sub(acquisitions_before),
        );
    }

    fn reset(&self, s: &State) -> Option<LayoutMeta> {
        let mut start = self.profile.start();
        let result = self.context.with(|ctx| {
            let payload = reset_payload(&ctx, s)?;
            let function: Function = ctx.globals().get("reset").ok()?;
            start = self.profile.mark(start, "bridge", "reset_in");
            let diag = self.begin_view_diag();
            let call_result = function.call((payload,));
            self.end_view_diag("reset", diag);
            let result: JsValue = call_result.ok()?;
            start = self.profile.mark(start, "js", "reset");
            parse_layout_replace(&result)
        });
        self.profile.mark(start, "bridge", "reset_out");
        result
    }

    fn apply_deltas(&self, deltas: &[ReplayDelta]) -> Option<DeltaOutcome> {
        let mut start = self.profile.start();
        let result = self.context.with(|ctx| {
            let updates = Array::new(ctx.clone()).ok()?;
            for (i, delta) in deltas.iter().enumerate() {
                let obj = Object::new(ctx.clone()).ok()?;
                match delta {
                    ReplayDelta::MessageAdded { id, role } => {
                        obj.set("kind", "message").ok()?;
                        obj.set("id", id.clone()).ok()?;
                        obj.set("role", role.clone()).ok()?;
                    }
                    ReplayDelta::BlockAdded {
                        id,
                        block_index,
                        block,
                    } => {
                        obj.set("kind", "block").ok()?;
                        obj.set("id", id.clone()).ok()?;
                        obj.set("block_index", *block_index as f64).ok()?;
                        obj.set("block", js_block(&ctx, block, None).ok()?).ok()?;
                    }
                    ReplayDelta::TokenAppended {
                        id,
                        block_index,
                        text,
                    } => {
                        obj.set("kind", "token").ok()?;
                        obj.set("id", id.clone()).ok()?;
                        obj.set("block_index", *block_index as f64).ok()?;
                        obj.set("text", text.clone()).ok()?;
                    }
                }
                updates.set(i, obj.into_value()).ok()?;
            }
            let function: Function = ctx.globals().get("delta").ok()?;
            start = self.profile.mark(start, "bridge", "delta_in");
            let diag = self.begin_view_diag();
            let call_result = function.call((updates.into_value(),));
            self.end_view_diag("delta", diag);
            let result: JsValue = call_result.ok()?;
            start = self.profile.mark(start, "js", "delta");
            let obj = result.as_object()?;
            let appended = parse_layout_replace(&result)?;
            let changed_val = js_prop(obj, "changed")?;
            let arr = changed_val.as_array()?;
            let mut changed = Vec::with_capacity(arr.len());
            for i in 0..arr.len() {
                let pair_val: JsValue = arr.get(i).ok()?;
                let pair = pair_val.as_array()?;
                let idx_val: JsValue = pair.get(0).ok()?;
                let ver_val: JsValue = pair.get(1).ok()?;
                let estimate: JsValue = pair.get(2).ok()?;
                changed.push((
                    value_f64(&idx_val).unwrap_or_default() as usize,
                    value_f64(&ver_val).unwrap_or_default() as u64,
                    value_f64(&estimate)? as f32,
                ));
            }
            Some(DeltaOutcome { appended, changed })
        });
        self.profile.mark(start, "bridge", "delta_out");
        result
    }

    fn set_live(&self, s: &State) -> bool {
        let mut start = self.profile.start();
        let result = self
            .context
            .with(|ctx| -> Option<()> {
                let obj = Object::new(ctx.clone()).ok()?;
                add_live_fields(&ctx, &obj, s).ok()?;
                let function: Function = ctx.globals().get("setLive").ok()?;
                start = self.profile.mark(start, "bridge", "setLive_in");
                let diag = self.begin_view_diag();
                let call_result = function.call::<_, ()>((obj.into_value(),));
                self.end_view_diag("setLive", diag);
                call_result.ok()?;
                start = self.profile.mark(start, "js", "setLive");
                Some(())
            })
            .is_some();
        self.profile.mark(start, "bridge", "setLive_out");
        result
    }

    fn sidebar_node(&self) -> Option<El> {
        let mut start = self.profile.start();
        let result = self.context.with(|ctx| {
            let function: Function = ctx.globals().get("sidebar").ok()?;
            start = self.profile.mark(start, "bridge", "sidebar_in");
            let diag = self.begin_view_diag();
            let call_result = function.call(());
            self.end_view_diag("sidebar", diag);
            let value: JsValue = call_result.ok()?;
            start = self.profile.mark(start, "js", "sidebar");
            let mut none = None;
            build_node(&ctx, value, None, &mut none)
        });
        self.profile.mark(start, "bridge", "sidebar_out");
        result
    }

    fn message_node(&self, index: usize, controller: &ReplayController) -> Option<El> {
        let mut start = self.profile.start();
        let result = self.context.with(|ctx| {
            if controller.applied_tokens() == controller.max_tokens() {
                let pending: Function = ctx.globals().get("pendingBlocks").ok()?;
                start = self.profile.mark(start, "bridge", "pendingBlocks_in");
                let blocks: Array = pending.call((index as f64,)).ok()?;
                start = self.profile.mark(start, "js", "pendingBlocks");
                let mut bytes = 0;
                for i in 0..blocks.len() {
                    let target: Object = blocks.get(i).ok()?;
                    let mi: usize = target.get("messageIndex").ok()?;
                    let bi: usize = target.get("blockIndex").ok()?;
                    let block = controller.visible_messages().get(mi)?.blocks.get(bi)?;
                    target.set("text", block.text()).ok()?;
                    bytes += block.text().len() as u64;
                }
                if blocks.len() > 0 {
                    start = self.profile.mark(start, "bridge", "hydrate");
                    self.profile.count(|rows| {
                        rows.hydrated_rows += 1;
                        rows.hydrated_blocks += blocks.len() as u64;
                        rows.hydrated_bytes += bytes;
                    });
                }
            }
            let function: Function = ctx.globals().get("messageNode").ok()?;
            start = self.profile.mark(start, "bridge", "messageNode_in");
            let diag = self.begin_view_diag();
            let call_result = function.call((index as f64,));
            self.end_view_diag("messageNode", diag);
            let value: JsValue = match call_result {
                Ok(value) => value,
                Err(error) => {
                    let ex = ctx.catch();
                    let message = ex
                        .as_string()
                        .and_then(|s| s.to_string().ok())
                        .or_else(|| {
                            ex.as_object()
                                .and_then(|o| o.get::<_, String>("message").ok())
                        })
                        .unwrap_or_default();
                    let stack = ex
                        .as_object()
                        .and_then(|o| o.get::<_, String>("stack").ok())
                        .unwrap_or_default();
                    eprintln!(
                        "quickjs messageNode({index}) JS error: {error:?}: {message} stack={stack}"
                    );
                    return None;
                }
            };
            start = self.profile.mark(start, "js", "messageNode");
            if value.is_null() || value.is_undefined() {
                eprintln!("quickjs messageNode({index}) returned null/undefined");
                return None;
            }
            self.profile.count(|rows| {
                if value
                    .as_object()
                    .is_some_and(|obj| js_bool(obj, "cacheHit"))
                {
                    rows.js_hits += 1;
                } else {
                    rows.js_builds += 1;
                }
            });
            let mut none = None;
            let built = build_node(&ctx, value, None, &mut none);
            if built.is_none() {
                eprintln!("quickjs messageNode({index}) native conversion failed");
            }
            built
        });
        self.profile.mark(start, "bridge", "messageNode_out");
        result
    }

    fn root_el(&self, s: &State, sidebar_el: El) -> Option<El> {
        let mut start = self.profile.start();
        let result = self.context.with(|ctx| {
            let function: Function = ctx.globals().get("root").ok()?;
            start = self.profile.mark(start, "bridge", "root_in");
            let diag = self.begin_view_diag();
            let call_result = function.call(());
            self.end_view_diag("root", diag);
            let value: JsValue = call_result.ok()?;
            start = self.profile.mark(start, "js", "root");
            let mut sidebar = Some(sidebar_el);
            build_node(&ctx, value, Some(s), &mut sidebar)
        });
        self.profile.mark(start, "bridge", "root_out");
        result
    }

    fn verify(&self, s: &State) -> bool {
        if self.sidebar_node().is_none() || self.root_el(s, el()).is_none() {
            return false;
        }
        // Validate the candidate's row and deferred-block protocol before
        // swapping contexts, without touching the old script's row cache.
        let (start, end) = s.visible_range;
        (start..end.min(s.rows.len())).all(|i| self.message_node(i, &s.controller).is_some())
    }

    fn stats(&self) -> Option<(u64, u64)> {
        self.context.with(|ctx| {
            let function: Function = ctx.globals().get("stats").ok()?;
            let value: JsValue = function.call(()).ok()?;
            let obj = value.as_object()?;
            Some((
                js_f64(obj, "jsBuilds").unwrap_or_default() as u64,
                js_f64(obj, "jsCacheHits").unwrap_or_default() as u64,
            ))
        })
    }
}

fn array_strings<'js>(obj: &Object<'js>, key: &str) -> Option<Vec<String>> {
    let value = js_prop(obj, key)?;
    let arr = value.as_array()?;
    let mut out = Vec::with_capacity(arr.len());
    for i in 0..arr.len() {
        let item: JsValue = arr.get(i).ok()?;
        out.push(item.as_string()?.to_string().ok()?);
    }
    Some(out)
}

fn array_u64s<'js>(obj: &Object<'js>, key: &str) -> Option<Vec<u64>> {
    let value = js_prop(obj, key)?;
    let arr = value.as_array()?;
    let mut out = Vec::with_capacity(arr.len());
    for i in 0..arr.len() {
        let item: JsValue = arr.get(i).ok()?;
        out.push(value_f64(&item)? as u64);
    }
    Some(out)
}

fn parse_layout_replace(value: &JsValue<'_>) -> Option<LayoutMeta> {
    let obj = value.as_object()?;
    let keys = array_strings(obj, "keys")?;
    let versions = array_u64s(obj, "versions")?;
    let estimates = array_u64s(obj, "estimates")?;
    if keys.len() != versions.len() || keys.len() != estimates.len() {
        return None;
    }
    Some(LayoutMeta {
        keys,
        versions,
        estimates,
        order_version: js_f64(obj, "order_version").unwrap_or_default() as u64,
    })
}

fn add_live_fields<'js>(ctx: &Ctx<'js>, obj: &Object<'js>, s: &State) -> rquickjs::Result<()> {
    obj.set("playing", s.controller.player.playing)?;
    let speed = s.controller.player.speed;
    obj.set("speed", speed)?;
    obj.set(
        "speedFraction",
        (speed - MIN_SPEED) / (MAX_SPEED - MIN_SPEED),
    )?;
    obj.set("tokens", s.controller.applied_tokens())?;
    obj.set("max", s.controller.max_tokens())?;
    let frames = Array::new(ctx.clone())?;
    {
        let stream = s.stream.borrow();
        for (i, interval) in stream.intervals.iter().enumerate() {
            frames.set(i, *interval)?;
        }
    }
    obj.set("frames", frames.into_value())?;
    let metrics = s.metrics.borrow();
    match metrics.cpu_percent() {
        Some(cpu) => obj.set("cpu", cpu)?,
        None => obj.set("cpu", JsValue::new_null(ctx.clone()))?,
    }
    match metrics.ram_bytes().map(lpt3057_shared::model::human_bytes) {
        Some(ram) => obj.set("ram", ram)?,
        None => obj.set("ram", JsValue::new_null(ctx.clone()))?,
    }
    match metrics.open_ms() {
        Some(open) => obj.set("open", open)?,
        None => obj.set("open", JsValue::new_null(ctx.clone()))?,
    }
    drop(metrics);
    match s.stream.borrow().reload_ms {
        Some(reload) => obj.set("reload", reload)?,
        None => obj.set("reload", JsValue::new_null(ctx.clone()))?,
    }
    obj.set("error", s.load_error.is_some())?;
    Ok(())
}

fn reset_payload<'js>(ctx: &Ctx<'js>, s: &State) -> Option<JsValue<'js>> {
    let obj = Object::new(ctx.clone()).ok()?;
    let entries = Array::new(ctx.clone()).ok()?;
    for (i, entry) in s.entries.iter().enumerate() {
        let row = Array::new(ctx.clone()).ok()?;
        row.set(0, entry.label.clone()).ok()?;
        row.set(1, entry.size_text()).ok()?;
        row.set(2, Some(&entry.path) == s.selected_path.as_ref())
            .ok()?;
        entries.set(i, row.into_value()).ok()?;
    }
    obj.set("entries", entries.into_value()).ok()?;
    let messages = Array::new(ctx.clone()).ok()?;
    let defer =
        !s.controller.player.playing && s.controller.applied_tokens() == s.controller.max_tokens();
    for (i, message) in s.controller.visible_messages().iter().enumerate() {
        messages
            .set(i, js_message(ctx, message, defer.then_some(i)).ok()?)
            .ok()?;
    }
    obj.set("messages", messages.into_value()).ok()?;
    add_live_fields(ctx, &obj, s).ok()?;
    Some(obj.into_value())
}

fn text_node(obj: &Object<'_>) -> Option<El> {
    let mut style = TextStyle::new(
        js_f64(obj, "size").unwrap_or(14.) as f32,
        js_f64(obj, "weight").unwrap_or(400.) as f32,
    );
    if js_bool(obj, "mono") {
        style = style.mono();
    }
    let t = if let Some(parts_val) = js_prop(obj, "parts") {
        let parts = parts_val.as_array()?;
        let mut body = String::new();
        let mut spans = Vec::new();
        for i in 0..parts.len() {
            let part_val: JsValue = parts.get(i).ok()?;
            let part = part_val.as_object()?;
            let text_value = js_str(part, "text").unwrap_or_default();
            let start = body.len();
            body.push_str(&text_value);
            if start == body.len() {
                continue;
            }
            // An unstyled range is already covered by the element font and
            // color. Even one empty override disables Rune's plain text path
            // for the whole growing paragraph.
            let bold = js_bool(part, "bold");
            let italic = js_bool(part, "italic");
            let mono = js_bool(part, "mono");
            let underline = js_bool(part, "underline");
            let color = js_prop(part, "color");
            let background = js_prop(part, "bg");
            if !bold && !italic && !mono && !underline && color.is_none() && background.is_none() {
                continue;
            }
            let mut span = Span::new(start, body.len());
            if bold {
                span = span.bold();
            }
            if italic {
                span = span.italic();
            }
            if mono {
                span = span.mono();
            }
            if underline {
                span = span.underline(
                    color
                        .as_ref()
                        .map(color_of)
                        .unwrap_or_else(|| Color::srgb(0)),
                );
            }
            if let Some(c) = color {
                span = span.color(color_of(&c));
            }
            if let Some(bg) = background {
                span = span.bg(color_of(&bg), 2.);
            }
            spans.push(span);
        }
        rich(body, spans).selectable(true)
    } else {
        text(js_str(obj, "value").unwrap_or_default())
    };
    let mut t = t;
    if js_bool(obj, "wrap") {
        t = t.wrap();
    }
    if js_bool(obj, "truncate") {
        t = t.truncate();
    }
    let color = js_prop(obj, "color")
        .map(|v| color_of(&v))
        .unwrap_or_else(|| Color::srgb(0));
    Some(t.font(style).color(color))
}

fn build_node<'js>(
    ctx: &Ctx<'js>,
    value: JsValue<'js>,
    state: Option<&State>,
    sidebar: &mut Option<El>,
) -> Option<El> {
    let obj = value.as_object()?;
    let kind = js_str(obj, "type").unwrap_or_default();
    if kind == "slot" {
        if js_str(obj, "name").as_deref() == Some("sidebar") {
            return Some(sidebar.take().unwrap_or_else(el));
        }
        return Some(el());
    }
    let mut virtual_spec: Option<(f32, f32, f32)> = None;
    let mut e = match kind.as_str() {
        "row" => row(),
        "col" => col(),
        "text" => text_node(obj)?,
        "virtual" => {
            virtual_spec = Some((
                js_f64(obj, "estimate").unwrap_or(120.) as f32,
                js_f64(obj, "overscan").unwrap_or(0.5) as f32,
                js_f64(obj, "edge").unwrap_or(0.25) as f32,
            ));
            col()
        }
        _ => el(),
    };
    macro_rules! number {
        ($($k:ident),*) => {
            $(if let Some(x) = js_f64(obj, stringify!($k)) { e = e.$k(x as f32); })*
        };
    }
    macro_rules! flag {
        ($($k:ident),*) => {
            $(if js_bool(obj, stringify!($k)) { e = e.$k(); })*
        };
    }
    number!(
        w, h, px, py, pt, pb, pl, pr, gap, radius, w_frac, min_w, min_h, max_w, grow
    );
    flag!(
        w_full,
        h_full,
        center_y,
        items_stretch,
        items_end,
        justify_between,
        justify_center
    );
    if js_bool(obj, "selection") {
        e = e.selection_group(true);
    }
    if let Some(key) = js_str(obj, "key") {
        e = e.key(key);
    }
    if let Some(stick_bottom) = js_prop(obj, "scroll").and_then(|v| v.as_bool()) {
        e = e.scroll(ScrollSpec { stick_bottom });
        if stick_bottom && let Some(p) = state.and_then(|s| s.parity.clone()) {
            e = e.on_scroll_offset(move |pos: rune::ScrollPos| {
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
            });
        }
    }
    if let Some(fill) = js_prop(obj, "fill") {
        e = e.fill(color_of(&fill));
    }
    if let Some(hover) = js_prop(obj, "hover") {
        e = e.hover_fill(color_of(&hover));
    }
    if let Some(border) = js_prop(obj, "border") {
        e = e.border(1., color_of(&border));
    }
    if let Some(children_val) = js_prop(obj, "children") {
        let children = children_val.as_array()?;
        let mut built = Vec::with_capacity(children.len());
        for i in 0..children.len() {
            let child: JsValue = children.get(i).ok()?;
            built.push(build_node(ctx, child, state, sidebar)?);
        }
        e = e.children(built);
    }
    if let Some((estimate, overscan, edge)) = virtual_spec {
        let st = state?;
        let count = st.rows.len();
        let order_version = st.row_order_version;
        e = e
            .growth(GrowthSpec::default())
            .virtual_rows(
                count,
                estimate,
                |st: &State, i: usize| {
                    Cow::Borrowed(st.rows.get(i).map(|r| r.key.as_str()).unwrap_or(""))
                },
                |st: &State, i: usize| {
                    st.script.profile.count(|rows| rows.requests += 1);
                    st.row_builder_calls
                        .set(st.row_builder_calls.get().wrapping_add(1));
                    let Some(meta) = st.rows.get(i) else {
                        return text("Missing row");
                    };
                    let id = format!("row:{}", meta.key);
                    let version = meta.version;
                    let script_generation = st.script_generation;
                    let transcript_generation = st.transcript_generation;
                    memo(
                        id,
                        (version, script_generation, transcript_generation),
                        || {
                            st.script.profile.count(|rows| rows.native_builds += 1);
                            st.native_row_builds
                                .set(st.native_row_builds.get().wrapping_add(1));
                            let Some(node) = st.script.message_node(i, &st.controller) else {
                                return text("Error rendering row");
                            };
                            let Some(p) = st.parity.clone() else {
                                return node;
                            };
                            node.on_intersection(
                                Default::default(),
                                move |s: &mut State, entry, tx| {
                                    let [_, _, width, height] = entry.intersection_rect;
                                    if entry.is_intersecting && width > 0.0 && height > 0.0 {
                                        p.borrow_mut().visible(
                                            Instant::now(),
                                            i,
                                            i + 1,
                                            s.rows.len(),
                                        );
                                    }
                                    tx.live_only();
                                },
                            )
                        },
                    )
                },
            )
            .virtual_rows_version(order_version)
            .virtual_overscan(overscan, edge)
            .on_visible_rows(|st: &mut State, range| {
                st.visible_range = (range.start, range.end);
                false
            });
        if js_bool(obj, "complete") {
            // Estimates apply only until mounted. Keep Rune's measured keyed
            // heights and its viewport anchor; never replace them with hints.
            e = e
                .instant_changes()
                .virtual_fill(rune::VirtualFill::Eager)
                .virtual_row_estimates(|st: &State, i| st.rows.get(i).map(|row| row.estimate));
        }
    }
    if let Some(action) = js_str(obj, "action") {
        e = e.on_press(move |s: &mut State, tx: &mut Tx| {
            match action.as_str() {
                "toggle" => {
                    s.controller.toggle_play();
                    s.record_parity_action(
                        if s.controller.player.playing {
                            "play"
                        } else {
                            "pause"
                        },
                        "ui",
                    );
                }
                "restart" => {
                    s.restart();
                    s.record_parity_action("restart", "ui");
                }
                "history" => {
                    // Request a snapshot before seeking so replay does not
                    // allocate a delta per skipped token.
                    s.controller.enable_transcript_updates();
                    s.controller.seek_fraction(1.0);
                    s.record_parity_action("full_history", "ui");
                    s.script.profile.begin_full_history();
                    s.pending_scroll = true;
                }
                _ => {
                    if let Ok(i) = action.parse::<usize>()
                        && let Some(entry) = s.entries.get(i)
                    {
                        let path = entry.path.clone();
                        s.reload_session(path);
                        s.record_parity_action("open", "ui");
                    }
                }
            }
            s.last_tick_secs = None;
            s.bump_live();
            tx.request_poll();
        });
    }
    if js_str(obj, "drag").as_deref() == Some("speed") {
        e = e.on_drag(|s: &mut State, d: &mut Drag, tx: &mut Tx| {
            if matches!(d.phase, rune::Phase::Down | rune::Phase::Move) {
                let f = ((d.x - 7.) / (d.w - 14.).max(1.)).clamp(0., 1.);
                let speed = (MIN_SPEED + f as f64 * (MAX_SPEED - MIN_SPEED)).round();
                if s.controller.set_speed(speed) {
                    s.record_parity_action("speed", "ui");
                    s.bump_live();
                }
                tx.request_poll();
            }
        });
    }
    Some(e)
}

#[derive(Clone, Debug)]
struct RowMeta {
    key: String,
    estimate: f32,
    version: u64,
}

struct Evidence {
    file: std::fs::File,
    last_secs: f64,
    prev_frames: u64,
    prev_delta_updates: u64,
    prev_delta_events: u64,
    prev_native: u64,
    prev_builder: u64,
    prev_js_builds: u64,
    prev_js_hits: u64,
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
    script: Script,
    rows: Vec<RowMeta>,
    row_order_version: u64,
    script_generation: u64,
    transcript_generation: u64,
    live_version: u64,
    live_synced_version: u64,
    native_row_builds: Cell<u64>,
    row_builder_calls: Cell<u64>,
    visible_range: (usize, usize),
    delta_updates_total: u64,
    delta_events_total: u64,
    reset_count: u64,
    reload_count: u64,
    evidence: Option<Evidence>,
    parity: Option<ParityHandle>,
    requested_scenario: Scenario,
    open_probe_triggered: bool,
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
            controller.enable_transcript_updates();
            controller.set_speed(speed);
            if args.autoplay && scenario != Scenario::History && !controller.player.playing {
                controller.toggle_play();
            }
            let open_ms = started.elapsed().as_secs_f64() * 1000.0;
            (controller, chosen, None, Some(open_ms))
        }
        Err(error) => {
            let mut controller = ReplayController::new(
                Session {
                    path: chosen.as_ref().map(|p| p.display().to_string()),
                    bytes: 0,
                    title: "No session".into(),
                    messages: Vec::new(),
                },
                scenario,
            );
            controller.enable_transcript_updates();
            (controller, chosen, Some(error.to_string()), None)
        }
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

fn open_evidence() -> Option<Evidence> {
    let path = std::env::var_os("LPT3061_QUICKJS_EVIDENCE")?;
    let file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .ok()?;
    Some(Evidence {
        file,
        last_secs: -1.0,
        prev_frames: 0,
        prev_delta_updates: 0,
        prev_delta_events: 0,
        prev_native: 0,
        prev_builder: 0,
        prev_js_builds: 0,
        prev_js_hits: 0,
    })
}

fn init_state(args: AppArgs, requested_scenario: Scenario, jit_enabled: bool) -> State {
    let mut entries = fixture_entries(&args);
    let parity = parity::from_env("quickjs-rune");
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
            controller.visible_messages().len(),
        );
    }
    if args.autoplay && args.scenario != Scenario::History && !controller.player.playing {
        controller.toggle_play();
    }
    if requested_scenario == Scenario::History {
        controller.seek_fraction(1.0);
    }
    if load_error.is_none() {
        ensure_selected_entry(&mut entries, selected_path.as_ref(), &controller);
    }
    entries.sort_by_key(|e| Some(&e.path) != selected_path.as_ref());
    let mut metrics = MetricsState::new(true);
    metrics.set_open_probe_out(args.open_probe.clone());
    metrics.begin_open(open_started, controller.visible_messages().len());
    let selected_path = selected_path.or_else(|| args.session.clone());
    let call_diag =
        std::env::var_os("LPT3061_JIT_CALL_DIAG").is_some_and(|v| v.to_str() == Some("1"));
    let script = Script::load(
        std::env::current_exe().unwrap().with_file_name("view.js"),
        Profile(
            parity
                .as_ref()
                .map(|_| Rc::new(RefCell::new(FrameProfile::new(call_diag)))),
        ),
        jit_enabled,
    )
    .expect("Cannot load adjacent view.js");
    if let Some(p) = &parity {
        p.borrow_mut().set_jit_meta(script.jit_meta);
    }
    let mut state = State {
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
        script,
        rows: Vec::new(),
        row_order_version: 0,
        script_generation: 0,
        transcript_generation: 0,
        live_version: 1,
        live_synced_version: 0,
        native_row_builds: Cell::new(0),
        row_builder_calls: Cell::new(0),
        visible_range: (0, 0),
        delta_updates_total: 0,
        delta_events_total: 0,
        reset_count: 0,
        reload_count: 0,
        evidence: open_evidence(),
        parity,
        requested_scenario,
        open_probe_triggered: false,
        last_progress_secs: -1.0,
    };
    let _ = sync_transcript(&mut state);
    state
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SyncKind {
    None,
    Reset,
    Deltas,
}

fn apply_replace(s: &mut State, meta: LayoutMeta) {
    s.rows = meta
        .keys
        .into_iter()
        .zip(meta.versions)
        .zip(meta.estimates)
        .map(|((key, version), estimate)| RowMeta {
            key,
            version,
            estimate: estimate as f32,
        })
        .collect();
    s.row_order_version = meta.order_version;
}

impl State {
    fn bump_live(&mut self) {
        self.live_version = self.live_version.wrapping_add(1);
    }

    fn record_parity_action(&self, action: &'static str, source: &'static str) {
        if let Some(p) = &self.parity {
            let c = &self.controller;
            let rows = c.visible_messages().len();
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
        self.script.profile.begin_open();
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
                controller.visible_messages().len(),
            );
        }
        *self.stream.borrow_mut() = StreamFrames::default();
        self.controller = controller;
        if let Some(chosen) = &chosen {
            self.args.session = Some(chosen.clone());
            ensure_selected_entry(&mut self.entries, Some(chosen), &self.controller);
            self.entries.sort_by_key(|e| Some(&e.path) != Some(chosen));
        }
        self.selected_path = chosen;
        self.load_error = error;
        self.pending_scroll = true;
        let rows = self.controller.visible_messages().len();
        if self.args.open_probe.is_some() {
            self.metrics
                .borrow_mut()
                .begin_open_probe(open_started, rows);
        } else {
            self.metrics.borrow_mut().begin_open(open_started, rows);
        }
        self.note_content_change();
        self.bump_live();
    }

    fn restart(&mut self) {
        self.controller.restart();
        self.controller.toggle_play();
        self.last_tick_secs = None;
        self.pending_scroll = true;
        self.bump_live();
    }
}

fn apply_deltas(s: &mut State, deltas: Vec<ReplayDelta>) -> bool {
    let count = deltas.len() as u64;
    let Some(DeltaOutcome { appended, changed }) = s.script.apply_deltas(&deltas) else {
        return false;
    };
    s.script
        .profile
        .count(|rows| rows.appended += appended.keys.len() as u64);
    s.row_order_version = appended.order_version;
    s.rows.extend(
        appended
            .keys
            .into_iter()
            .zip(appended.versions)
            .zip(appended.estimates)
            .map(|((key, version), estimate)| RowMeta {
                key,
                version,
                estimate: estimate as f32,
            }),
    );
    for (index, version, estimate) in changed {
        if let Some(row) = s.rows.get_mut(index) {
            row.version = version;
            row.estimate = estimate;
        }
    }
    s.delta_updates_total = s.delta_updates_total.wrapping_add(1);
    s.delta_events_total = s.delta_events_total.wrapping_add(count);
    true
}

fn sync_transcript(s: &mut State) -> SyncKind {
    let Some(update) = s.controller.take_transcript_update() else {
        return SyncKind::None;
    };
    match update {
        TranscriptUpdate::Reset => {
            let meta = {
                let state: &State = s;
                s.script.reset(state)
            };
            let Some(meta) = meta else {
                return SyncKind::None;
            };
            apply_replace(s, meta);
            s.transcript_generation = s.transcript_generation.wrapping_add(1);
            s.reset_count = s.reset_count.wrapping_add(1);
            s.bump_live();
            s.live_synced_version = s.live_version;
            SyncKind::Reset
        }
        TranscriptUpdate::Deltas(deltas) => {
            if apply_deltas(s, deltas) {
                SyncKind::Deltas
            } else {
                SyncKind::None
            }
        }
    }
}

fn sync_live(s: &mut State) -> bool {
    if s.live_version == s.live_synced_version {
        return false;
    }
    let version = s.live_version;
    let ok = {
        let state: &State = s;
        s.script.set_live(state)
    };
    if ok {
        s.live_synced_version = version;
    }
    ok
}

fn try_reload_script(s: &mut State) -> bool {
    let metadata_changed = s
        .script
        .path
        .metadata()
        .and_then(|m| m.modified())
        .ok()
        .is_some_and(|t| t != s.script.modified);
    if !metadata_changed {
        return false;
    }
    let Some(candidate) = Script::load(
        s.script.path.clone(),
        s.script.profile.clone(),
        s.script.jit_meta.enabled,
    ) else {
        return false;
    };
    let meta = {
        let state: &State = s;
        candidate.reset(state)
    };
    let Some(meta) = meta else {
        return false;
    };
    let prev_rows = s.rows.clone();
    let prev_order = s.row_order_version;
    apply_replace(s, meta);
    if !candidate.verify(s) {
        s.rows = prev_rows;
        s.row_order_version = prev_order;
        return false;
    }
    let modified = candidate.modified;
    s.script_generation = s.script_generation.wrapping_add(1);
    s.transcript_generation = s.transcript_generation.wrapping_add(1);
    s.script = candidate;
    s.stream.borrow_mut().reload = Some(modified);
    s.reload_count = s.reload_count.wrapping_add(1);
    s.live_synced_version = s.live_version;
    true
}

fn maybe_evidence(s: &mut State, secs: f64) {
    let Some(ev) = s.evidence.as_mut() else {
        return;
    };
    if secs - ev.last_secs < 0.5 {
        return;
    }
    ev.last_secs = secs;
    let frames = s.metrics.borrow().frame_count() as u64;
    let (js_builds, js_hits) = s.script.stats().unwrap_or((0, 0));
    let native = s.native_row_builds.get();
    let builder = s.row_builder_calls.get();
    let line = json!({
        "t_secs": (secs * 1000.0).round() / 1000.0,
        "frames": frames,
        "d_frames": frames.saturating_sub(ev.prev_frames),
        "rows": s.rows.len(),
        "visible": [s.visible_range.0, s.visible_range.1],
        "delta_updates": s.delta_updates_total,
        "delta_events": s.delta_events_total,
        "d_delta_updates": s.delta_updates_total.saturating_sub(ev.prev_delta_updates),
        "d_delta_events": s.delta_events_total.saturating_sub(ev.prev_delta_events),
        "native_row_builds": native,
        "row_builder_calls": builder,
        "d_native_row_builds": native.saturating_sub(ev.prev_native),
        "d_row_builder_calls": builder.saturating_sub(ev.prev_builder),
        "js_builds": js_builds,
        "js_cache_hits": js_hits,
        "d_js_builds": js_builds.saturating_sub(ev.prev_js_builds),
        "d_js_cache_hits": js_hits.saturating_sub(ev.prev_js_hits),
        "resets": s.reset_count,
        "script_reloads": s.reload_count,
        "tokens": s.controller.applied_tokens(),
        "max": s.controller.max_tokens(),
        "playing": s.controller.player.playing,
    });
    ev.prev_frames = frames;
    ev.prev_delta_updates = s.delta_updates_total;
    ev.prev_delta_events = s.delta_events_total;
    ev.prev_native = native;
    ev.prev_builder = builder;
    ev.prev_js_builds = js_builds;
    ev.prev_js_hits = js_hits;
    let _ = writeln!(ev.file, "{line}");
    let _ = ev.file.flush();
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
    let (jit_enabled, jit_args) = match consume_jit_args() {
        Ok(v) => v,
        Err(e) => {
            eprintln!("argument error: {e}");
            std::process::exit(2);
        }
    };
    let (mut args, rest) = match parse_args(jit_args) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("argument error: {e}");
            std::process::exit(2);
        }
    };
    let requested_scenario = args.scenario;
    args.scenario = Scenario::Mixed;
    args.autoplay = true;
    let state = init_state(args, requested_scenario, jit_enabled);
    state.record_parity_action("open", "startup");
    let stream_hook = state.stream.clone();
    let metrics_hook = state.metrics.clone();
    let presented_hook = state.metrics.clone();
    let profile = state.script.profile.clone();
    let parity_frame_hook = state.parity.clone();
    let parity_presented_hook = state.parity.clone();
    let parity_stage_hook = state.parity.clone();
    let spec = AppSpec {
        poll: Some(poll),
        families: ("Segoe UI", "Consolas"),
        ..AppSpec::without_init(
            "Pi Renderer Playground — QuickJS + Rune",
            (1480.0, 912.0),
            rune_view,
        )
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
            let drawn = frame.outcome() == rune::FrameOutcome::Drawn;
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
                profile.flush(&mut rec, frame.seq());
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
                if drawn {
                    rec.open_first_frame(now, Some(frame.seq()));
                }
            }
            if drawn {
                profile.close_open_if_rows();
                profile.end_full_history();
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
    s.script.poll_jit();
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
        tx.wake_after(Duration::from_millis(100));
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
            let rows = c.visible_messages().len();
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
    let sync = sync_transcript(s);
    let reloaded = try_reload_script(s);

    let changed_other = changed || position_changed || sample || reloaded;
    let reset_synced = sync == SyncKind::Reset || reloaded;
    let mut redraw =
        changed_other || sync != SyncKind::None || s.live_version != s.live_synced_version;
    if redraw && !reset_synced {
        s.bump_live();
        let _ = sync_live(s);
    }
    if reloaded {
        redraw = true;
    }
    if s.live_version != s.live_synced_version && !reset_synced {
        redraw = true;
    }
    maybe_evidence(s, secs);
    redraw
}

fn rune_view(s: &State, cx: &mut Cx<State>) -> El {
    let (win_w, win_h) = cx.window_size();
    let rows = s.rows.len();
    s.script.profile.set_rows(rows);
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
    let sidebar = memo("sidebar", (s.live_version, s.script_generation), || {
        s.script
            .sidebar_node()
            .unwrap_or_else(|| text("Error rendering sidebar"))
    });
    let el = s
        .script
        .root_el(s, sidebar)
        .unwrap_or_else(|| text("Error rendering view.js"));
    s.script.update_jit_snapshot();
    el
}
