//! Isolated broker for the real Stereo View GUI v2 renderer.
//!
//! It speaks the pinned mod's `RpcPreviewClient` Unix-socket protocol
//! (`rows` + `ready` JSON lines) and exposes a private control socket used by
//! the companion Playground control mod. It never connects to Pi and never
//! writes a session file. A session is opened read-only in place.

#[cfg(not(unix))]
fn main() {
    eprintln!("lpt3061-gui-v2-host requires a Unix guest (WSL) for AF_UNIX sockets");
    std::process::exit(2);
}

#[cfg(unix)]
fn main() {
    if let Err(error) = unix_main() {
        eprintln!("lpt3061-gui-v2-host: {error}");
        std::process::exit(1);
    }
}

#[cfg(unix)]
mod unix_host {
    use std::fs::{self, OpenOptions};
    use std::io::{BufRead, BufReader, Read, Write};
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::path::{Path, PathBuf};
    use std::sync::mpsc::{self, Receiver, Sender};
    use std::sync::{Arc, Mutex};
    use std::thread;
    use std::time::{Duration, Instant};

    use lpt3057_shared::args::parse_args;
    use lpt3057_shared::gui_v2::{self, ADAPTER, ready_packet, rows_packet};
    use lpt3057_shared::parse_session_file;
    use lpt3057_shared::playback::{MAX_SPEED, MIN_SPEED, Scenario};
    use lpt3057_shared::replay::ReplayController;
    use lpt3057_shared::session_list::{
        SessionEntry, default_fixture_dir, default_pi_sessions_dir, list_sessions,
    };
    use lpt3057_shared::{Session, run_self_check};
    use serde_json::{Value, json};

    struct Config {
        session: PathBuf,
        scenario: Scenario,
        speed: f64,
        rpc_socket: PathBuf,
        control_socket: PathBuf,
        events_log: Option<PathBuf>,
        autoplay: bool,
        fixture_dir: PathBuf,
        sessions_dirs: Vec<PathBuf>,
        source_label: String,
        self_check: bool,
    }

    struct Broker {
        session: Session,
        selected_path: PathBuf,
        controller: ReplayController,
        scenario: Scenario,
        revision: u64,
        broadcast_needed: bool,
        events_log: Option<PathBuf>,
        autoplay: bool,
        events_hash: String,
        rows_hash: String,
        row_count: usize,
        fixture_dir: PathBuf,
        sessions_dirs: Vec<PathBuf>,
        source_label: String,
        open_action_id: u64,
        open_action_at_ms: u64,
        open_rows_at_ms: Option<u64>,
        app_reported_open_frame_ms: Option<f64>,
    }

    enum Register {
        RpcClient(Arc<Mutex<UnixStream>>),
        Disconnected(Arc<Mutex<UnixStream>>),
    }

    fn parse_config() -> Result<Config, String> {
        let argv: Vec<String> = std::env::args().skip(1).collect();
        let (args, _rest) = parse_args(argv)?;
        let fixture_dir = args.fixture_dir.clone().unwrap_or_else(default_fixture_dir);
        let mut session = args.session.clone();
        let mut scenario = args.scenario;
        let mut speed = args.speed;
        let mut rpc_socket: Option<PathBuf> = None;
        let mut control_socket: Option<PathBuf> = None;
        let mut events_log: Option<PathBuf> = None;
        let mut autoplay = args.autoplay;
        let mut self_check = args.self_check;
        let mut source_label = "synthetic fixture; read-only; no Pi process".to_string();
        let mut scan_dir: Option<PathBuf> = None;
        let mut iter = _rest.into_iter();
        while let Some(arg) = iter.next() {
            match arg.as_str() {
                "--rpc-socket" => {
                    rpc_socket = Some(PathBuf::from(
                        iter.next().ok_or("--rpc-socket needs a path")?,
                    ));
                }
                "--control-socket" => {
                    control_socket = Some(PathBuf::from(
                        iter.next().ok_or("--control-socket needs a path")?,
                    ));
                }
                "--events-log" => {
                    events_log = Some(PathBuf::from(
                        iter.next().ok_or("--events-log needs a path")?,
                    ));
                }
                "--source-label" => {
                    source_label = iter.next().ok_or("--source-label needs a value")?;
                }
                "--scan-dir" => {
                    scan_dir = Some(PathBuf::from(iter.next().ok_or("--scan-dir needs a path")?));
                }
                "--autoplay" => autoplay = true,
                "--self-check" => self_check = true,
                "--scenario" => {
                    let value = iter.next().ok_or("--scenario needs a value")?;
                    scenario = Scenario::from_key(&value)
                        .ok_or_else(|| format!("unknown scenario: {value}"))?;
                }
                "--speed" => {
                    let value = iter.next().ok_or("--speed needs a value")?;
                    speed = value
                        .parse()
                        .map_err(|_| format!("invalid --speed: {value}"))?;
                }
                "--session" => {
                    session = Some(PathBuf::from(iter.next().ok_or("--session needs a path")?))
                }
                other => return Err(format!("unknown argument: {other}")),
            }
        }
        if let Some(dir) = &scan_dir {
            let entries = list_sessions(std::slice::from_ref(dir));
            let list: Vec<Value> = entries
                .iter()
                .map(|entry| entry_json(entry, Path::new("")))
                .collect();
            println!("{}", serde_json::to_string(&list).expect("serialize scan"));
            std::process::exit(0);
        }
        if self_check {
            return Ok(Config {
                session: session.unwrap_or_default(),
                scenario,
                speed,
                rpc_socket: PathBuf::new(),
                control_socket: PathBuf::new(),
                events_log: None,
                autoplay,
                fixture_dir,
                sessions_dirs: args.sessions_dirs,
                source_label,
                self_check,
            });
        }
        let session = match session {
            Some(path) => path,
            None => {
                let entries = list_sessions(std::slice::from_ref(&fixture_dir));
                entries
                    .iter()
                    .find(|entry| entry.error.is_none())
                    .map(|entry| entry.path.clone())
                    .ok_or("no readable synthetic fixture session")?
            }
        };
        Ok(Config {
            session,
            scenario,
            speed,
            rpc_socket: rpc_socket.ok_or("--rpc-socket PATH is required")?,
            control_socket: control_socket.ok_or("--control-socket PATH is required")?,
            events_log,
            autoplay,
            fixture_dir,
            sessions_dirs: args.sessions_dirs,
            source_label,
            self_check,
        })
    }

    fn private_socket_path(path: &Path, prefix: &str) -> Result<(), String> {
        let text = path.to_string_lossy();
        if !text.starts_with(&format!("/tmp/{prefix}")) || text.len() < 12 {
            return Err(format!(
                "socket must be under a private /tmp/{prefix}* directory: {text}"
            ));
        }
        let parent = path.parent().ok_or("socket needs a parent directory")?;
        fs::create_dir_all(parent).map_err(|e| format!("create socket dir: {e}"))?;
        let meta = fs::metadata(parent).map_err(|e| format!("stat socket dir: {e}"))?;
        if !meta.is_dir() {
            return Err("socket parent is not a directory".into());
        }
        fs::set_permissions(parent, fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("chmod socket dir: {e}"))?;
        if path.exists() {
            fs::remove_file(path).map_err(|e| format!("remove stale socket: {e}"))?;
        }
        Ok(())
    }

    fn write_json_line(stream: &Arc<Mutex<UnixStream>>, value: &Value) -> std::io::Result<()> {
        let mut line = serde_json::to_vec(value).expect("serialize packet");
        line.push(b'\n');
        let mut guard = stream.lock().unwrap_or_else(|e| e.into_inner());
        guard.write_all(&line)?;
        guard.flush()
    }

    fn entry_json(entry: &SessionEntry, selected: &Path) -> Value {
        json!({
            "path": entry.path.to_string_lossy(),
            "label": entry.label,
            "bytes": entry.bytes,
            "sizeText": entry.size_text(),
            "messageCount": entry.message_count,
            "error": entry.error,
            "selected": entry.path == selected,
        })
    }

    fn selected_entry(path: &Path, session: &Session) -> SessionEntry {
        let bytes = fs::metadata(path).map(|m| m.len()).unwrap_or(session.bytes);
        SessionEntry {
            path: path.to_path_buf(),
            label: if session.title.trim().is_empty() {
                path.file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("session")
                    .to_string()
            } else {
                session.title.clone()
            },
            bytes,
            message_count: Some(session.messages.len()),
            error: None,
        }
    }

    impl Broker {
        fn rows(&self) -> Vec<Value> {
            let streaming = self.scenario != Scenario::History
                && self.controller.applied_tokens() < self.controller.max_tokens();
            gui_v2::build_rows(&self.session, &self.controller, self.revision, streaming)
        }

        fn busy(&self) -> bool {
            self.scenario != Scenario::History && self.controller.player.playing
        }

        fn status(&self) -> Value {
            let max_tokens = self.controller.max_tokens();
            let applied = self.controller.applied_tokens();
            json!({
                "ok": true,
                "adapter": ADAPTER,
                "sessionPath": self.selected_path.to_string_lossy(),
                "sessionBytes": self.session.bytes,
                "sessionMessages": self.session.messages.len(),
                "scenario": self.scenario.key(),
                "scenarioLabel": self.scenario.label(),
                "speed": self.controller.player.speed,
                "minSpeed": MIN_SPEED,
                "maxSpeed": MAX_SPEED,
                "playing": self.busy(),
                "status": self.controller.status(),
                "tokens": applied,
                "maxTokens": max_tokens,
                "progress": self.controller.progress(),
                "revision": self.revision,
                "rows": self.row_count,
                "eventsHash": self.events_hash,
                "rowsHash": self.rows_hash,
                "source": self.source_label,
                "nowMs": now_ms(),
                "openActionId": self.open_action_id,
                "openActionAtMs": self.open_action_at_ms,
                "openRowsAtMs": self.open_rows_at_ms,
                "appReportedOpenFrameMs": self.app_reported_open_frame_ms,
            })
        }

        fn sessions_json(&self) -> Value {
            let mut dirs = vec![self.fixture_dir.clone()];
            dirs.extend(self.sessions_dirs.iter().cloned());
            let mut entries = list_sessions(&dirs);
            if !entries.iter().any(|entry| entry.path == self.selected_path) {
                entries.push(selected_entry(&self.selected_path, &self.session));
            }
            let list: Vec<Value> = entries
                .iter()
                .map(|entry| entry_json(entry, &self.selected_path))
                .collect();
            Value::Array(list)
        }

        fn log(&mut self, value: Value) {
            // Explicit opt-in debug log only. Never called with transcript
            // content and disabled by default for real saved sessions.
            if let Some(path) = &self.events_log {
                let mut line = serde_json::to_vec(&value).expect("serialize log");
                line.push(b'\n');
                if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
                    let _ = file.write_all(&line);
                    let _ = file.flush();
                }
            }
        }

        fn rebuild_scenario(&mut self, scenario: Scenario) {
            let speed = self.controller.player.speed;
            self.scenario = scenario;
            self.controller = ReplayController::new(self.session.clone(), scenario);
            self.controller.set_speed(speed);
            if scenario != Scenario::History && self.autoplay {
                if !self.controller.player.playing {
                    self.controller.toggle_play();
                }
            }
            self.broadcast_needed = true;
        }

        fn allowed_roots(&self) -> Vec<PathBuf> {
            let mut roots = Vec::new();
            if let Ok(p) = fs::canonicalize(&self.fixture_dir) {
                roots.push(p);
            }
            for dir in &self.sessions_dirs {
                if let Ok(p) = fs::canonicalize(dir) {
                    roots.push(p);
                }
            }
            if let Some(dir) = default_pi_sessions_dir() {
                if let Ok(p) = fs::canonicalize(dir) {
                    roots.push(p);
                }
            }
            if let Ok(p) = fs::canonicalize(&self.selected_path) {
                roots.push(p);
            }
            roots.sort();
            roots.dedup();
            roots
        }

        fn open_session(&mut self, path: &str) -> Result<(), String> {
            let open_started_ms = now_ms();
            let canonical =
                fs::canonicalize(path).map_err(|e| format!("cannot open session: {e}"))?;
            let metadata =
                fs::metadata(&canonical).map_err(|e| format!("cannot stat session: {e}"))?;
            if !metadata.is_file() {
                return Err("session path is not a regular file".into());
            }
            if canonical
                .extension()
                .and_then(|e| e.to_str())
                .is_none_or(|e| !e.eq_ignore_ascii_case("jsonl"))
            {
                return Err("session path is not a .jsonl file".into());
            }
            let roots = self.allowed_roots();
            if !roots.iter().any(|root| canonical.starts_with(root)) {
                return Err("session path is outside the scanned read-only folders".into());
            }
            let session =
                parse_session_file(&canonical).map_err(|e| format!("parse session: {e}"))?;
            let events_hash = gui_v2::adapter_events_hash(&session);
            let rows_hash = gui_v2::canonical_rows_hash(&session);
            let speed = self.controller.player.speed;
            let scenario = self.scenario;
            let mut controller = ReplayController::new(session.clone(), scenario);
            controller.set_speed(speed);
            if scenario != Scenario::History && self.autoplay && !controller.player.playing {
                controller.toggle_play();
            }
            self.session = session;
            self.selected_path = canonical;
            self.controller = controller;
            self.events_hash = events_hash;
            self.rows_hash = rows_hash;
            self.broadcast_needed = true;
            self.row_count = self.rows().len();
            self.open_action_id += 1;
            self.open_action_at_ms = open_started_ms;
            self.open_rows_at_ms = Some(now_ms());
            self.app_reported_open_frame_ms = None;
            Ok(())
        }

        fn apply_control(&mut self, request: &Value) -> Value {
            let op = request.get("op").and_then(Value::as_str).unwrap_or("");
            let mut changed = false;
            let mut error: Option<String> = None;
            let mut with_sessions = false;
            match op {
                "status" => {}
                "open-frame-report" => {
                    let id = request
                        .get("openActionId")
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    let ms = request.get("ms").and_then(Value::as_f64);
                    if id == self.open_action_id {
                        if let Some(ms) = ms.filter(|v| v.is_finite() && *v >= 0.0 && *v <= 60000.0)
                        {
                            self.app_reported_open_frame_ms = Some(ms);
                        } else {
                            error = Some("open-frame-report needs a finite ms".into());
                        }
                    } else {
                        error = Some("open-frame-report is for a stale open action".into());
                    }
                }
                "sessions" => {
                    with_sessions = true;
                }
                "scan" => {
                    if let Some(dir) = default_pi_sessions_dir() {
                        if !self.sessions_dirs.iter().any(|existing| existing == &dir) {
                            self.sessions_dirs.push(dir);
                        }
                    }
                    with_sessions = true;
                }
                "open" => {
                    let path = request.get("path").and_then(Value::as_str).unwrap_or("");
                    if path.is_empty() {
                        error = Some("open needs a path".into());
                    } else {
                        match self.open_session(path) {
                            Ok(()) => {
                                changed = true;
                                with_sessions = true;
                            }
                            Err(message) => error = Some(message),
                        }
                    }
                }
                "play" => {
                    if self.scenario != Scenario::History && !self.controller.player.playing {
                        changed = self.controller.toggle_play();
                    }
                }
                "pause" => {
                    changed = self.controller.pause();
                }
                "toggle" => {
                    changed = self.controller.toggle_play();
                }
                "restart" => {
                    changed = self.controller.restart();
                }
                "seek" => {
                    let fraction = request
                        .get("fraction")
                        .and_then(Value::as_f64)
                        .unwrap_or(0.0);
                    changed = self.controller.seek_fraction(fraction as f32);
                }
                "speed" => {
                    let speed = request.get("value").and_then(Value::as_f64).unwrap_or(80.0);
                    changed = self.controller.set_speed(speed);
                    if changed {
                        self.broadcast_needed = true;
                    }
                }
                "scenario" => {
                    let key = request.get("value").and_then(Value::as_str).unwrap_or("");
                    match Scenario::from_key(key) {
                        Some(scenario) => {
                            self.rebuild_scenario(scenario);
                            changed = true;
                        }
                        None => error = Some(format!("unknown scenario: {key}")),
                    }
                }
                "quit" => {
                    self.log(json!({"at": now_ms(), "op": "quit"}));
                    let status = self.status();
                    thread::spawn(|| {
                        thread::sleep(Duration::from_millis(80));
                        std::process::exit(0);
                    });
                    return json!({"ok": true, "quitting": true, "status": status});
                }
                other => error = Some(format!("unknown control op: {other}")),
            }
            if let Some(message) = error {
                let status = self.status();
                return json!({"ok": false, "error": message, "status": status});
            }
            if changed {
                self.broadcast_needed = true;
                if op != "open" {
                    // Keep the cached row count in sync for seek/scenario/speed
                    // without building the full row list on every status poll.
                    self.row_count = self.rows().len();
                }
                self.log(json!({
                    "at": now_ms(),
                    "op": op,
                    "scenario": self.scenario.key(),
                    "speed": self.controller.player.speed,
                    "playing": self.controller.player.playing,
                    "tokens": self.controller.applied_tokens(),
                    "maxTokens": self.controller.max_tokens()
                }));
            }
            let status = self.status();
            let mut object = status.as_object().cloned().unwrap_or_default();
            object.insert("changed".into(), json!(changed));
            if with_sessions {
                object.insert("sessions".into(), self.sessions_json());
            }
            Value::Object(object)
        }
    }

    fn now_ms() -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    }

    fn spawn_rpc_reader(
        stream: UnixStream,
        tx: Sender<Register>,
        history_rows: Arc<Mutex<Vec<Value>>>,
    ) {
        let stream = Arc::new(Mutex::new(stream));
        let thread_stream = Arc::clone(&stream);
        thread::spawn(move || {
            let reader_stream = match thread_stream
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .try_clone()
            {
                Ok(s) => s,
                Err(_) => return,
            };
            let mut reader = BufReader::new(reader_stream);
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) => break,
                    Ok(_) => {
                        let value =
                            serde_json::from_str::<Value>(line.trim()).unwrap_or(Value::Null);
                        let op = value.get("op").and_then(Value::as_str).unwrap_or("");
                        if op == "subscribe" {
                            let _ = tx.send(Register::RpcClient(Arc::clone(&thread_stream)));
                        } else if let Some(rq) = value.get("rq") {
                            let reply = match op {
                                "history-full" => json!({
                                    "type": "response", "rq": rq,
                                    "result": {"error": "Saved session replay exposes the rows only."}
                                }),
                                "history-page" => {
                                    let rows =
                                        history_rows.lock().unwrap_or_else(|e| e.into_inner());
                                    let total = rows.len();
                                    let requested = value
                                        .get("start")
                                        .and_then(Value::as_u64)
                                        .map(|v| (v as usize).min(total))
                                        .unwrap_or(0);
                                    let start = if value.get("kind").and_then(Value::as_str)
                                        == Some("at")
                                    {
                                        requested
                                    } else {
                                        0
                                    };
                                    let slice: &[Value] = if start == 0 {
                                        &rows[..]
                                    } else {
                                        &rows[start..]
                                    };
                                    let first = slice
                                        .first()
                                        .and_then(|r| r.get("id"))
                                        .cloned()
                                        .unwrap_or(Value::Null);
                                    let last = slice
                                        .last()
                                        .and_then(|r| r.get("id"))
                                        .cloned()
                                        .unwrap_or(Value::Null);
                                    json!({
                                        "type": "response", "rq": rq,
                                        "result": {
                                            "sessionId": "saved-session-replay",
                                            "branch": 0,
                                            "start": start,
                                            "total": total,
                                            "sourceCount": slice.len(),
                                            "first": first,
                                            "last": last,
                                            "omitted": 0,
                                            "rows": slice
                                        }
                                    })
                                }
                                "tool" => {
                                    let id = value.get("id").and_then(Value::as_str).unwrap_or("");
                                    let rows =
                                        history_rows.lock().unwrap_or_else(|e| e.into_inner());
                                    let row = rows
                                        .iter()
                                        .find(|r| r.get("id").and_then(Value::as_str) == Some(id));
                                    let result = if let Some(row) = row {
                                        json!({
                                            "id": id,
                                            "name": row.get("name").cloned().unwrap_or(Value::Null),
                                            "status": row.get("status").cloned().unwrap_or(Value::Null),
                                            "args": row.get("args").cloned().unwrap_or(Value::Null),
                                            "content": row.pointer("/result/content").cloned().unwrap_or_else(|| json!([])),
                                            "details": row.pointer("/result/details").cloned().unwrap_or(Value::Null),
                                            "truncated": false
                                        })
                                    } else {
                                        json!({"error": "Tool call not found."})
                                    };
                                    json!({"type": "response", "rq": rq, "result": result})
                                }
                                "copy" | "copy-tool" => json!({
                                    "type": "response", "rq": rq,
                                    "result": {"error": "Copy is unavailable in the read-only replay."}
                                }),
                                _ => json!({"type": "response", "rq": rq, "result": {}}),
                            };
                            let _ = write_json_line(&thread_stream, &reply);
                        }
                    }
                    Err(_) => break,
                }
            }
            let _ = tx.send(Register::Disconnected(thread_stream));
        });
    }

    struct ControlClient {
        stream: UnixStream,
        buffer: String,
    }

    fn broadcast(broker: &mut Broker, clients: &mut Vec<Arc<Mutex<UnixStream>>>, send_rows: bool) {
        if send_rows {
            broker.revision += 1;
        }
        let rows = broker.rows();
        broker.row_count = rows.len();
        let packets = [
            if send_rows {
                Some(rows_packet(&rows))
            } else {
                None
            },
            Some(ready_packet(&rows, broker.revision, broker.busy())),
        ];
        for packet in packets.into_iter().flatten() {
            clients.retain(|client| write_json_line(client, &packet).is_ok());
        }
    }

    pub fn unix_main() -> Result<(), String> {
        let config = parse_config()?;
        if config.self_check {
            let dir = config.fixture_dir;
            let line = run_self_check("gui-v2-host", &dir)?;
            println!("{line}");
            return Ok(());
        }

        let selected_path =
            fs::canonicalize(&config.session).map_err(|e| format!("session path: {e}"))?;
        let session =
            parse_session_file(&selected_path).map_err(|e| format!("parse session: {e}"))?;
        let events_hash = gui_v2::adapter_events_hash(&session);
        let rows_hash = gui_v2::canonical_rows_hash(&session);
        let mut controller = ReplayController::new(session.clone(), config.scenario);
        controller.set_speed(config.speed);
        if config.scenario != Scenario::History && config.autoplay {
            controller.toggle_play();
        }

        private_socket_path(&config.rpc_socket, "pi-rpc-preview-")?;
        private_socket_path(&config.control_socket, "lpt3061-")?;
        let rpc_listener = UnixListener::bind(&config.rpc_socket)
            .map_err(|e| format!("bind {}: {e}", config.rpc_socket.display()))?;
        rpc_listener
            .set_nonblocking(true)
            .map_err(|e| format!("nonblocking RPC listener: {e}"))?;
        let control_listener = UnixListener::bind(&config.control_socket)
            .map_err(|e| format!("bind {}: {e}", config.control_socket.display()))?;
        control_listener
            .set_nonblocking(true)
            .map_err(|e| format!("nonblocking control listener: {e}"))?;

        let initial_rows = gui_v2::build_rows(
            &session,
            &controller,
            0,
            config.scenario != Scenario::History && controller.player.playing,
        );
        let mut broker = Broker {
            session,
            selected_path,
            controller,
            scenario: config.scenario,
            revision: 0,
            broadcast_needed: false,
            events_log: config.events_log.clone(),
            autoplay: config.autoplay,
            events_hash: events_hash.clone(),
            rows_hash: rows_hash.clone(),
            row_count: initial_rows.len(),
            fixture_dir: config.fixture_dir,
            sessions_dirs: config.sessions_dirs,
            source_label: config.source_label,
            open_action_id: 0,
            open_action_at_ms: now_ms(),
            open_rows_at_ms: Some(now_ms()),
            app_reported_open_frame_ms: None,
        };
        broker.log(json!({
            "at": now_ms(),
            "event": "start",
            "adapter": ADAPTER,
            "scenario": config.scenario.key(),
            "speed": config.speed,
            "eventsHash": events_hash,
            "rowsHash": rows_hash
        }));
        let broker = Arc::new(Mutex::new(broker));
        let history_rows = Arc::new(Mutex::new(initial_rows));

        let (tx, rx): (Sender<Register>, Receiver<Register>) = mpsc::channel();
        let rpc_history_rows = Arc::clone(&history_rows);
        thread::spawn(move || {
            loop {
                match rpc_listener.accept() {
                    Ok((stream, _)) => {
                        spawn_rpc_reader(stream, tx.clone(), Arc::clone(&rpc_history_rows))
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => thread::sleep(Duration::from_millis(50)),
                }
            }
        });

        let mut clients: Vec<Arc<Mutex<UnixStream>>> = Vec::new();
        let mut control_clients: Vec<ControlClient> = Vec::new();
        let mut last = Instant::now();
        loop {
            // Short-lived JSON-line control requests are serviced on this thread
            // because the shared ReplayController holds non-Send cached view state.
            while let Ok((stream, _)) = control_listener.accept() {
                let _ = stream.set_nonblocking(true);
                control_clients.push(ControlClient {
                    stream,
                    buffer: String::new(),
                });
            }
            let mut control_index = 0;
            while control_index < control_clients.len() {
                let mut bytes = [0u8; 8192];
                let mut disconnect = false;
                match control_clients[control_index].stream.read(&mut bytes) {
                    Ok(0) => disconnect = true,
                    Ok(n) => {
                        control_clients[control_index]
                            .buffer
                            .push_str(&String::from_utf8_lossy(&bytes[..n]));
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {}
                    Err(_) => disconnect = true,
                }
                if let Some(newline) = control_clients[control_index].buffer.find('\n') {
                    let line = control_clients[control_index].buffer[..newline].to_string();
                    let request: Value = serde_json::from_str(line.trim())
                        .unwrap_or_else(|_| json!({"op": "status"}));
                    let response = {
                        let mut guard = broker.lock().unwrap_or_else(|e| e.into_inner());
                        guard.apply_control(&request)
                    };
                    let stream = &mut control_clients[control_index].stream;
                    let _ = stream.set_nonblocking(false);
                    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));
                    if let Ok(mut payload) = serde_json::to_vec(&response) {
                        payload.push(b'\n');
                        let _ = stream.write_all(&payload);
                        let _ = stream.flush();
                    }
                    disconnect = true;
                }
                if disconnect {
                    control_clients.remove(control_index);
                } else {
                    control_index += 1;
                }
            }
            while let Ok(register) = rx.try_recv() {
                match register {
                    Register::RpcClient(client) => {
                        let (rows, ready) = {
                            let mut guard = broker.lock().unwrap_or_else(|e| e.into_inner());
                            let rows = guard.rows();
                            guard.row_count = rows.len();
                            *history_rows.lock().unwrap_or_else(|e| e.into_inner()) = rows.clone();
                            (
                                rows_packet(&rows),
                                ready_packet(&rows, guard.revision, guard.busy()),
                            )
                        };
                        let _ = write_json_line(&client, &rows);
                        let _ = write_json_line(&client, &ready);
                        clients.push(client);
                    }
                    Register::Disconnected(client) => {
                        clients.retain(|item| !Arc::ptr_eq(item, &client));
                    }
                }
            }
            let dt = last.elapsed().as_secs_f64();
            last = Instant::now();
            let (content_changed, need_broadcast, rows_changed) = {
                let mut guard = broker.lock().unwrap_or_else(|e| e.into_inner());
                let playing_before = guard.controller.player.playing;
                let scenarios = guard.scenario;
                let changed = if scenarios == Scenario::History {
                    let _ = guard.controller.tick(dt);
                    false
                } else {
                    guard.controller.tick(dt)
                };
                if changed {
                    guard.broadcast_needed = true;
                }
                let ended = playing_before && !guard.controller.player.playing;
                let need = guard.broadcast_needed || ended;
                let rows_changed = changed || guard.broadcast_needed || ended;
                guard.broadcast_needed = false;
                (changed, need, rows_changed)
            };
            if need_broadcast {
                let mut guard = broker.lock().unwrap_or_else(|e| e.into_inner());
                broadcast(&mut guard, &mut clients, rows_changed || content_changed);
                *history_rows.lock().unwrap_or_else(|e| e.into_inner()) = guard.rows();
                if guard.scenario != Scenario::History && !guard.controller.player.playing {
                    let scenario = guard.scenario.key();
                    let tokens = guard.controller.applied_tokens();
                    let max_tokens = guard.controller.max_tokens();
                    let revision = guard.revision;
                    guard.log(json!({
                        "at": now_ms(),
                        "event": "state",
                        "scenario": scenario,
                        "playing": false,
                        "tokens": tokens,
                        "maxTokens": max_tokens,
                        "revision": revision
                    }));
                }
            }
            thread::sleep(Duration::from_millis(10));
        }
    }
}

#[cfg(unix)]
use unix_host::unix_main;
