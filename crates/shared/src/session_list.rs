//! Session sidebar listing: path, byte size and displayed message count.

use std::fs;
use std::path::{Path, PathBuf};

use crate::parser::parse_session_file;

#[derive(Clone, Debug)]
pub struct SessionEntry {
    pub path: PathBuf,
    pub label: String,
    pub bytes: u64,
    pub message_count: Option<usize>,
    pub error: Option<String>,
}

impl SessionEntry {
    pub fn size_text(&self) -> String {
        let bytes = crate::model::human_bytes(self.bytes);
        match (&self.error, self.message_count) {
            (Some(_), _) => format!("{bytes} · Read error"),
            (None, Some(count)) => format!("{bytes} · {count} messages"),
            (None, None) => format!("{bytes} · —"),
        }
    }
}

pub fn list_sessions(dirs: &[PathBuf]) -> Vec<SessionEntry> {
    let mut files = Vec::new();
    for dir in dirs {
        collect_jsonl(dir, &mut files);
    }
    files.sort();
    files.dedup();
    let threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1)
        .min(8)
        .min(files.len().max(1));
    if threads <= 1 {
        return files.into_iter().map(entry_for_path).collect();
    }
    let chunk = files.len().div_ceil(threads);
    let mut entries: Vec<SessionEntry> = Vec::with_capacity(files.len());
    std::thread::scope(|scope| {
        let handles: Vec<_> = files
            .chunks(chunk)
            .map(|part| {
                scope.spawn(move || part.iter().cloned().map(entry_for_path).collect::<Vec<_>>())
            })
            .collect();
        for handle in handles {
            entries.extend(handle.join().unwrap_or_default());
        }
    });
    entries
}

fn entry_for_path(path: PathBuf) -> SessionEntry {
    let bytes = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    let label = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("session")
        .to_string();
    match parse_session_file(&path) {
        Ok(session) => SessionEntry {
            path,
            label: if session.title.trim().is_empty() {
                label
            } else {
                session.title
            },
            bytes,
            message_count: Some(session.messages.len()),
            error: None,
        },
        Err(error) => SessionEntry {
            path,
            label,
            bytes,
            message_count: None,
            error: Some(error.to_string()),
        },
    }
}

fn collect_jsonl(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let file_type = match entry.file_type() {
            Ok(t) => t,
            Err(_) => continue,
        };
        if file_type.is_dir() {
            collect_jsonl(&path, out);
        } else if file_type.is_file()
            && path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("jsonl"))
        {
            out.push(path);
        }
    }
}

pub fn default_fixture_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("LPT3057_FIXTURES_DIR") {
        return PathBuf::from(dir);
    }
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let candidate = cwd.join("fixtures");
    if candidate.is_dir() {
        return candidate;
    }
    // When launched from target/debug via cargo run the cwd is the workspace crates dir;
    // walk up a few levels looking for fixtures/.
    let mut probe = cwd.clone();
    for _ in 0..4 {
        let candidate = probe.join("fixtures");
        if candidate.is_dir() {
            return candidate;
        }
        if !probe.pop() {
            break;
        }
    }
    cwd.join("fixtures")
}

pub fn default_pi_sessions_dir() -> Option<PathBuf> {
    if let Ok(dir) = std::env::var("PI_SESSIONS_DIR") {
        if !dir.trim().is_empty() {
            return Some(PathBuf::from(dir));
        }
    }
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?;
    let path = PathBuf::from(home)
        .join(".pi")
        .join("agent")
        .join("sessions");
    if path.is_dir() {
        Some(path)
    } else {
        None
    }
}
