# LPT-3061 — Windows renderer playground results

This standalone research snapshot does not change or deploy the production Herdr App, Core, or renderer. The repository fixtures are synthetic. Private session data, raw measurement artifacts, and the original machine-specific launcher are not included.

## Rune parity

One native Windows sample replayed the same read-only input at 1,000 simulator tokens/s in both renderers. All 23 checks passed. Both renderers reached both scroll endpoints and exposed all 227 rows.

| Measure | Rust + Rune | QuickJS + Rune |
| --- | ---: | ---: |
| Rows reached | 227/227 | 227/227 |
| Streaming work p95, ms | 4.440 | 4.231 |
| Wheel work p95, ms | 10.371 | 7.805 |
| Full history operation, ms | 79.895 | 23.194 |

Work is update plus encode; it does not include presentation waits. A 33.343 ms wheel interval included an intermediate frame with no presentation timestamp. It is not proof of a dropped frame.

## QuickJS JIT vs interpreter in Rune

The synthetic pair passed 40/40 checks. A separate private real-input pair, using the same executable in two separate processes, passed 34/34. Both arms covered 227/227 rows and both scroll endpoints.

| Measure | JIT on | Interpreter |
| --- | ---: | ---: |
| Streaming throughput, tokens/s | 999.880 | 999.848 |
| Streaming FPS | 59.981 | 59.981 |
| Streaming work p95, ms | 5.494 | 4.932 |
| Wheel work p95, ms | 8.816 | 8.621 |
| Open wall / JS, ms | 60.094 / 1.814 | 54.764 / 0.929 |
| Full history action to first draw / JS, ms | 30.319 / 7.794 | 22.579 / 1.590 |
| Native JIT entries, streaming | 138,350 | 0 |
| Native JIT entries, history | 448,817 | 0 |
| Active watchdog gaps over 2 s | 0 | 0 |

JS spans measure synchronous work. Full history is measured from the action to the first qualifying draw, which may fall inside a frame already in progress. Native execution was verified, but JIT did not improve this sample. The result does not estimate long-run hang risk or compare renderer architectures.

## Temporary Herdr host JIT proof

An isolated App at revision `4d81113c` used a temporary runtime opt-in, while the production runtime stayed interpreter-only. The standalone mod and pinned Stereo GUI v2 `016102fb` were unchanged. In the corrected synthetic attempt:

| Mod | Native entries | Renders with native entries |
| --- | ---: | ---: |
| Standalone playground | 4,514 | 74/76 |
| Stereo GUI v2 | 376 | 204/210 |

The first render of each mod recorded zero native entries. PresentMon could not start its ETW trace under the private worker token (exit 6, access denied). Input event timestamps were collected, but there were no attributable frame records. The Herdr watchdog result is **unknown**; this is neither evidence of a hang nor evidence that a hang did not occur. No privileges were changed.

## Edit-to-window iteration

One Rust view line changed in place after baseline builds on the same persistent Windows build cache. Each warm build rebuilt only the QuickJS + Rune binary. `view.js` was unchanged.

| Step | Wall time |
| --- | ---: |
| Warm dev Cargo build (separate measurement) | 4.07 s |
| Warm release Cargo build | 8.32 s |
| Collect release artifact and receipts (transfer, verification, extraction) | 12.54 s |
| Stage executable and JS in Windows scratch and verify hashes | 1.03 s |
| Local private launch command to the first observed app window | 0.91 s |
| Sum of release-path steps | **22.8 s** |

The sum excludes queueing and untimed harness work. The startup endpoint is the actual app window, not a helper window and not first draw. Earlier JS hot reload took **26.7–42.4 ms** without a Rust rebuild or artifact transfer; it is a separate operation.
