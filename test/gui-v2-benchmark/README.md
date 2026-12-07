# Native GUI v2 benchmark

Run this on the reserved native Windows/WSL test host at 150% display scaling. It starts a fresh App profile and Core for each case. Input goes to the App's owned window or its scoped control socket. It does not use a normal App profile, move the real pointer, or send input to other applications.

## Run the matrix

Install locked dependencies in this checkout and in a separate checkout at `a6ee8451416627670b74b938097946991c7262dd`. That revision is the last experiment merge before PR 196. It renders a single history lane, so it is a historical reference, not an isolated tool-card comparison. The TUI reference uses the current (tip) checkout, not the historical one.

Use the Core, Pi 1.8.0, orchestration extension and Paste inputs from the [native screenshot runner](../gui-v2-native/run.sh). The benchmark copies the orchestration extension into its scratch agent home. Use a read-only copy of private saved history. The runner creates a writable copy per case and never sends it to a model service. Do not put that file, raw App logs or captures in Git.
It remaps only the replay header's working directory because the saved machine's directory may not exist on this host. The original file stays read-only and the payload digest excludes the header.

```bash
export HERDR_NATIVE_STAND=/path/to/native-fixture-inputs
export HERDR_NATIVE_PYTHON=/mnt/c/path/to/py.exe
export HERDR_BENCH_HOST=instrumented-r13
export HERDR_NATIVE_APP=/mnt/c/path/to/herdr-app-r13-frame-probe.exe

bash test/gui-v2-benchmark/run.sh \
  --output /mnt/c/bench/gui-v2-run-1 \
  --before /path/to/before-2170-checkout \
  --real /path/to/read-only/session-copy.jsonl
```

[Build the instrumented R13 host](host/README.md) for per-frame samples and phase attribution. To check for probe effects, also run with `HERDR_BENCH_HOST=r13` and the original pinned executable. The stock host exposes coarse GUI-only summaries; it does not supply raw frame durations or TUI draw timings. Allow each run to finish before launching another. Each output must be new. Use `--case tip:synthetic` to debug one case and `--cycles N` to change the synthetic history length. Keep both inputs and the build pins identical between repeats.

## Read the results

`results.md` compares the cases by scenario. `results.json` also includes input completion evidence, process CPU/RSS, row churn, per-phase timing and the raw trace sources' record counts. To add the observed p95 spread, use `results.json` from a first run that passed instrumented validation. The reporter rejects dropped frames or gaps in the native frame sequence.

```bash
python3 test/gui-v2-benchmark/report.py /mnt/c/bench/gui-v2-run-2 \
  --require-native --compare /mnt/c/bench/gui-v2-run-1/results.json
```

- `drawWallMs` is time inside native draw, not GPU display time. Native `present` is submission by the App. Present-only callbacks repeat the previous scene. Timing spans nest; do not sum an inclusive parent with its children.
- `unchangedRematerializations` counts repeated descriptions, including revisits. With `item_cache`, it counts the same row presentation key and excludes sizing probes. Historical range-only builds compare the row object and its body/disclosure state instead. `unchangedSameOffsetRematerializations` counts repeats after a legacy range generation change at the same offset. These counters do not measure destruction of state held by a native view identity.
- `nativeRowsMaterializedPerFrame` counts viewport roots built by the host, excluding sizing probes. `blankListFrames` counts a draw that placed zero rows for a nonempty viewport range and reached native presentation submission. It does not measure optical blank frames or children clipped inside their supplied slots. `toolPlaceholderBuildFrames` counts timed builds that emitted an expanded-tool loading placeholder, not a fully blank viewport.
- Broker CPU/RSS is sampled in the WSL guest. Samples near scenario edges can be outside the window. TUI has no GUI list or broker. Its drawing still runs in the same Windows App.
- `attempted` means the input was sent but its effect was not verified. `skipped` and `failed` are not measurements of the requested action. The command writes the report and exits nonzero when a required action is unverified. In an instrumented run, every verified action except idle also needs a native draw sample. TUI requires only idle and streaming; the other actions are reference loads or are not supported.
- Compare runs with identical build pins, cases and history payloads. The repeat report includes verified scenarios with draw samples and describes the observed half-spread. Two observations do not establish a statistical confidence interval.
