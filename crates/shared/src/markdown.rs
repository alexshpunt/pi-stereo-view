//! Shared Markdown parser so Rune and GPUI render the same block structure.

use pulldown_cmark::{CodeBlockKind, Event, HeadingLevel, Options, Parser, Tag, TagEnd};

#[derive(serde::Serialize, Clone, Debug, PartialEq, Eq, Default)]
pub struct InlineSpan {
    pub text: String,
    pub bold: bool,
    pub italic: bool,
    pub code: bool,
    pub strike: bool,
    pub href: Option<String>,
}

impl InlineSpan {
    fn same_style(&self, other: &Self) -> bool {
        self.bold == other.bold
            && self.italic == other.italic
            && self.code == other.code
            && self.strike == other.strike
            && self.href == other.href
    }
}

#[derive(serde::Serialize, Clone, Debug, PartialEq, Eq)]
pub enum MdBlock {
    Paragraph(Vec<InlineSpan>),
    Heading {
        level: u8,
        spans: Vec<InlineSpan>,
    },
    CodeBlock {
        lang: String,
        code: String,
        is_diff: bool,
    },
    List {
        ordered: bool,
        start: u64,
        items: Vec<Vec<InlineSpan>>,
    },
    Quote(Vec<InlineSpan>),
    Rule,
}

pub fn plain_text(spans: &[InlineSpan]) -> String {
    spans.iter().map(|s| s.text.as_str()).collect()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DiffLineKind {
    Added,
    Removed,
    Hunk,
    Meta,
    Context,
}

pub fn diff_line_kind(line: &str) -> DiffLineKind {
    if line.starts_with("@@") {
        DiffLineKind::Hunk
    } else if line.starts_with("diff ")
        || line.starts_with("index ")
        || line.starts_with("--- ")
        || line.starts_with("+++ ")
        || line.starts_with("new file")
        || line.starts_with("deleted file")
        || line.starts_with("rename ")
        || line.starts_with("similarity ")
    {
        DiffLineKind::Meta
    } else if line.starts_with('+') {
        DiffLineKind::Added
    } else if line.starts_with('-') {
        DiffLineKind::Removed
    } else {
        DiffLineKind::Context
    }
}

#[derive(Default)]
struct InlineState {
    bold: usize,
    italic: usize,
    strike: usize,
    links: Vec<String>,
}

impl InlineState {
    fn span(&self, text: &str) -> InlineSpan {
        InlineSpan {
            text: text.to_string(),
            bold: self.bold > 0,
            italic: self.italic > 0,
            code: false,
            strike: self.strike > 0,
            href: self.links.last().cloned(),
        }
    }
}

struct ListAccum {
    ordered: bool,
    start: u64,
    items: Vec<Vec<InlineSpan>>,
    current: Vec<InlineSpan>,
}

fn push_span(buffer: &mut Vec<InlineSpan>, span: InlineSpan) {
    if span.text.is_empty() {
        return;
    }
    if let Some(last) = buffer.last_mut() {
        if last.same_style(&span) {
            last.text.push_str(&span.text);
            return;
        }
    }
    buffer.push(span);
}

fn push_active(lists: &mut Vec<ListAccum>, current: &mut Vec<InlineSpan>, span: InlineSpan) {
    if let Some(list) = lists.last_mut() {
        push_span(&mut list.current, span);
    } else {
        push_span(current, span);
    }
}

fn heading_level(level: HeadingLevel) -> u8 {
    match level {
        HeadingLevel::H1 => 1,
        HeadingLevel::H2 => 2,
        HeadingLevel::H3 => 3,
        HeadingLevel::H4 => 4,
        HeadingLevel::H5 => 5,
        HeadingLevel::H6 => 6,
    }
}

pub fn parse_markdown(text: &str) -> Vec<MdBlock> {
    let mut options = Options::empty();
    options.insert(Options::ENABLE_STRIKETHROUGH);
    let parser = Parser::new_ext(text, options);

    let mut blocks: Vec<MdBlock> = Vec::new();
    let mut current: Vec<InlineSpan> = Vec::new();
    let mut inline = InlineState::default();
    let mut quote_depth: usize = 0;
    let mut heading: Option<u8> = None;
    let mut code_block: Option<(String, String)> = None;
    let mut lists: Vec<ListAccum> = Vec::new();

    for event in parser {
        match event {
            Event::Start(tag) => match tag {
                Tag::Paragraph => {
                    if lists.is_empty() {
                        current.clear();
                    }
                }
                Tag::Heading { level, .. } => {
                    current.clear();
                    heading = Some(heading_level(level));
                }
                Tag::BlockQuote(_) => quote_depth += 1,
                Tag::CodeBlock(kind) => {
                    let lang = match kind {
                        CodeBlockKind::Fenced(lang) => lang.to_string(),
                        CodeBlockKind::Indented => String::new(),
                    };
                    code_block = Some((lang, String::new()));
                }
                Tag::List(start) => lists.push(ListAccum {
                    ordered: start.is_some(),
                    start: start.unwrap_or(1),
                    items: Vec::new(),
                    current: Vec::new(),
                }),
                Tag::Item => {
                    if let Some(list) = lists.last_mut() {
                        list.current.clear();
                    }
                }
                Tag::Emphasis => inline.italic += 1,
                Tag::Strong => inline.bold += 1,
                Tag::Strikethrough => inline.strike += 1,
                Tag::Link { dest_url, .. } => inline.links.push(dest_url.to_string()),
                Tag::HtmlBlock => {
                    if lists.is_empty() {
                        current.clear();
                    }
                }
                _ => {}
            },
            Event::End(tag) => match tag {
                TagEnd::Paragraph => {
                    if lists.is_empty() {
                        let spans = std::mem::take(&mut current);
                        if !spans.is_empty() {
                            if quote_depth > 0 {
                                blocks.push(MdBlock::Quote(spans));
                            } else if let Some(level) = heading.take() {
                                blocks.push(MdBlock::Heading { level, spans });
                            } else {
                                blocks.push(MdBlock::Paragraph(spans));
                            }
                        } else {
                            heading = None;
                        }
                    }
                }
                TagEnd::Heading(_) => {
                    let spans = std::mem::take(&mut current);
                    let level = heading.take().unwrap_or(1);
                    if !spans.is_empty() {
                        blocks.push(MdBlock::Heading { level, spans });
                    }
                }
                TagEnd::BlockQuote(_) => quote_depth = quote_depth.saturating_sub(1),
                TagEnd::CodeBlock => {
                    if let Some((lang, code)) = code_block.take() {
                        let lang_lower = lang.to_lowercase();
                        let is_diff = lang_lower == "diff"
                            || lang_lower == "patch"
                            || (!code.is_empty()
                                && code.lines().any(|l| l.starts_with("diff --git"))
                                && code.lines().any(|l| l.starts_with("@@")));
                        blocks.push(MdBlock::CodeBlock {
                            lang,
                            code,
                            is_diff,
                        });
                    }
                }
                TagEnd::List(_) => {
                    if let Some(list) = lists.pop() {
                        if list.ordered || list.items.len() > 0 {
                            if let Some(parent) = lists.last_mut() {
                                for item in &list.items {
                                    if !parent.current.is_empty() {
                                        push_span(
                                            &mut parent.current,
                                            InlineSpan {
                                                text: "\n".into(),
                                                ..Default::default()
                                            },
                                        );
                                    }
                                    for span in item {
                                        push_span(&mut parent.current, span.clone());
                                    }
                                }
                            } else {
                                blocks.push(MdBlock::List {
                                    ordered: list.ordered,
                                    start: list.start,
                                    items: list.items,
                                });
                            }
                        }
                    }
                }
                TagEnd::Item => {
                    if let Some(list) = lists.last_mut() {
                        let spans = std::mem::take(&mut list.current);
                        list.items.push(spans);
                    }
                }
                TagEnd::Emphasis => inline.italic = inline.italic.saturating_sub(1),
                TagEnd::Strong => inline.bold = inline.bold.saturating_sub(1),
                TagEnd::Strikethrough => inline.strike = inline.strike.saturating_sub(1),
                TagEnd::Link => {
                    inline.links.pop();
                }
                TagEnd::HtmlBlock => {
                    if lists.is_empty() {
                        let spans = std::mem::take(&mut current);
                        if !spans.is_empty() {
                            blocks.push(MdBlock::Paragraph(spans));
                        }
                    }
                }
                _ => {}
            },
            Event::Text(text) => {
                if let Some((_, code)) = code_block.as_mut() {
                    code.push_str(&text);
                } else {
                    push_active(&mut lists, &mut current, inline.span(&text));
                }
            }
            Event::Code(text) => {
                let mut span = inline.span(&text);
                span.code = true;
                push_active(&mut lists, &mut current, span);
            }
            Event::SoftBreak => {
                push_active(&mut lists, &mut current, inline.span(" "));
            }
            Event::HardBreak => {
                push_active(&mut lists, &mut current, inline.span("\n"));
            }
            Event::Rule => {
                blocks.push(MdBlock::Rule);
            }
            Event::TaskListMarker(checked) => {
                push_active(
                    &mut lists,
                    &mut current,
                    inline.span(if checked { "[x] " } else { "[ ] " }),
                );
            }
            Event::Html(html) | Event::InlineHtml(html) => {
                if let Some((_, code)) = code_block.as_mut() {
                    code.push_str(&html);
                } else {
                    push_active(&mut lists, &mut current, inline.span(&html));
                }
            }
            _ => {}
        }
    }

    blocks
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_supported_blocks() {
        let blocks = parse_markdown(
            "# Title\n\nHello **bold** and *italic* and `code` with [link](https://example.com).\n\n- one\n- two\n\n> quote\n\n```diff\n@@ -1 +1 @@\n-a\n+b\n```\n\n---\n",
        );
        assert!(matches!(&blocks[0], MdBlock::Heading { level: 1, .. }));
        match &blocks[1] {
            MdBlock::Paragraph(spans) => {
                assert!(spans.iter().any(|s| s.bold && s.text == "bold"));
                assert!(spans.iter().any(|s| s.italic && s.text == "italic"));
                assert!(spans.iter().any(|s| s.code && s.text == "code"));
                assert!(spans
                    .iter()
                    .any(|s| s.href.as_deref() == Some("https://example.com")));
            }
            other => panic!("expected paragraph, got {other:?}"),
        }
        assert!(
            matches!(&blocks[2], MdBlock::List { ordered: false, items, .. } if items.len() == 2)
        );
        assert!(matches!(&blocks[3], MdBlock::Quote(_)));
        match &blocks[4] {
            MdBlock::CodeBlock { code, is_diff, .. } => {
                assert!(*is_diff);
                assert!(code.contains("-a"));
            }
            other => panic!("expected code block, got {other:?}"),
        }
        assert_eq!(blocks[5], MdBlock::Rule);
    }
}
