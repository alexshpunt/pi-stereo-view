# LPT-3061 Rune numeric parity harness

Common harness for the plain Rune renderer (`lpt3057-rune`) and the
JS-driven Rune renderer (`lpt3061-quickjs-rune`). It runs only inside an
admitted native job on an isolated Windows desktop.

## Privacy and data route

- Real sessions stay read-only in place on the Windows worker. The harness never opens or
  copies a session file; only the renderer process reads it.
- Real mode requires `--allow-real`, rejects any `--session` on the harness
  command line, and takes the session path only from a private pointer
  (`LPT3061_SESSION_POINTER` file, `LPT3061_SESSION_POINTER_VALUE`,
  `LPT3061_SESSION_POINTER_STDIN=1`, or `LPT3061_SESSION_FILE`/`LPT3061_SESSION`
  inside the job). No session path is printed, committed, staged, archived, or
  written to logs or results; the session is read only in place by the
  renderer. Cleanup failures force exit code 1 and `ok: false`.
- The renderer writes numeric-only JSONL (`LPT3061_PARITY_OUT`) to a job-owned
  scratch directory under `%USERPROFILE%\.tmp\n\<job-id>`. No screenshots, OCR,
  text, token strings, message ids, or paths are recorded.
- The harness parses the JSONL on the Windows worker, prints one compact numeric JSON
  summary to stdout, and deletes the raw JSONL before exit. No `--results`
  artifact directory is used.
- Synthetic proof mode uses generated synthetic content only. `expand_control`
  is reported from the app meta event; when no expand/collapse control exists
  the summary reports `available: false` and does not fake an expand action.

## Endpoints

- Open: `open` events `begin` -> `parsed` -> `first_frame_rows`; reported
  `parse_ms` and `first_frame_ms` measure open time up to the first drawn frame
  with rows.
- Streaming: `progress` events ~10 Hz with actual `tokens` and `speed`; the
  summary reports measured token growth and effective speed. Benchmark runs use
  CLI `--speed 1000`; the ordinary app default stays 80.
- Full history: UIA InvokePattern only on the app's `Full history` button (no
  OS pointer input), proved by `full_history_ui.found/invoked`, the
  `full_history` action and progress reaching `max_tokens`.
- Wheel traversal: targeted posted `WM_MOUSEMOVE` pairs immediately followed by
  `WM_MOUSEWHEEL` messages (no OS pointer or cursor input; the synthetic pair
  keeps Rune's hover position set against Windows mouse-leave tracking) plus
  actual `El::on_scroll_offset` `scroll` events; summary reports observed offset
  span, top/bottom reach, and content max.
- Resize: native window resize plus actual `cx.window_size()` `resize` events.
- Metrics: frame intervals from `presented_at_ms` (fallback `encoded_at_ms`),
  update/encode/GPU stats, CPU/RAM from app `ProcessSampler`, and per-stage
  Rune (plus JS/bridge when the JS-driven app emits them) duration profiles.
  `per_scope_seq_sum` sums each scope's non-overlapping convex spans per frame
  sequence (`host`, `js`, `bridge` are exclusive); Rune's stage spans are
  inclusive and are never added to the exclusive scopes.

## Usage

Build only (persistent per-variant target caches, release, locked):

```bash
bash scripts/rune_parity/build-windows.sh rune
bash scripts/rune_parity/build-windows.sh quickjs-rune
```

Synthetic proof (inside native job):

```bash
bash scripts/rune_parity/proof-synthetic.sh rune
bash scripts/rune_parity/proof-synthetic.sh --paired-jit --uia-text-proof
```

Paired QuickJS-JIT proof uses one `lpt3061-quickjs-rune.exe` build and runs two
separate processes per scenario: `quickjs-rune-jit` (default JIT on) and
`quickjs-rune-jit-off` (`--jit=off`). Both run Streaming and History at 1000
tok/s. `LPT3061_JIT_CALL_DIAG=1` is set only in synthetic mode for both arms;
real paired runs keep both arms at the same minimal instrumentation overhead.
The summary adds operation-tagged JS time (`open.js_ms`, `full_history.js_ms`),
`quickjs_jit` cumulative/per-view metrics, and `active_watchdog` (active
windows only, 2000 ms threshold with max gap and window recorded; idle
excluded). `summary.pair` records same binary, distinct PIDs, and JIT contrast.

The harness entry point is `run.mjs`; helper PowerShell files are
`win-input.ps1`, `win-uia.ps1`, and `win-window.ps1`.
