# R13 Windows frame probe

The probe compares phases within the instrumented build. Use the original R13 binary for production timing. Tracing adds clock reads and allocations on the UI thread. A background thread writes the trace from a bounded queue. No terminal output, row keys, message text, commands, or window titles enter the trace.

## Build and run

1. Prepare a private Windows workspace with a clean `src` checkout at Herdr App `ff7b4b80e06d8760c79fd415b31458de159e0329` and `src/vendor/ghostty` at `291fd050b9e9c293c8adb6a140742649b7e42d3a`. The existing R13 build inputs contain `r13-native.patch`. Its SHA-256 must be `7b0baa7daff18fd25798213b07ac3823a573fa55d3bf52fd7b542852d3b15ee4`.
2. In Windows PowerShell, run `build-r13-probe.ps1 -Workspace <private workspace> -ProductionPatch <path to r13-native.patch>`. Put Zig 0.16.0 on PATH or pass its executable path with `-Zig`. The script applies the exact production patch and `r13-frame-probe.patch`, then builds the optimized x64 executable with the pinned lockfile in offline mode. It writes the binary and a hash receipt to `results/`. Run the script from a clean checkout each time.
3. Set `STEREO_BENCH_HOST_TRACE` for the process that launches `herdr-app-r13-frame-probe.exe`. Use a new absolute Windows file path in an existing folder. The original R13 executable does not recognize this variable. Inspect the trace before closing the App; an abrupt stop can lose the last queued frames.

## Trace schema

Every record has `frame`, `startMs`, `endMs`, and `wallMs`. `startMs` and `endMs` are Windows Unix wall-clock milliseconds (fractional), with monotonic intervals anchored at frame entry. `cpuMs` is Windows current-thread user plus kernel CPU time; short spans can quantize to zero. `cpuCycles` is the current-thread cycle counter delta. It is not a time unit and must not be divided by nominal CPU frequency. A failed clock read becomes `null`. Durations are inclusive; do not sum a parent and its children. The trace starts after the frame callback's reentrancy guard. A trace does not measure work in the platform queue before callback entry or GPU/compositor work after `present` returns.

- `type: "frame"`: `window` is an opaque GPUI window ID. `status` is `draw`, `present_only`, `throttled`, or `idle`. `droppedFrames` is a cumulative queue-overflow count at write time. Nonzero counts or gaps in frame IDs mean data is missing. A request to draw should also have a `draw` span; use its presence to distinguish work that was performed from the requested state.
- `type: "span"`: `id` is frame-local. `parent` is another span ID or `0` for the frame. Spans are emitted in completion order. `name` gives the phase and `detail` holds an object or `null`.

| Span | Detail |
| --- | --- |
| `draw`, `request_layout`, `layout_root`, `prepaint`, `paint`, `present`, `next_frame_callbacks` | Draw, root layout and scene creation phases, platform draw/present, and scheduled UI work. |
| `list_measure` | Stable `list`, `itemCount`, the configured measure `index`, `widthPx`, `measuredWidthPx`, `measuredHeightPx`. This probe uses the previously known content width, if available. |
| `list_render_range` | Stable `list`, `first`/`end` (end exclusive), `returned`, `measuring`, `cacheMode`, and `crossSizePx`. The sizing call has no geometry, so filter `measuring: false` for actual viewport content. |
| `list_cache_outcome`, `list_vm_cache_keys`, `list_vm_describe`, `list_materialize` | Range cache `enabled`/`hit`, optional per-item key call, JS render plus description and key validation, and native element materialization with `roots`/`keys`. Find the list through the `list_render_range` ancestor. |
| `list_prepaint` | Stable `list`, `first`/`end`, `itemCount`, `returned`, `placed`, `viewportStartPx`, `viewportEndPx`, `contentLengthPx`, `crossSizePx`, `beforeOffsetPx`, `offsetPx`, `firstOriginPx`, `lastEndPx`. Viewport endpoints are in list content space; first origin and last end are the expected range endpoints relative to the inner viewport origin. The last endpoint includes any overdraw and comes from the requested geometry, not from the last returned element. Native offsets are negative. |
| `list_children_layout_prepaint`, `list_paint` | Stable `list` and `placed`/`items`. Row layout is inside list prepaint. Paint records how many row elements were traversed, not whether they contributed visible pixels. |
| `ansi_rows` | `rows`: number of ANSI lines converted to native row elements. Descendant layout, shaping and painting are accounted in the list phases, not here. |

List sampling recognizes `rpc-preview-history` and `rpc-preview-activity`. Geometry is in GPUI pixels after applying app zoom, before the final framebuffer scale. Read `offsetPx` with the native sign; the JS scroll handle reports a positive logical position.

## Distinguishing disappearing rows from a missed frame

- A visible `list_prepaint` range with `returned == 0` and `placed == 0` directly establishes that no row elements entered the new scene for that list. A short batch is truncated by the native placement loop. The documented endpoints alone cannot prove coverage for a short batch.
- `placed == end - first` rules out a short batch for that list. Compare viewport/content positions, the final offset and the JS measurements. GPUI positions slots from supplied, pixel-snapped heights; natural child content can differ from its computed slot until the deferred size callback updates the JS array. A screenshot or recording distinguishes clipped/invisible children from coincidentally correct slot coverage.
- On a range-cache miss, one QuickJS callback describes the entire range under the default 50 ms render/layout deadline. An exception aborts the whole batch. The shell returns an empty vector and native prepaint can present the rest of the window without that list. A 50 ms `list_vm_describe` plus a host `error in virtual list item renderer:` interrupt error identifies this path; the timing alone does not. Geometry is part of the range cache key, so scrolling can miss even when both the row indices and content generation are unchanged. The mod also changes the content generation on `wake()` by default.
- If a wheel or disclosure interaction only delays the next valid `draw`, a `present_only` tick repeats the old scene. Match native frame timestamps with input and an external recording before labeling that as a newly blank frame.
