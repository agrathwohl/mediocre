# Workflow: Bonus — MEDIOCRE → JUCE Instrument & FX Plugin Foundry (with Ghostty GLSL + ASCII Art UI)

## 1. Vision
Turn MEDIOCRE from a composition-only engine into a **bespoke DAW Instrument & FX Foundry**.
Whenever a composition run invents a standout sound-design concept — e.g. *cello melting into warped dub tape*, *Partch 43-tone cloud-chamber bowl resonator*, *Andy Stott submerged sub-brass compressor*, *Xenakis stochastic grain wall* — deconstruct that SynthDef + DSP chain + Just Intonation tuning table + Ghostty GLSL shader + ASCII choreography art into a **standalone, deterministic, multi-instance VST3 / CLAP / AU plugin** (plus matching in-browser interactive demo).

---

## 2. Core Architecture Decision: Audio Backend & Multi-Instance Safety
Two backend paths — choose deliberately based on licensing & host stability:

| Path | How It Works | Pros | Caveats |
|---|---|---|---|
| **Track A (Recommended for commercial/rock-solid DAW plugins): SynthDef → Lock-Free C++ / Faust DSP inside JUCE 8** | SuperCollider serves as the live R&D audition bench inside MEDIOCRE; a lowering pass compiles the winning SynthDef UGen graph into lock-free C++ (or Faust `.dsp` → C++) inside a JUCE 8 `AudioProcessor`. | Zero global-server crashes, true multi-instance isolation, sample-accurate DAW automation, offline bounce safe, MIT/proprietary-friendly, compiles to **VST3 + CLAP + AU + WASM web preview** from one DSP source. | Requires a UGen-to-Faust/C++ lowering library for the ~30 core SC3 UGens used in MEDIOCRE (`SinOsc`, `Saw`, `Pulse`, `RLPF`, `RHPF`, `BPF`, `CombC`, `AllpassC`, `DelayC`, `FreeVerb2`, `EnvGen`, `PlayBuf`, `PitchShift`, `Limiter`, `tanh`, etc.). |
| **Track B (Fast prototype / GPLv3 / personal Linux lab): Embedded `libscsynth` / `SuperCollider` engine in JUCE** | Runs your exact `.scd`-compiled `.scsyndef` binary inside an embedded SC3 DSP engine wrapped in a JUCE `AudioProcessor`. | Plays existing `.scsyndef` graphs unchanged (zero translation step). | Must empirically pass multi-instance stress test (6+ simultaneous instances in Reaper/Bitwig), offline freeze/bounce test, state save/restore, and GPLv3 compliance. |

**Pragmatic strategy:** Prototype and stress-test Track B immediately to validate the workflow end-to-end, while building Track A's UGen→Faust/C++ lowerer for production-grade, zero-crash, multi-platform releases!

---

## 3. Hyper-Customized UI: Live Ghostty GLSL Shaders + ASCII Art Inside the Plugin
Every plugin gets a **1-of-1, audio-reactive faceplate** derived directly from the MEDIOCRE piece that created it:

### Option 1 (Fastest & Unified Web+DAW): **JUCE 8 `WebBrowserComponent` (WebView2 / WKWebView / WebKitGTK)**
- Runs your **exact existing WebGL2 Ghostty GLSL shader pipeline + ASCII art canvas** (`docs/js/webgl-stage-player.js` + `*.ghostty/*.glsl` + `02-templates-parsed.json`) **verbatim** inside the plugin window!
- **Real-time C++ ↔ JS bridge (60 FPS):**
  - Audio thread writes lock-free atomic telemetry ring buffer: `{ rmsL, rmsR, subEnergy, midEnergy, highEnergy, onsetFlux, pitchCents, morphPos, activeVoices }`.
  - UI timer pushes telemetry to WebGL2 uniforms (`uRms`, `uFlux`, `uMorph`, `uTime`) so the Ghostty shader & ASCII art pulse, shear, and dissolve directly in response to live MIDI + audio!
  - Macro knobs/XY pads/tuning selector in HTML/Canvas bind directly to JUCE `AudioProcessorValueTreeState` (APVTS) parameters for full DAW host automation & preset recall.
- **Bonus:** The exact same UI bundle powers the **live web preview** on your product page!

### Option 2 (Ultra-Low-Overhead Native): **`juce::OpenGLContext` + `juce::OpenGLShaderProgram`**
- Compiles the Ghostty GLSL fragment shader directly onto a native JUCE OpenGL quad, rendering the ASCII glyph atlas as an alpha texture modulated by audio uniforms — `< 15 MB` RAM per instance, zero WebView process overhead.

---

## 4. End-to-End Plugin Factory Pipeline (`mediocre plugin-export`)

### Stage 1 — Concept Extraction & Parameterization
1. Input: a finished MEDIOCRE piece (`.scd`, `_sc3_meta.json`, `*.ghostty/*.glsl`, `*-choreography.v1.1-validated.json`, optional tuning plan).
2. **Deconstructor Agent** identifies 1–3 self-contained instrument/FX candidates (e.g., *Cello-to-Tape Morph*, *Submerged Brass Bus*, *Partch Bowl Resonator*) and outputs a `plugin_spec.json`:
   - `id`, `name`, `category` (`instrument` | `fx`), `polyphony`
   - `dspGraph`: extracted SynthDef + voice FX chain + sample zones (if hybrid sample+DSP)
   - `macros[]`: 6–10 musical parameters with safe ranges, skews, units, and defaults (e.g., `Tape Melt 0..100%`, `Flutter Depth`, `Submergence LPF`, `JI Limit`, `Comma Drift`, `Room Decay`)
   - `tuning`: built-in Job 8 Just Intonation lattice + Scala `.scl` loader + optional MTS-ESP follower
   - `ui`: selected Ghostty `.glsl` shader + 2–3 ASCII art templates + palette tokens from the piece's Bible.

### Stage 2 — Code Generation & Build (`plugins/<slug>/`)
1. Generate a self-contained CMake + JUCE 8 project:
   - `Source/PluginProcessor.{h,cpp}` (APVTS params, MIDI + MPE + per-note microtonal pitch table, lock-free DSP + audio telemetry)
   - `Source/PluginEditor.{h,cpp}` (JUCE 8 WebView or OpenGL hosting the piece's Ghostty GLSL + ASCII art reactive UI + macro controls)
   - `Source/DspCore.{h,cpp}` (lowered Faust/C++ DSP or verified embedded engine)
   - `Assets/shader.glsl`, `Assets/ascii_templates.json`, `Assets/presets/*.json`
2. Build targets automatically: **VST3 + CLAP (via `clap-juce-extensions`) + Standalone** (plus AU on macOS CI).

### Stage 3 — Automated Plugin QA (Zero Broken Plugins Ship)
1. **`pluginval` strictness level 10** (fuzzing, state save/load, sample-rate switching 44.1/48/96 kHz, variable buffer sizes 32..2048).
2. **Multi-instance stress test:** Load 8 simultaneous instances, run MIDI chords + parameter automation + offline bounce faster than real time; assert zero crashes, zero NaNs, zero audio-thread allocations, bit-deterministic bounce.
3. **Microtonal accuracy check:** Play polyphonic Just Intonation chords and verify pitch error `<= 0.5 cents`.
4. **UI render check:** Capture 60 FPS headless screenshot of the Ghostty GLSL + ASCII faceplate reacting to live audio to verify zero blank frames or shader compile errors.

### Stage 4 — First Proof-of-Concept Deliverable
- **Plugin #1:** *"Stott Cello Melt"* — hybrid sample/waveguide cello that continuously dissolves into warped, saturated dub tape, with built-in Mahler × Stott Ghostty GLSL background + ASCII cello/reel faceplate, exported as Linux VST3 + CLAP + Standalone and tested in Reaper/Carla.
