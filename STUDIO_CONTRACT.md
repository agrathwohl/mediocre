# MEDIOCRE Studio Backend Contract (v1.0 Freeze Handoff)

This document defines the frozen backend boundary between the **MEDIOCRE Composition + SuperCollider + Bespoke Plugin Engine** (`sc3-workflow`) and the **MEDIOCRE Studio UI** branch.

## 1. Frozen Boundary (DO NOT MODIFY in UI Branch)

When building the Studio UI, treat the composition, audio synthesis, and DSP compiler pipeline as a frozen backend API:

- **DO NOT MODIFY:**
  - `src/sc3/` (MIDI compiler bridge, SC3 patch & runner generators, ElevenLabs dry vocal engine, NRT audio verifier, WAV verifier)
  - `src/agents/` (Composition orchestrator, specialist agents, SC3 Bespoke SynthDef & FX Architect)
  - `src/commands/generate-abc.js`, `src/commands/generate-sc3.js`
  - `plugins/compiler/` and `plugins/engine/` *(except explicitly approved compiler UGen/sidechain upgrades merged from `claude/big-bets-59flrn`)*
- **OWNED BY STUDIO UI BRANCH:**
  - `src/console/` (localhost HTTP + SSE server, job runner, audition session, state aggregator, public web assets)
  - `src/control/web-gate-controller.js` (HITM GateBridge REST/SSE integration)
  - `plugins/wasm/` (optional Emscripten WASM AudioWorklet browser previewer targeting `plugins/engine/Engine.h` + `bound.h`)

### Standing Audio Rules (Non-Negotiable)
1. **ElevenLabs API calls are ALWAYS dry, unprocessed isolated vocals**, with vocal prompts authored directly by the LLM SC3 Agent (`elevenLabsVocalPrompt`). Never inject hardcoded keyword/regex vocal prompt templates between the LLM and ElevenLabs.
2. **SC3 `customFxChains` ARE permitted** to post-process dry vocal stems on the voice bus whenever the score or production calls for it.
3. **Never hardcode machine-specific paths** (e.g. `/nix/store/...`, user home directories) into committed source files.

---

## 2. Existing Studio Infrastructure Already in `sc3-workflow`

Before creating new servers or endpoints, inspect what already exists under `src/console/` and `src/control/`:

| File | Responsibility |
|---|---|
| `src/console/server.js` | Zero-dependency localhost HTTP + SSE server (`--web --web-port 3333`) |
| `src/console/job-runner.js` | Spawns & streams CLI composition / SC3 jobs |
| `src/console/sc3-audition-session.js` | Warm headless SC3 audition session + live OSC mixer faders |
| `src/console/abc-service.js` | ScoreModel parser, abcjs window slicer, bar editor, MIDI/MusicXML export |
| `src/console/branch-store.js` | Max-2 Fork DAG + Synthesize-and-Destroy HITM branching |
| `src/console/state-aggregator.js` | Discovers run folders and aggregates call logs / scores / artifacts |
| `src/control/web-gate-controller.js` | `GateBridge` (`autopilot` / `copilot` / `step`) + `WebGateController` Gates A (`blueprint`), B (`segment`), C1–C4 (`decision`/`done`/`agent_output`/`max_iterations`), D (`sc3_mix`) |

---

## 3. Frozen CLI Entrypoints & Environment Variables

### Stage 1–3: Composition + HITM + SC3 Patch + Live/Silent WAV Render
```bash
USE_AGENTS=true AGENT_COMPOSITION=true AGENT_SC3=true SC3_OUTPUT=true MEDIOCRE_STUDIO_EVENTS=1 \
node src/index.js \
  --claude-code --model claude-opus-5-6 \
  --abc2midi <path/to/abc2midi-llm> \
  generate \
  -C "<Classical>" -M "<Modern>" -s "<Style>" \
  --producer "<Producer>" \
  --instruments "<Comma-separated list>" \
  --solo \
  --movements <N> --sequential --max-iterations <K> \
  --instructions "<Hard compositional & DSP requirements>" \
  --interactive --web --web-port 3333 \
  --sc3 --sc3-mode <silent|play> --sc3-render \
  --sc3-elevenlabs <auto|music|tts|sfx|all|off> \
  --sc3-manifest <path/to/master_studio_manifest.scd> \
  -o <outputDir>
```

### Stage 2–3 Standalone: Re-run SC3 / Vocals / Render on an Existing `.abc`
```bash
USE_AGENTS=true AGENT_SC3=true SC3_OUTPUT=true MEDIOCRE_STUDIO_EVENTS=1 \
node src/index.js --claude-code --model claude-opus-5-6 \
  --abc2midi <path/to/abc2midi-llm> \
  sc3 "<path/to/piece.abc>" \
  --mode <silent|play> --elevenlabs <auto|music|off> \
  --manifest <path/to/master_studio_manifest.scd> \
  --render -o <outputDir>
```

### Stage 4: Discover, Prepare & Compile Native C++20 VST3 + CLAP + Standalone Plugins
```bash
# List all NRT-proven bespoke SynthDefs & FX chains in a piece
node src/index.js plugin "<outDir>/<stem>_bespoke_manifest.json" --list

# Prepare specs only (compiles .scsyndef, validates with compile.py, writes plugin.json + Ghostty face.json)
node src/index.js plugin "<outDir>/<stem>_bespoke_manifest.json" --def <defName> --no-build --exports-dir <dir>

# Compile native VST3 + CLAP + Standalone and optionally install to ~/.vst3/ & ~/.clap/
node src/index.js plugin "<outDir>/<stem>_bespoke_manifest.json" --def <defName...> [--all] [--install]
```
Programmatic JS API in `plugins/build-from-manifest.mjs`:
- `loadBespokeManifestEntries(manifestPath)` → `{ manifest, entries }`
- `prepareExportFromManifestEntry({ manifest, entry, kind, samplesRoot, exportsDir })` → `{ slug, targetName, title, defName, kind, exportDir, pluginJson }`
- `buildExportsWithCmake(preparedList, { buildDir, exportsDir, install })` → `[{ ..., vst3Path, clapPath, standalonePath, installedVst3, installedClap }]`

---

## 4. Structured Artifacts & Live Stage Events

Every SC3 run writes atomic JSON manifests directly inside `<outputDir>`:

| File | Purpose for Studio UI |
|---|---|
| `<stem>_process.json` | Multi-movement composition progress, resume checkpoints, movement paths |
| `<stem>_session.json` | Per-movement iteration history, QA scores, orchestrator decisions |
| `<stem>.abc` & `<stem>.mid` | Editable ABC score & zero-drift `abc2midi-llm` MIDI |
| `<stem>_sc3_meta.json` | Exact voice roster, segment timestamps, bar map, directives, BPMs |
| `<stem>_bespoke_manifest.json` | All NRT-proven `customVoiceDefs`, `customFxChains`, `customFxDefs`, `automationRamps`, proof dB metrics, score quotes |
| `<stem>_studio_run.json` | Atomic pipeline state (`starting` → `midi_compiled` → `sc3_planned` → `patch_generated` → `rendered`), artifact paths, counts, WAV RMS/Peak/dead-minute verification |
| `assets_el/<stem>/music_slices/*.wav` | Isolated dry ElevenLabs vocal stems per segment |
| `<stem>-stereo-24bit-48kHz.wav` | Final 24-bit/48 kHz stereo mix |
| `<stem>-multitrack-<N>ch-24bit-48kHz.wav` | Discrete per-voice + FX-return multitrack stems for DAW import |

When `MEDIOCRE_STUDIO_EVENTS=1` is set, stdout emits single-line structured markers:
```
[STUDIO_EVENT] {"stem":"...","stage":"midi_compiled|sc3_planned|patch_generated|rendered","at":"...","...":...}
```

---

## 5. Browser Plugin Preview Architecture (WASM AudioWorklet)

`plugins/engine/Engine.h` + `compiler/bind.py` (`bound.h`) is **pure lock-free C++20 with zero JUCE and zero SuperCollider dependencies**:
- Compile `Engine.h` + generated `bound.h` (+ sample zone WAV floats) to a lightweight **Emscripten WASM `AudioWorklet`** (`plugins/wasm/`).
- Render `face.json` (Ghostty GLSL shaders + ASCII art layers driven by `rms`, `onset`, `morph`) on WebGL2 using the same shader uniform contract (`iTime`, `iResolution`, `iChannel0`, `iBackgroundColor`, `iRms`, `iOnset`, `iMorph`) already proven in `docs/js/`.
- Users audition every discovered bespoke synth (on-screen/WebMIDI keyboard) and FX (built-in dry stem loop from the composition itself!) live in the browser before clicking **Build & Download VST3 / CLAP**.

---

## 6. Verification Suites (Must Remain Green)
```bash
NODE_OPTIONS=--experimental-vm-modules npx jest tests/sc3/ --runInBand
node --test plugins/tests/generate.test.mjs
```
