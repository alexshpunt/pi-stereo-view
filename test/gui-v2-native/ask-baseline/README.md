# Native ask baseline capture

This stand wraps the real LPT-2904 ask-peek fixture, not a mock form. It runs the short two-question and single-question scenarios in Paper and Ink. For each initial peek it saves the fixture's screenshot and UI tree plus `baselines-<scenario>.json` under the corresponding theme directory. The JSON contains shaped text baselines and element bounds for the first choice, the first two tabs, and the footer. Missing required measurements fail the run and save a timeout diagnostic. It does not assert an alignment threshold.

The probe is injected only into the staged mod. The wrapper extracts a full Stereo source archive and fixture scripts into the native runner's disposable scratch directory. In the pinned LPT-2297 fixture, the custom driver's adjacent `extend-probe.mjs` hook runs after staging and before Core and App start. The wrapper verifies that hook and makes it mandatory, so a missing probe cannot silently produce a run without measurements. It does not edit the source checkout or use a real user profile.

## Inputs

Use the native runner's private-desktop workflow and supply the same eight arguments as `scripts/native/lpt-2904/run.sh`: App executable, Core executable, pinned IDE archive, pinned ask archive, complete Paste checkout, orchestration extension, absolute pnpm executable, and layout plugins directory. The ninth argument is `ask-fixture-440990e.tar`, made from commit `440990e517c6b2ea1a187e41d6900f9bece03f8b` of the checkout containing the fixture:

```sh
git -C /path/to/fixture-checkout archive --format=tar --output=/path/to/ask-fixture-440990e.tar 440990e517c6b2ea1a187e41d6900f9bece03f8b scripts/native/lpt-2253 scripts/native/lpt-2297 scripts/native/lpt-2904
```

The tenth argument is a full Stereo source archive of the candidate revision, including `package.json`, its lockfile, `herdr/`, and `test/gui-v2-native/capture.py`. Stage both archives as native runner inputs. The fixture archive's filename is checked but its contents are not independently verified. Run `test/gui-v2-native/ask-baseline/run.sh` through the native runner with all ten inputs. The pinned fixture describes the IDE and ask archives and its other prerequisites.

## Limitations

This stand has not been run. In particular, persistence and timing of the probe's shared value, availability of both native measurement APIs, and the measurement IDs on the target App build still need a native check. A screenshot and a measurement are taken sequentially, not atomically. Raw data is saved for inspection; no alignment judgment is implied by a successful capture.
