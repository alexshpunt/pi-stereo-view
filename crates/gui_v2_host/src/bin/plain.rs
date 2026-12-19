//! Read-only JSONL bridge. Only the isolated Core starts this process.
use lpt3057_shared::{Block, list_sessions, parse_session_file, tokenize};
use serde_json::json;
use std::io::{self, BufRead, Write};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let (args, _) = lpt3057_shared::args::parse_args(std::env::args().skip(1))?;
    let selected = args.session.ok_or("missing --session")?.canonicalize()?;
    let mut entries = list_sessions(&args.sessions_dirs);
    entries.retain(|entry| entry.message_count.is_some_and(|count| count > 0));
    let index = entries
        .iter()
        .position(|entry| entry.path == selected)
        .ok_or("invalid selection")?;
    entries.swap(0, index);
    let mut output = io::stdout().lock();
    for entry in &entries {
        writeln!(
            output,
            "{}",
            json!({"title":entry.label, "meta":entry.size_text()})
        )?;
    }
    writeln!(output, "{{\"ready\":true}}")?;
    output.flush()?;
    for line in io::stdin().lock().lines() {
        let index: usize = line?.parse()?;
        let session = parse_session_file(&entries.get(index).ok_or("invalid index")?.path)?;
        for message in session.messages {
            for block in message.blocks {
                let name = match &block {
                    Block::ToolCall { name, .. } | Block::ToolOutput { name, .. } => name.as_str(),
                    Block::Image { mime } => mime.as_str(),
                    _ => "",
                };
                writeln!(
                    output,
                    "{}",
                    json!({"role":message.role.key(), "kind":block.kind().key(), "name":name})
                )?;
                let tokens = tokenize(block.text());
                for chunk in tokens.chunks(512) {
                    writeln!(output, "{}", json!({"tokens":chunk}))?;
                }
            }
        }
        writeln!(output, "{}", json!({"opened":index}))?;
        output.flush()?;
    }
    Ok(())
}
