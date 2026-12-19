//! Shared CLI arguments for the two engine binaries.

use std::path::PathBuf;

use crate::playback::Scenario;

#[derive(Clone, Debug)]
pub struct AppArgs {
    pub fixture_dir: Option<PathBuf>,
    pub sessions_dirs: Vec<PathBuf>,
    pub session: Option<PathBuf>,
    pub scenario: Scenario,
    pub speed: f64,
    pub autoplay: bool,
    /// Optional output path for the app-reported first-frame-after-open probe.
    pub open_probe: Option<PathBuf>,
    pub dump_events: bool,
    pub dump_gui_v2_events: bool,
    pub dump_gui_v2_rows: bool,
    pub self_check: bool,
    pub engine_switch_argv: Vec<String>,
}

impl Default for AppArgs {
    fn default() -> Self {
        Self {
            fixture_dir: None,
            sessions_dirs: Vec::new(),
            session: None,
            scenario: Scenario::Streaming,
            speed: crate::playback::DEFAULT_SPEED,
            autoplay: false,
            open_probe: None,
            dump_events: false,
            dump_gui_v2_events: false,
            dump_gui_v2_rows: false,
            self_check: false,
            engine_switch_argv: Vec::new(),
        }
    }
}

/// Parses app-owned flags and returns `(AppArgs, remaining_args_for_toolkit)`.
pub fn parse_args<I: IntoIterator<Item = String>>(
    args: I,
) -> Result<(AppArgs, Vec<String>), String> {
    let mut parsed = AppArgs::default();
    let mut remaining = Vec::new();
    let mut iter = args.into_iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--fixtures-dir" => {
                let value = iter.next().ok_or("--fixtures-dir needs a path")?;
                parsed.fixture_dir = Some(PathBuf::from(value));
            }
            "--sessions-dir" => {
                let value = iter.next().ok_or("--sessions-dir needs a path")?;
                parsed.sessions_dirs.push(PathBuf::from(value));
            }
            "--session" => {
                let value = iter.next().ok_or("--session needs a path")?;
                parsed.session = Some(PathBuf::from(value));
            }
            "--scenario" => {
                let value = iter
                    .next()
                    .ok_or("--scenario needs streaming|history|mixed")?;
                parsed.scenario = Scenario::from_key(&value)
                    .ok_or_else(|| format!("unknown scenario: {value}"))?;
            }
            "--speed" => {
                let value = iter.next().ok_or("--speed needs tokens/s")?;
                parsed.speed = value
                    .parse::<f64>()
                    .map_err(|_| format!("invalid --speed value: {value}"))?;
            }
            "--autoplay" => {
                parsed.autoplay = true;
            }
            "--open-probe" => {
                let value = iter.next().ok_or("--open-probe needs a path")?;
                parsed.open_probe = Some(PathBuf::from(value));
            }
            "--events" => {
                parsed.dump_events = true;
            }
            "--gui-v2-events" => {
                parsed.dump_gui_v2_events = true;
            }
            "--gui-v2-rows" => {
                parsed.dump_gui_v2_rows = true;
            }
            "--self-check" => {
                parsed.self_check = true;
            }
            _ => {
                if let Some(value) = arg.strip_prefix("--session=") {
                    parsed.session = Some(PathBuf::from(value));
                } else if let Some(value) = arg.strip_prefix("--scenario=") {
                    parsed.scenario = Scenario::from_key(value)
                        .ok_or_else(|| format!("unknown scenario: {value}"))?;
                } else if let Some(value) = arg.strip_prefix("--speed=") {
                    parsed.speed = value
                        .parse::<f64>()
                        .map_err(|_| format!("invalid --speed value: {value}"))?;
                } else if let Some(value) = arg.strip_prefix("--fixtures-dir=") {
                    parsed.fixture_dir = Some(PathBuf::from(value));
                } else if let Some(value) = arg.strip_prefix("--sessions-dir=") {
                    parsed.sessions_dirs.push(PathBuf::from(value));
                } else {
                    remaining.push(arg);
                }
            }
        }
    }
    parsed.engine_switch_argv = remaining.clone();
    Ok((parsed, remaining))
}
