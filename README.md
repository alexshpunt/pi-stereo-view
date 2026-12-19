# LPT-3057: Pi GUI Renderer Playground

Standalone local research app comparing **Rune** and **GPUI** on the same saved Pi session,
the same replay events, the same rich transcript model and the same metrics arithmetic.
Nothing here integrates with production, opens a live RPC connection or writes to a session
file.

## Windows snapshot (LPT-3061)

See the [numeric benchmark results](docs/lpt-3061-benchmark-conclusions.md). This branch is a standalone snapshot, not an update to the Stereo View extension.

Build the Windows binaries from the repository root with the pinned Rust toolchain:

```powershell
cargo build --release --locked -p lpt3057-rune -p lpt3057-gpui -p lpt3061-quickjs-rune
Copy-Item crates/quickjs_rune/view.js target/release/view.js
.\target\release\lpt3061-quickjs-rune.exe --fixtures-dir fixtures --session fixtures/renderer-notes.jsonl --scenario streaming --speed 1000 --autoplay
```

Run the same QuickJS + Rune binary with `--jit=off` for the interpreter control. For the private-desktop synthetic parity harness, see [its README](scripts/rune_parity/README.md). Provide `PI_NATIVE_DESKTOP_TOOL`, `PI_NATIVE_DESKTOP`, and `PI_NATIVE_WINDOWS_TMP` from your own isolated Windows runner. The Windows build helper also needs `LPT3061_CARGO_CACHE_ROOT` and `LPT3061_WINDOWS_CARGO` as WSL paths.

The isolated pinned Herdr launcher requires `HERDR_APP_EXE`, `LPT3061_INSTALLED_MODS`, and `LPT3061_WINDOWS_SCRATCH` as WSL paths; set `LPT3061_CORE` if the pinned Core is not at `$HOME/.local/bin/herdr-core`. Give each run its own `LPT3061_MARKER` and an existing private Windows scratch directory. Build `lpt3061-gui-v2-host` for Linux and place it in `artifacts/linux/` before using the launcher. No executables or private input data ship with the snapshot.

## Layout

- `crates/shared` — engine-independent, read-only pieces:
  - `parser.rs`: Pi JSONL v1/v3 header + active leaf path (`id`/`parentId`), message and content
    blocks (Markdown, reasoning/thinking, tool calls, tool results, diff from
    `details.diff`/`details.patch`, image placeholders, bash execution, branch/compaction
    summaries, custom messages). Invalid JSON reports the 1-based line.
  - `markdown.rs`: safe `pulldown-cmark` wrapper producing one block model for both renderers
    (headings, paragraphs, bold/italic/strikethrough, inline code, links, lists, blockquotes,
    fenced code, diff fences, rules).
  - `replay.rs`: deterministic tokenizer, ordered event list, JSONL event dump, stateful
    `ReplayController` (Streaming, Mixed, History, seek, restart, speed).
  - `playback.rs`: shared `Player` (default **80 simulator tokens/s**, clamped 1–1000) and
    `FollowState` (tail-follow disengages when the reader scrolls away).
  - `metrics.rs`: rolling FPS, frame interval samples, explicit display-latency vs paint-proxy
    fields, per-process CPU/RAM sampler, 0–50 ms frame graph constants.
  - `view.rs`: cached view model (`Rc`-cached parsed Markdown per source string).
  - `session_list.rs`: fixture and optional `--sessions-dir` scan (path, bytes, message count,
    parse error); default Pi sessions directory is only scanned on the **Scan Pi sessions**
    button click.
  - `selfcheck.rs`: deterministic headless check shared by both binaries.
- `crates/rune_app` → binary `lpt3057-rune` (Rune).
- `crates/gpui_app` → binary `lpt3057-gpui` (GPUI).
- `fixtures/` — solely synthetic sessions:
  - `renderer-notes.jsonl`: two turns with Markdown, headings, inline formatting, list, quote,
    fenced code, diff, reasoning, tool call/output, image placeholder.
  - `release-review.jsonl`: branching v3 session (off-branch message excluded), checklist,
    reasoning/tool call, diff.
  - `empty-session.jsonl`: header only, valid, 0 messages.
  - `invalid-session.jsonl`: truncated JSON, reported as a parse error with line.

No real saved session content is committed, logged or sent to another machine.

## Pinned dependencies

From workspace `Cargo.toml`:

- Rust toolchain `1.99.1` (`rust-toolchain.toml`).
- `rune` git `https://github.com/anomalyco/rune` revision `d832b5b1a5c09cdc3125a9e94a2de6939025200a` (default features).
- `gpui = "=0.3.0"`, `gpui_platform = "=0.3.0"` with `x11` and `wayland` features enabled
  (the platform crate does not enable its Linux display backends by default).
- `vendor/gpui`, `vendor/gpui-macros` and `vendor/gpui_platform_linux` are pinned copies of
  the 0.3.0 crates with two minimal changes: `str::trim_prefix` (unstable in Rust 1.99.1)
  replaced by `str::strip_prefix(..).unwrap_or(..)`, and `std::mem::DropGuard` (unstable
  `drop_guard`) replaced by a local `DropGuard` in GPUI `app.rs`. Workspace
  `[patch.crates-io]` points to these copies so the pinned 0.3.0 versions build on stable
  Rust.
- `pulldown-cmark = "=0.13.6"`.
- `sysinfo = { version = "=0.40.5", default-features = false, features = ["system"] }`.
- `serde = "1"`, `serde_json = "1"`.

`Cargo.lock` is committed with the pinned dependency graph and was produced by the verified
build.

## Build and run (laptop)

Requirements: Linux desktop session with a working graphics stack for the chosen toolkit,
plus the system packages Rune and GPUI need on Linux (X11/Wayland, Vulkan/GL). Build from the
repository root:

```bash
cargo build --release -p lpt3057-rune -p lpt3057-gpui
```

Run either binary against the synthetic fixtures:

```bash
./target/release/lpt3057-rune --fixtures-dir fixtures
./target/release/lpt3057-gpui --fixtures-dir fixtures
```

Both binaries accept the same flags (either `--flag value` or `--flag=value`):

- `--fixtures-dir DIR` — session list directory (default `./fixtures`, or `$LPT3057_FIXTURES_DIR`).
- `--sessions-dir DIR` — extra read-only `.jsonl` folder, repeatable.
- `--session FILE` — session to open at start.
- `--scenario streaming|history|mixed` — scenario at start.
- `--speed N` — simulator tokens/s (clamped 1–1000, default 80).
- `--events` — print the ordered event JSONL for a session and exit (no window).
- `--self-check` — run deterministic checks and print one summary line, exit non-zero on failure.
- Other Rune flags (for example `--snap`, `--tree`) pass through to Rune's CLI in the Rune binary.

Engine switch: **Open in GPUI** in the Rune header, **Open in Rune** in the GPUI header. The
button spawns the sibling binary from the same build directory with the current session,
fixture/sessions directories, scenario and speed, then quits the current window. Both binaries
must be built together. The switch does not claim a global shortcut; the no-Space-key choice
means controls never lose Space activation.

## Comparison procedure

1. Start on the synthetic fixture in **Rune** (`--scenario streaming`). Confirm the session
   sidebar shows size and displayed-message count for the fixtures.
2. Compare the Event log hash from both binaries:
   ```bash
   ./target/release/lpt3057-rune --fixtures-dir fixtures --self-check
   ./target/release/lpt3057-gpui --fixtures-dir fixtures --self-check
   ```
   `events_hash` and `first_fixture_hash` must match; only `engine=` differs.
3. In each engine, open `renderer-notes`, **Streaming**: play/pause, seek, change speed while
   playing, then restart. Check that both show the same tokens and block sequence.
4. Switch to **History** (full transcript, no play) and **Mixed** (history up to and including
   the last user turn, then the reply streams). While streaming in Mixed, scroll up into the
   history: updates must not pull the viewport; **Jump to latest** returns to the tail.
5. Exercise selection: drag-select in Markdown/code/diff, Ctrl/Cmd+A selects the whole
   transcript, Ctrl/Cmd+C copies the selection (GPUI uses its clipboard; Rune uses native
   selection copy). Expand/collapse Reasoning, Tool call, Tool output and Diff headers.
6. Compare telemetry panels: FPS, frame time, graph with fixed **0–50 ms** axis and ticks at
   0 / 16.7 / 33.3 / 50 ms, frames >16.7 ms count, CPU % of one core, RAM RSS, GPU, session
   open time, event→display latency and event→paint proxy. Unavailable signals are labelled
   **Unavailable**; never compare a paint proxy as display latency.
7. Switch engines on the same session/scenario and compare the same actions. Use local real
   sessions only in person on the laptop; never copy them into evidence or remote jobs.

## Measurement definitions, units and boundaries

All signals are process-scoped and only cover synthetic replay actions in this window.

- **Simulator token** (`tokenize`): one contiguous run of non-whitespace characters plus the
  whitespace around it: leading whitespace joins the first token, trailing whitespace stays
  with the preceding token; a whitespace-only block is one token. Emitted `Token` events carry
  the exact text and a 0-based ordinal. At 80 tokens/s, playback advances ~80 such tokens per
  second.
- **Replay scenarios**:
  - `Streaming`: preload only the last user message, then emit events for all messages after it
    (including its own Markdown/reasoning/tool result blocks as streamed).
  - `Mixed`: preload all messages up to and including the last user message, then stream after.
  - `History`: preload the full transcript; no stream, progress 100%, seek/speed disabled.
  - Seek maps 0–100% linearly to the token count, re-applying events deterministically.
- **FPS**: number of intervals between frame callbacks in the rolling last 1.0 s divided by the
  actual time between the first and last callback; `None` when idle (>0.75 s without a frame) or fewer
  than two samples.
- **Frame time**: milliseconds between consecutive frame callbacks. Rune uses `FrameEncoded`
  `Drawn` frame starts (`started()`, fallback callback time); GPUI uses its root `on_children_prepainted`
  callback timestamp. The GPUI value is therefore a **paint/prepaint callback proxy**, not
  guaranteed compositor scanout cadence.
- **Frame graph**: fixed vertical scale 0–50 ms, 72 newest frame intervals, bars coloured
  green ≤16.7 ms, yellow ≤33.3 ms, red >33.3 ms, tick labels 0 / 16.7 / 33.3 / 50 ms.
- **CPU**: process CPU time delta (`sysinfo` accumulated CPU ms) / wall time delta × 100,
  expressed as **% of one logical core** (can exceed 100% with multiple threads).
- **RAM**: process resident set size (`sysinfo::Process::memory()`), formatted as bytes/KiB/MiB,
  labelled RSS.
- **GPU**:
  - Rune: `FrameEncoded::gpu_stats().gpu_us` converted µs→ms when a timer is resolved; else
    **Unavailable**.
  - GPUI: no per-frame GPU timer is exposed; panel shows **Unavailable**.
- **Session open**: wall-clock milliseconds from selecting/loading a session path until the
  parsed model and replay controller are ready (read-only file parse on the UI thread).
- **Event → display**: Rune `FramePresented::presented_at − pending content-change event time`
  in milliseconds, only when `presented_at` is `Some` (platforms with real presentation
  timestamps). On platforms without scanout timestamps, headless, X11 or missing reports the
  panel shows **Unavailable** instead of faking it. GPUI always shows **Unavailable** because
  the toolkit exposes no presentation timestamp.
- **Event → paint**: earliest pending content-change timestamp to the next Rune encoded frame
  or GPUI root prepaint callback, milliseconds. Explicitly labelled **proxy** and never
  labelled display latency.
- **Event tracking**: content-change events are recorded when replay/seek/expand/session
  actions mutate state; idle windows keep the last value.

## Selection, scrolling and collapse behaviour

- All transcript Markdown/code/diff/tool text is selectable; block headers toggle a shared
  per-block expanded state (Diff starts expanded; Reasoning, Tool call, Tool output start
  collapsed). The expansion key is `message_id:block_index`.
- Rune uses its native `.selectable(true)` text with a `.selection_group(true)` transcript.
- GPUI implements a custom `RichText` element using `shape_text` + `WrappedLine::paint`, a
  shared `SelectionStore`, drag selection within a text block, Ctrl/Cmd+A for the whole
  transcript and Ctrl/Cmd+C to copy. This is deliberately documented as block-scoped drag
  selection, not a full multi-block text engine.
- Both engines follow new content at the tail and leave the viewport in place when the reader
  scrolls up. Returning to the tail or **Jump to latest** re-engages follow. GPUI uses the shared
  `FollowState`; Rune uses its native sticky-bottom scroll behavior. Rune does not show a follow
  status because its offset callbacks do not reliably report every sticky-state transition.

## Parser and view notes

- Only the active branch is displayed. Files with no `id`/`parentId` use linear file order.
- Unsupported message roles (`system`, unknown) are skipped; visible Markdown/rich content is
  preserved as one unified `Block` model. Images are placeholders showing the MIME type because
  the playground does not embed image decoding. Unknown content blocks become an explicit
  `[unsupported block: <type>]` Markdown placeholder rather than being dropped silently.
- Markdown parsing is done once per distinct source string and cached as `Rc<Vec<MdBlock>>` via
  `ViewModel`; streaming reparses only the growing block.

## Headless verification

```bash
cargo test -p lpt3057-shared
./target/release/lpt3057-rune --fixtures-dir fixtures --self-check
./target/release/lpt3057-gpui --fixtures-dir fixtures --self-check
./target/release/lpt3057-rune --fixtures-dir fixtures --session fixtures/renderer-notes.jsonl --scenario streaming --events | head
```

`--self-check` verifies parse + deterministic event hashes over all valid fixtures, error
fixture classification, all three scenarios (token totals, mid/end/start seek consistency,
History full load), Markdown block parsing and the fixed frame graph scale.

For the Rune scroll-away and return-to-tail interaction, a fixed-size X11 regression check
uses the synthetic long transcript. It requires `python-xlib`, ImageMagick, Tesseract and
Xvfb; run it from the repository root after building the release binary:

```bash
xvfb-run -a -s '-screen 0 1240x820x24' python3 tests/rune_follow_x11.py target/release/lpt3057-rune
```

## Known limitations

- Synthetic replay only; no live RPC capture, sending, model call or provider integration.
- GPUI drag selection is per text block and Ctrl/Cmd+A selects the whole transcript for copy;
  Rune uses its own native selection implementation. Selection visuals and copy formatting can
  differ slightly between engines.
- Selection is text-only; no rich HTML copy, no syntax highlighting beyond diff line colours
  and inline code styling.
- The engines use native text stacks, so glyph rasterisation and font fallback can differ.
- Real display presentation latency depends on platform support; where unavailable the metric
  is explicitly shown as unavailable and only the paint callback proxy is reported.
- Engine switching relies on both binaries existing side by side in the same directory.

## LPT-3061: native Windows variants and actual GUI v2 adapter

The three comparison variants on Windows share the same read-only synthetic saved-session
replay and the same adapter boundary in `crates/shared/src/gui_v2.rs`:

- `artifacts/windows/lpt3057-rune.exe` — Rust + Rune.
- `artifacts/windows/lpt3057-gpui.exe` — Rust + GPUI.
- `artifacts/windows/` launcher + `artifacts/linux/lpt3061-gui-v2-host` — the actual pinned
  native Windows Herdr App (`herdr-app.exe`, GPUI + QuickJS) rendering the unmodified pinned
  Stereo View mod (`016102fb39d4a197104ccc90723700913962e836`) in `gui-v2` mode, fed over the
  real `RpcPreviewClient` Unix-socket protocol by the isolated synthetic broker; a companion
  Playground control mod (`scripts/gui_v2/mods/lpt3061-playground`) runs in the same native
  window and provides play/pause, restart, scenario, seek and speed controls plus `frameStats`
  paint-proxy telemetry. The broker runs in an isolated scratch WSL Core/session; no live Pi,
  real session, profile, or production host is touched.

The shared GUI v2 adapter produces deterministic `rows` + `ready` packets and a canonical
adapter event ledger. `--self-check` now also prints `gui_v2_adapter`, `gui_v2_events_hash`
and `gui_v2_rows_hash`; `--gui-v2-events` and `--gui-v2-rows` dump the adapter ledger and
canonical full-history rows for parity checks. Metrics boundaries are explicit: native Rune
and GPUI expose the Playground telemetry panels (display latency only when the platform
reports presentation timestamps, otherwise **Unavailable**; paint callback as an explicit
**proxy**; CPU as % of one core; RAM RSS). The GUI v2 companion reports Herdr host
`frameStats()` as a window paint proxy (includes window chrome and the mod) and labels
renderer CPU/RAM and standalone event→display as unavailable; event/token position comes
from the broker. Unavailable signals are never fabricated.

### Build and launch on Windows

Build the two Rust renderers on a Windows machine with the pinned Toolchain 1.99.1 MSVC:

```powershell
cargo build --release --locked -p lpt3057-rune -p lpt3057-gpui
```

Build the Linux broker inside WSL:

```bash
cargo build --release --locked -p lpt3061-gui-v2-host
```

The Windows executables are collected under `artifacts/windows/` and the broker under
`artifacts/linux/`. The GUI v2 launcher checks pinned SHA-256/tree digests before launch:

```bash
# Start the isolated native Windows GUI v2 replay (starts Windows App visibly):
LPT3061_TEST_INPUT=1 bash scripts/gui_v2/launch.sh start --scenario streaming --speed 80
bash scripts/gui_v2/launch.sh start-app
bash scripts/gui_v2/launch.sh status
bash scripts/gui_v2/launch.sh cleanup
```

Use `LPT3061_TEST_INPUT=1` only for private admitted checks; omit it for the visible launch.
The scratch profile lives under the Windows temp folder `lpt3061-gui-v2-<run>` and the WSL
runtime under `/tmp/lpt3061-<run>`; cleanup removes both and stops only the recorded PIDs of
the isolated Core, broker, and App. Launch commands for the Rust variants:

```powershell
artifacts\windows\lpt3057-rune.exe --fixtures-dir fixtures --scenario streaming --speed 80
artifacts\windows\lpt3057-gpui.exe --fixtures-dir fixtures --scenario streaming --speed 80
```

Parity evidence from `--self-check` (all variants report identical `events_hash` and
`gui_v2_*_hash` values; only `engine=` differs) is saved in the local artifact report.
