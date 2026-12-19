//! LPT-3061 numeric parity instrumentation (env-gated, numeric-only JSONL).
//!
//! When `LPT3061_PARITY_OUT` is set, the renderer records timing/telemetry events
//! as JSON Lines to that path. No session text, file paths, titles, message ids,
//! token strings, or hashes are ever recorded. When the variable is unset the
//! recorder is absent and instrumentation is a no-op.

use std::fs::{File, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::Path;
use std::rc::Rc;
use std::cell::RefCell;
use std::time::Instant;

use serde_json::{Value, json};

pub const PARITY_SCHEMA: &str = "lpt3061-rune-parity-v1";
pub const PARITY_ENV: &str = "LPT3061_PARITY_OUT";

/// QuickJS-JIT configuration snapshot reported once on `meta`.
/// Plain Rune never calls `set_jit_meta`, so its meta event is unchanged.
#[derive(Clone, Copy, Debug)]
pub struct JitMeta {
    pub enabled: bool,
    pub call_threshold: u32,
    pub loop_threshold: u32,
    pub tier_policy: &'static str,
    pub workers: u32,
    pub max_queue_len: u32,
    pub native_enabled: bool,
}

/// Cumulative QuickJS-JIT counters observed at one frame boundary.
#[derive(Clone, Copy, Debug, Default)]
pub struct JitSnapshot {
    pub native_enabled: bool,
    pub installed: u64,
    pub tier2_entries: u64,
    pub native_entries: u64,
    pub native_acquisitions: u64,
    pub osr_entries: u64,
    pub queued: u64,
    pub compile_failures: u64,
}

/// Per-view diagnostic deltas observed around one named host->JS view call
/// stack during a frame interval. Only emitted when the driver requests
/// diagnostic columns (synthetic mode); absent in real paired runs.
#[derive(Clone, Copy, Debug, Default)]
pub struct JitViewCount {
    pub calls: u64,
    pub native_entries_delta: u64,
    pub native_acquisitions_delta: u64,
}

pub type ParityHandle = Rc<RefCell<ParityRecorder>>;

pub fn from_env(variant: &'static str) -> Option<ParityHandle> {
    let path = std::env::var_os(PARITY_ENV)?;
    if path.is_empty() {
        return None;
    }
    match ParityRecorder::open(Path::new(&path), variant) {
        Ok(rec) => Some(Rc::new(RefCell::new(rec))),
        Err(_) => {
            eprintln!("parity: instrumentation disabled (output unavailable)");
            None
        }
    }
}

struct StageOpen {
    scope: &'static str,
    stage: &'static str,
    seq: Option<u64>,
    start_ms: f64,
}

pub struct ParityRecorder {
    writer: BufWriter<File>,
    origin: Instant,
    variant: &'static str,
    meta_emitted: bool,
    latest_rows: usize,
    open_action: &'static str,
    open_started: Option<Instant>,
    stages: Vec<StageOpen>,
    last_scroll: Option<(f32, f32, f32, f32, &'static str, bool)>,
    last_resize: Option<(f32, f32)>,
    jit_meta: Option<JitMeta>,
}

fn round3(v: f64) -> f64 {
    (v * 1000.0).round() / 1000.0
}

fn round2(v: f32) -> f64 {
    ((v as f64) * 100.0).round() / 100.0
}

impl ParityRecorder {
    pub fn open(path: &Path, variant: &'static str) -> std::io::Result<Self> {
        #[cfg(unix)]
        let file = {
            use std::os::unix::fs::OpenOptionsExt;
            OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .mode(0o600)
                .open(path)?
        };
        #[cfg(not(unix))]
        let file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(path)?;
        Ok(Self {
            writer: BufWriter::with_capacity(64 * 1024, file),
            origin: Instant::now(),
            variant,
            meta_emitted: false,
            latest_rows: 0,
            open_action: "startup",
            open_started: None,
            stages: Vec::new(),
            last_scroll: None,
            last_resize: None,
            jit_meta: None,
        })
    }

    fn ms(&self, at: Instant) -> f64 {
        round3(at.saturating_duration_since(self.origin).as_secs_f64() * 1000.0)
    }

    fn emit(&mut self, value: Value) {
        let line = value.to_string();
        if writeln!(self.writer, "{line}").is_err() {
            return;
        }
    }

    fn flush(&mut self) {
        let _ = self.writer.flush();
    }

    pub fn set_rows(&mut self, rows: usize) {
        self.latest_rows = rows;
    }

    /// Set the JIT configuration snapshot included by the next `meta_once`.
    /// Only the QuickJS-driven renderer calls this; the plain Rune renderer
    /// leaves `meta` unchanged.
    pub fn set_jit_meta(&mut self, meta: JitMeta) {
        self.jit_meta = Some(meta);
    }

    pub fn meta_once(
        &mut self,
        scenario: &'static str,
        speed_requested: f64,
        speed_effective: f64,
        max_tokens: usize,
        rows: usize,
        expand_control: bool,
        window_size: (f32, f32),
    ) {
        self.latest_rows = rows;
        if self.meta_emitted {
            return;
        }
        self.meta_emitted = true;
        let mut value = json!({
            "v": 1,
            "type": "meta",
            "schema": PARITY_SCHEMA,
            "variant": self.variant,
            "scenario": scenario,
            "speed_requested": round3(speed_requested),
            "speed_effective": round3(speed_effective),
            "max_tokens": max_tokens,
            "rows": rows,
            "expand_control": expand_control,
            "win_w": round2(window_size.0),
            "win_h": round2(window_size.1),
        });
        if let Some(jit) = self.jit_meta
            && let Some(obj) = value.as_object_mut()
        {
            obj.insert("jit_enabled".into(), json!(jit.enabled));
            obj.insert("jit_call_threshold".into(), json!(jit.call_threshold));
            obj.insert("jit_loop_threshold".into(), json!(jit.loop_threshold));
            obj.insert("jit_tier_policy".into(), json!(jit.tier_policy));
            obj.insert("jit_workers".into(), json!(jit.workers));
            obj.insert("jit_max_queue_len".into(), json!(jit.max_queue_len));
            obj.insert("jit_native_enabled".into(), json!(jit.native_enabled));
        }
        self.emit(value);
        self.flush();
    }

    pub fn action(
        &mut self,
        at: Instant,
        action: &'static str,
        source: &'static str,
        scenario: &'static str,
        speed: f64,
        playing: bool,
        tokens: usize,
        max_tokens: usize,
        progress: f32,
        rows: usize,
    ) {
        self.latest_rows = rows;
        let value = json!({
            "type": "action",
            "action": action,
            "source": source,
            "at_ms": self.ms(at),
            "scenario": scenario,
            "speed": round3(speed),
            "playing": playing,
            "tokens": tokens,
            "max_tokens": max_tokens,
            "progress": round3(progress as f64),
            "rows": rows,
        });
        self.emit(value);
        self.flush();
    }

    pub fn progress(
        &mut self,
        at: Instant,
        scenario: &'static str,
        speed: f64,
        playing: bool,
        tokens: usize,
        max_tokens: usize,
        progress: f32,
        rows: usize,
    ) {
        self.latest_rows = rows;
        let value = json!({
            "type": "progress",
            "at_ms": self.ms(at),
            "scenario": scenario,
            "speed": round3(speed),
            "playing": playing,
            "tokens": tokens,
            "max_tokens": max_tokens,
            "progress": round3(progress as f64),
            "rows": rows,
        });
        self.emit(value);
        self.flush();
    }

    pub fn open_begin(&mut self, at: Instant, action: &'static str, expected_rows: usize) {
        self.open_action = action;
        self.open_started = Some(at);
        let value = json!({
            "type": "open",
            "phase": "begin",
            "action": action,
            "at_ms": self.ms(at),
            "expected_rows": expected_rows,
        });
        self.emit(value);
        self.flush();
    }

    pub fn open_parsed(&mut self, at: Instant, parse_ms: f64, rows: usize) {
        self.latest_rows = rows;
        let value = json!({
            "type": "open",
            "phase": "parsed",
            "action": self.open_action,
            "at_ms": self.ms(at),
            "parse_ms": round3(parse_ms),
            "rows": rows,
        });
        self.emit(value);
        self.flush();
    }

    pub fn open_first_frame(&mut self, at: Instant, seq: Option<u64>) {
        let Some(started) = self.open_started else {
            return;
        };
        if self.latest_rows == 0 {
            return;
        }
        self.open_started = None;
        let ms = round3(at.saturating_duration_since(started).as_secs_f64() * 1000.0);
        let value = json!({
            "type": "open",
            "phase": "first_frame_rows",
            "action": self.open_action,
            "at_ms": self.ms(at),
            "ms": ms,
            "rows": self.latest_rows,
            "seq": seq,
        });
        self.emit(value);
        self.flush();
    }

    pub fn frame_encoded(
        &mut self,
        seq: u64,
        outcome: &'static str,
        at: Option<Instant>,
        started: Option<Instant>,
        update_ms: Option<f64>,
        encode_ms: Option<f64>,
        gpu_us: Option<u32>,
        present_returned: Option<Instant>,
        presents_at: Option<Instant>,
        paint_passes: u8,
        cache: Option<(u32, u32, u32, u32)>,
    ) {
        let origin = self.origin;
        let ms = |t: Instant| round3(t.saturating_duration_since(origin).as_secs_f64() * 1000.0);
        let (memo_hits, memo_misses, paint_hits, paint_misses) = match cache {
            Some((a, b, c, d)) => (Some(a), Some(b), Some(c), Some(d)),
            None => (None, None, None, None),
        };
        let value = json!({
            "type": "frame",
            "seq": seq,
            "outcome": outcome,
            "at_ms": at.map(ms),
            "started_ms": started.map(ms),
            "update_ms": update_ms.map(round3),
            "encode_ms": encode_ms.map(round3),
            "gpu_us": gpu_us,
            "present_returned_ms": present_returned.map(ms),
            "presents_at_ms": presents_at.map(ms),
            "paint_passes": paint_passes,
            "memo_hits": memo_hits,
            "memo_misses": memo_misses,
            "paint_hits": paint_hits,
            "paint_misses": paint_misses,
        });
        self.emit(value);
        self.flush();
    }

    pub fn presented(&mut self, now: Instant, seq: u64, presented_at: Option<Instant>) {
        let value = json!({
            "type": "presented",
            "at_ms": self.ms(now),
            "seq": seq,
            "presented_at_ms": presented_at.map(|t| self.ms(t)),
        });
        self.emit(value);
        self.flush();
    }

    pub fn quickjs(
        &mut self,
        seq: u64,
        row_requests: u64,
        native_builds: u64,
        js_builds: u64,
        js_hits: u64,
        hydrated_rows: u64,
        hydrated_blocks: u64,
        hydrated_bytes: u64,
        appended_rows: u64,
    ) {
        // Per-encoded-frame numeric deltas. gc_ms stays null: rquickjs exposes
        // GC trigger/threshold but no observed collection timing; JS durations
        // are inclusive of any internal GC and are not GC evidence.
        let value = json!({
            "type": "quickjs",
            "seq": seq,
            "row_requests": row_requests,
            "native_builds": native_builds,
            "js_builds": js_builds,
            "js_hits": js_hits,
            "hydrated_rows": hydrated_rows,
            "hydrated_blocks": hydrated_blocks,
            "hydrated_bytes": hydrated_bytes,
            "appended_rows": appended_rows,
            "gc_ms": null,
        });
        self.emit(value);
        self.flush();
    }

    /// QuickJS-driven renderer event: the existing per-frame row/work deltas
    /// plus cumulative QuickJS-JIT counters and (only when the caller supplies
    /// diagnostic views, i.e. synthetic mode) per-view call/native-entry deltas.
    #[allow(clippy::too_many_arguments)]
    pub fn quickjs_frame(
        &mut self,
        seq: u64,
        row_requests: u64,
        native_builds: u64,
        js_builds: u64,
        js_hits: u64,
        hydrated_rows: u64,
        hydrated_blocks: u64,
        hydrated_bytes: u64,
        appended_rows: u64,
        jit: JitSnapshot,
        views: &[(&'static str, JitViewCount)],
    ) {
        let mut value = json!({
            "type": "quickjs",
            "seq": seq,
            "row_requests": row_requests,
            "native_builds": native_builds,
            "js_builds": js_builds,
            "js_hits": js_hits,
            "hydrated_rows": hydrated_rows,
            "hydrated_blocks": hydrated_blocks,
            "hydrated_bytes": hydrated_bytes,
            "appended_rows": appended_rows,
            "gc_ms": null,
            "jit_native_enabled": jit.native_enabled,
            "jit_installed": jit.installed,
            "jit_tier2_entries": jit.tier2_entries,
            "jit_native_entries": jit.native_entries,
            "jit_native_acquisitions": jit.native_acquisitions,
            "jit_osr_entries": jit.osr_entries,
            "jit_queued": jit.queued,
            "jit_compile_failures": jit.compile_failures,
        });
        if !views.is_empty()
            && let Some(obj) = value.as_object_mut()
        {
            let mut map = serde_json::Map::new();
            for (name, count) in views {
                map.insert(
                    (*name).to_string(),
                    json!({
                        "calls": count.calls,
                        "native_entries_delta": count.native_entries_delta,
                        "native_acquisitions_delta": count.native_acquisitions_delta,
                    }),
                );
            }
            obj.insert("jit_views".into(), Value::Object(map));
        }
        self.emit(value);
        self.flush();
    }

    pub fn stage_boundary(
        &mut self,
        scope: &'static str,
        stage: &'static str,
        seq: Option<u64>,
        begin: bool,
        at: Instant,
    ) {
        let at_ms = self.ms(at);
        if begin {
            self.stages.push(StageOpen {
                scope,
                stage,
                seq,
                start_ms: at_ms,
            });
            return;
        }
        let index = self
            .stages
            .iter()
            .rposition(|s| s.scope == scope && s.stage == stage && s.seq == seq);
        let Some(index) = index else {
            return;
        };
        let open = self.stages.remove(index);
        let dur = round3((at_ms - open.start_ms).max(0.0));
        let value = json!({
            "type": "stage",
            "scope": open.scope,
            "stage": open.stage,
            "seq": open.seq,
            "start_ms": open.start_ms,
            "end_ms": at_ms,
            "dur_ms": dur,
        });
        self.emit(value);
    }

    pub fn stage_span(
        &mut self,
        scope: &'static str,
        stage: &'static str,
        seq: Option<u64>,
        start: Instant,
        end: Instant,
    ) {
        let start_ms = self.ms(start);
        let end_ms = self.ms(end);
        let value = json!({
            "type": "stage",
            "scope": scope,
            "stage": stage,
            "seq": seq,
            "start_ms": start_ms,
            "end_ms": end_ms,
            "dur_ms": round3((end_ms - start_ms).max(0.0)),
        });
        self.emit(value);
    }

    /// Operation-bounded stage span. `op` names the host operation (`open` or
    /// `full_history`) whose JS work this span belongs to; seq is normally
    /// None so operation spans never enter the per-frame work partitions.
    pub fn stage_span_op(
        &mut self,
        scope: &'static str,
        stage: &'static str,
        op: &'static str,
        seq: Option<u64>,
        start: Instant,
        end: Instant,
    ) {
        let start_ms = self.ms(start);
        let end_ms = self.ms(end);
        let value = json!({
            "type": "stage",
            "scope": scope,
            "stage": stage,
            "op": op,
            "seq": seq,
            "start_ms": start_ms,
            "end_ms": end_ms,
            "dur_ms": round3((end_ms - start_ms).max(0.0)),
        });
        self.emit(value);
    }

    pub fn stage_scope_ms(
        &mut self,
        scope: &'static str,
        stage: &'static str,
        seq: Option<u64>,
        start_ms: f64,
        dur_ms: f64,
    ) {
        let start = round3(start_ms);
        let dur = round3(dur_ms.max(0.0));
        let value = json!({
            "type": "stage",
            "scope": scope,
            "stage": stage,
            "seq": seq,
            "start_ms": start,
            "end_ms": round3(start + dur),
            "dur_ms": dur,
        });
        self.emit(value);
    }

    pub fn scroll(
        &mut self,
        at: Instant,
        offset_y: f32,
        max_y: f32,
        viewport_y: f32,
        drawn_y: f32,
        source: &'static str,
        at_bottom: bool,
    ) {
        let key = (offset_y, max_y, viewport_y, drawn_y, source, at_bottom);
        if self.last_scroll == Some(key) {
            return;
        }
        self.last_scroll = Some(key);
        let value = json!({
            "type": "scroll",
            "at_ms": self.ms(at),
            "offset_y": round2(offset_y),
            "max_y": round2(max_y),
            "viewport_y": round2(viewport_y),
            "drawn_y": round2(drawn_y),
            "source": source,
            "at_bottom": at_bottom,
        });
        self.emit(value);
        self.flush();
    }

    pub fn visible(&mut self, at: Instant, start: usize, end: usize, rows: usize) {
        let value = json!({
            "type": "visible",
            "at_ms": self.ms(at),
            "start": start,
            "end": end,
            "rows": rows,
        });
        self.emit(value);
        self.flush();
    }

    pub fn resize(&mut self, at: Instant, width: f32, height: f32) {
        let key = (width, height);
        if self.last_resize == Some(key) {
            return;
        }
        self.last_resize = Some(key);
        let value = json!({
            "type": "resize",
            "at_ms": self.ms(at),
            "width": round2(width),
            "height": round2(height),
        });
        self.emit(value);
        self.flush();
    }

    pub fn process(&mut self, at: Instant, cpu_percent: Option<f64>, ram_bytes: Option<u64>) {
        if cpu_percent.is_none() && ram_bytes.is_none() {
            return;
        }
        let value = json!({
            "type": "process",
            "at_ms": self.ms(at),
            "cpu_percent_one_core": cpu_percent.map(round3),
            "ram_bytes": ram_bytes,
        });
        self.emit(value);
        self.flush();
    }

    pub fn flush_pending(&mut self) {
        self.flush();
    }

    /// Test-only helper for asserting that a recorder opened and wrote valid JSONL.
    pub fn debug_events(path: &Path) -> Vec<Value> {
        let Ok(text) = std::fs::read_to_string(path) else {
            return Vec::new();
        };
        text.lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .collect()
    }
}
