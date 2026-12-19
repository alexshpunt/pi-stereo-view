//! Shared metrics arithmetic and process sampler with explicit units/boundaries.
//!
//! Signals:
//! - FPS: count of intervals between paint/frame callbacks in the rolling last 1 s window divided
//!   by their actual time span. Idle windows (no frame for >0.75 s) report `None`.
//! - Frame time: interval between consecutive frame callbacks (Rune uses `FrameEncoded::started`
//!   for `Drawn` frames; GPUI uses its root prepaint callback timestamp, labelled a proxy).
//! - CPU: process CPU time delta / wall time delta * 100, expressed as % of one logical core
//!   (can exceed 100 on multi-threaded work).
//! - RAM: process resident set size from `sysinfo::Process::memory()` in bytes.
//! - GPU: only reported by Rune when `FrameEncoded::gpu_stats().gpu_us` is present; otherwise
//!   `None` -> UI shows "Unavailable".
//! - Session open: wall time from click/selection to parsed model ready, milliseconds.
//! - Event to display: Rune `FramePresented::presented_at - event_created_at` when a real
//!   presentation timestamp exists; else unavailable. Event to paint/encoded is stored
//!   separately as an explicitly labelled proxy and never presented as display latency.

use std::collections::VecDeque;
use std::time::Instant;

use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};

pub const FRAME_GRAPH_MS: f32 = 50.0;
pub const FRAME_GRAPH_TICKS_MS: [f32; 3] = [0.0, 16.7, 33.3];

#[derive(Clone, Debug, Default)]
pub struct MetricsState {
    frame_stamps: VecDeque<Instant>,
    intervals_ms: VecDeque<f64>,
    last_frame: Option<Instant>,
    last_paint_event: Option<Instant>,
    pending_event: Option<Instant>,
    /// Real presentation timestamp latency, only when the toolkit provides scanout time.
    event_to_display_ms: Option<f64>,
    /// Latest event-to-render/frame-callback latency, explicitly a proxy.
    event_to_paint_proxy_ms: Option<f64>,
    /// Seq of the frame encoded after an event, waiting for its presentation report.
    inflight: VecDeque<(u64, Instant)>,
    pub display_signal_available: bool,
    cpu_percent: Option<f64>,
    ram_bytes: Option<u64>,
    gpu_ms: Option<f64>,
    open_ms: Option<f64>,
    frame_count: usize,
    open_pending: Option<(Instant, usize)>,
    open_probe_out: Option<std::path::PathBuf>,
    open_probe_pending: bool,
}

impl MetricsState {
    pub fn new(display_signal_available: bool) -> Self {
        Self {
            display_signal_available,
            ..Default::default()
        }
    }

    pub fn record_frame(&mut self, now: Instant) {
        self.frame_count += 1;
        let probe = self.open_probe_pending;
        self.open_probe_pending = false;
        if let Some((started, rows)) = self.open_pending.take() {
            if rows > 0 {
                let ms = now.saturating_duration_since(started).as_secs_f64() * 1000.0;
                self.open_ms = Some(ms);
                if probe {
                    if let Some(path) = &self.open_probe_out {
                        let json = format!("{{\"openFrameMs\":{:.3}}}\n", ms);
                        let _ = std::fs::write(path, json);
                    }
                }
            }
        }
        if let Some(last) = self.last_frame {
            let ms = now.saturating_duration_since(last).as_secs_f64() * 1000.0;
            self.intervals_ms.push_back(ms);
            while self.intervals_ms.len() > 90 {
                self.intervals_ms.pop_front();
            }
        }
        self.last_frame = Some(now);
        self.frame_stamps.push_back(now);
        self.expire(now);
    }

    fn expire(&mut self, now: Instant) {
        while let Some(front) = self.frame_stamps.front() {
            if now.saturating_duration_since(*front).as_secs_f64() > 1.0 {
                self.frame_stamps.pop_front();
            } else {
                break;
            }
        }
    }

    pub fn fps(&mut self, now: Instant) -> Option<f64> {
        self.expire(now);
        if let Some(last) = self.last_frame {
            if now.saturating_duration_since(last).as_secs_f64() > 0.75 {
                return None;
            }
        } else {
            return None;
        }
        if self.frame_stamps.len() < 2 {
            return None;
        }
        let first = *self.frame_stamps.front()?;
        let last = *self.frame_stamps.back()?;
        let span = last.saturating_duration_since(first).as_secs_f64();
        if span <= 1e-6 {
            return None;
        }
        Some((self.frame_stamps.len() - 1) as f64 / span)
    }

    pub fn latest_frame_ms(&self) -> Option<f64> {
        self.intervals_ms.back().copied()
    }

    pub fn frame_intervals_ms(&self) -> &VecDeque<f64> {
        &self.intervals_ms
    }

    /// Signal that replay content changed and needs a frame; records the earliest pending event.
    pub fn record_content_change(&mut self, now: Instant) {
        if self.pending_event.is_none() {
            self.pending_event = Some(now);
        }
    }

    /// Rune: called for each `Drawn` encoded frame with when encoding finished.
    pub fn on_frame_encoded(&mut self, seq: u64, encoded_at: Instant) {
        const MAX_INFLIGHT: usize = 64;
        if let Some(event_at) = self.pending_event.take() {
            let proxy = encoded_at.saturating_duration_since(event_at).as_secs_f64() * 1000.0;
            self.event_to_paint_proxy_ms = Some(proxy);
            if self.inflight.len() == MAX_INFLIGHT {
                self.inflight.pop_front();
            }
            self.inflight.push_back((seq, event_at));
        }
    }

    /// Rune: called with the real presentation report; `presented_at` None means skipped.
    pub fn on_frame_presented(&mut self, seq: u64, presented_at: Option<Instant>) {
        if let Some(index) = self.inflight.iter().position(|(id, _)| *id == seq) {
            let (_, event_at) = self.inflight.remove(index).expect("index was found");
            if let Some(presented) = presented_at {
                let latency = presented.saturating_duration_since(event_at).as_secs_f64() * 1000.0;
                self.event_to_display_ms = Some(latency);
            }
        }
    }

    /// GPUI (and Rune fallback documentation): paint-callback timestamp proxy.
    pub fn on_paint_callback(&mut self, now: Instant) {
        if let Some(event_at) = self.pending_event.take() {
            let proxy = now.saturating_duration_since(event_at).as_secs_f64() * 1000.0;
            self.event_to_paint_proxy_ms = Some(proxy);
        }
        self.last_paint_event = Some(now);
    }

    pub fn record_process(&mut self, cpu_percent: Option<f64>, ram_bytes: Option<u64>) {
        if cpu_percent.is_some() {
            self.cpu_percent = cpu_percent;
        }
        if ram_bytes.is_some() {
            self.ram_bytes = ram_bytes;
        }
    }

    pub fn record_gpu_ms(&mut self, gpu_ms: Option<f64>) {
        self.gpu_ms = gpu_ms;
    }

    pub fn record_open_ms(&mut self, ms: f64) {
        self.open_ms = Some(ms);
    }

    pub fn set_open_probe_out(&mut self, path: Option<std::path::PathBuf>) {
        self.open_probe_out = path;
    }

    /// Starts an open action: time until the first frame with the selected rows.
    pub fn begin_open(&mut self, started: Instant, rows: usize) {
        self.open_pending = Some((started, rows));
        self.open_probe_pending = false;
    }

    pub fn begin_open_probe(&mut self, started: Instant, rows: usize) {
        self.open_pending = Some((started, rows));
        self.open_probe_pending = true;
    }

    pub fn frame_count(&self) -> usize {
        self.frame_count
    }

    pub fn event_to_display_ms(&self) -> Option<f64> {
        self.event_to_display_ms
    }

    pub fn event_to_paint_proxy_ms(&self) -> Option<f64> {
        self.event_to_paint_proxy_ms
    }

    pub fn cpu_percent(&self) -> Option<f64> {
        self.cpu_percent
    }

    pub fn ram_bytes(&self) -> Option<u64> {
        self.ram_bytes
    }

    pub fn gpu_ms(&self) -> Option<f64> {
        self.gpu_ms
    }

    pub fn open_ms(&self) -> Option<f64> {
        self.open_ms
    }

    pub fn last_paint_event(&self) -> Option<Instant> {
        self.last_paint_event
    }
}

/// Samples only the current process (not system-wide totals).
pub struct ProcessSampler {
    system: System,
    pid: Pid,
    last_cpu_ms: Option<u64>,
    last_wall: Option<Instant>,
}

impl ProcessSampler {
    pub fn new() -> Option<Self> {
        let pid = sysinfo::get_current_pid().ok()?;
        let mut system = System::new().ok()?;
        let kind = ProcessRefreshKind::nothing().with_memory().with_cpu();
        system.refresh_processes_specifics(ProcessesToUpdate::Some(&[pid]), false, kind);
        let (cpu_ms, _) = system
            .process(pid)
            .map(|p| (p.accumulated_cpu_time(), p.memory()))?;
        Some(Self {
            system,
            pid,
            last_cpu_ms: Some(cpu_ms),
            last_wall: Some(Instant::now()),
        })
    }

    pub fn sample(&mut self) -> Option<(Option<f64>, Option<u64>)> {
        let kind = ProcessRefreshKind::nothing().with_memory().with_cpu();
        self.system
            .refresh_processes_specifics(ProcessesToUpdate::Some(&[self.pid]), false, kind);
        let process = self.system.process(self.pid)?;
        let cpu_ms = process.accumulated_cpu_time();
        let rss = process.memory();
        let now = Instant::now();
        let mut cpu_percent = None;
        if let (Some(prev_cpu), Some(prev_wall)) = (self.last_cpu_ms, self.last_wall) {
            let wall_ms = now.saturating_duration_since(prev_wall).as_secs_f64() * 1000.0;
            if wall_ms >= 50.0 {
                let delta_cpu = cpu_ms.saturating_sub(prev_cpu) as f64;
                // accumulated_cpu_time is in CPU-milliseconds; % of one logical core.
                cpu_percent = Some(delta_cpu / wall_ms * 100.0);
                self.last_cpu_ms = Some(cpu_ms);
                self.last_wall = Some(now);
            }
        } else {
            self.last_cpu_ms = Some(cpu_ms);
            self.last_wall = Some(now);
        }
        Some((cpu_percent, Some(rss)))
    }
}

pub fn fmt_opt(value: Option<f64>, digits: usize, suffix: &str) -> String {
    match value {
        Some(v) => format!("{v:.digits$}{suffix}"),
        None => "—".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn presentation_reports_correlate_multiple_inflight_frames() {
        let start = Instant::now();
        let mut metrics = MetricsState::new(true);
        metrics.record_content_change(start);
        metrics.on_frame_encoded(1, start + Duration::from_millis(2));
        metrics.record_content_change(start + Duration::from_millis(3));
        metrics.on_frame_encoded(2, start + Duration::from_millis(5));

        metrics.on_frame_presented(1, Some(start + Duration::from_millis(10)));
        assert_eq!(metrics.event_to_display_ms(), Some(10.0));
        metrics.on_frame_presented(2, Some(start + Duration::from_millis(18)));
        assert_eq!(metrics.event_to_display_ms(), Some(15.0));
    }
}
