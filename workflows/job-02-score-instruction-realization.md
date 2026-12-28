# Workflow: Job 2 — Score-Instruction & Fork-Directive Realization Engine

## 1. Objective
Make every written performance instruction (`"^con sord."`, `"^LPF 400Hz"`, `"^tape lift"`, `"^submerged"`, `"^senza vib."`) and every `abc2midi-llm` fork directive (`%%PNEUMA`, `%%ENSEMBLE`, `%%BREATH`, `%%GRAVITY`, `%%SPECTRAL`, `%%SPATIAL`, `%%DYNAMICS`) produce a measurable, audible change on the **first** SC3 render — with no hand-written `_v4.scd` patch required.

---

## 2. Already Completed (2026-12-27)
- **`abc2midi-llm` (`abcmidi/genmidi.c`):**
  - Fixed `%%MIDI pitchbend` after rests and inside ties (`write_event_with_delay(delta_time, ...)`). Verified on real Mahler × Stott Mvt 3: fixed +612.0 beats on Track 5 (Organ), +521.1 beats on Track 11 (Sub), +496.0 beats on Track 12 (Sub-Chorus).
  - Fixed `%%MIDI pitchbendrange` to emit both `CC 101=0` and `CC 100=0`.
- **`mediocre-sc3` (`src/sc3/midi-to-sc3-data.js`):**
  - Fixed `scanAbcHeaderMetadata()` bar counting for explicit barlines, `Z` multi-bar rests, and implicit one-bar-per-line scores (fixing the Mahler Mvt 1 & 3 section-table collapse).
  - Restored `%%PNEUMA heartbeat`, `%%PNEUMA rubato`, `%%PNEUMA free`, and `%%ENSEMBLE offset` inside `stripAndExtractTimingDirectives()` and `applyZeroDriftMicroTiming()`.
  - Added extraction of non-chord quoted score annotations into wall-clock-timed `data.performanceDirectives[]`.

---

## 3. Remaining Implementation Stages

### Stage A — Deterministic Instruction Compiler (`src/sc3/instruction-compiler.js`)
1. **Normalize & parse `data.performanceDirectives[]` into typed DSP cues:**
   - **Filter / EQ:** `"LPF 400Hz"`, `"HPF 180Hz"`, `"bandpass 1.2kHz"`, `"muffled"`, `"telephone"`, `"submerged"` → CC74 / voice-FX filter cutoff & resonance automation.
   - **Articulation / Mute:** `"con sord."`, `"senza sord."`, `"pizz."`, `"arco"`, `"sul pont."`, `"sul tasto"`, `"col legno"`, `"senza vib."`, `"molto vib."` → bank swap / SynthDef parameter bus (`vibDepth`, `bright`, `bowPos`).
   - **Tape / Pitch / Speed:** `"tape lift 100%->119%"`, `"half-speed"`, `"varispeed"`, `"wow/flutter"`, `"detune -14c"` → master/voice rate & pitch bus ramps.
   - **Space / FX:** `"DRY"`, `"cavernous"`, `"infinite reverb"`, `"slapback"`, `"pan hard L"`, `"rear"` → CC91 send, decay bus, pan bus.
   - **Level / Dynamics:** `"near-silent"`, `"subito pp"`, `"duck -12dB"`, `"crush"` → CC11 / voice gain & saturation drive.
2. **Ambiguous / expressive terms (e.g. `"sneering"`, `"ghostly"`, `"collapsed"`):**
   - Pass unparsed terms to the SC3 Mix Designer Agent once to propose mappings into `<stem>_instruction_map.json`.
   - **Override precedence:** `<stem>_instruction_override.json` (user edits) ALWAYS overrides both the deterministic table and agent proposals.

### Stage B — Patch Generator Integration (`src/sc3/sc3-patch-generator.js`)
1. Emit a dedicated `_sc3_directives.tsv` stream (`vi`, `t0`, `param`, `value`, `rampSec`).
2. Add per-voice control buses (`vLpfHz`, `vHpfHz`, `vVib`, `vDrive`, `vTapeRate`, `vMute`) into `mcVoiceFx` and core SynthDefs so every cue executes sample-accurately via `s.makeBundle`.
3. Wire `%%SPATIAL` and `%%SPECTRAL` fork cues straight to those buses without requiring manual Section 6 translation.

### Stage C — Single-Stem Delta Measurement Harness
1. For each realized instruction on a single stem, render **with** vs **without** (offline via Job 3 `scsynth -N`) and measure:
   - Pitch delta (`<= 5 cents` vs target)
   - Onset timing delta (`<= 20 ms` vs target)
   - Filter cutoff / spectral centroid shift (`<= 10%` vs target)
   - Level / reverb RT60 / stereo pan delta
2. Report **% of written score instructions audibly realized per movement**.
3. Run blind A/B listening test against the hand-crafted `_v4.scd` masters in **Crestiable** (`https://agrathwohl.github.io/crestiable/`).
4. Hold-out validation: build on Mahler Mvt 2 only; hold back Mvt 1, Mvt 3, and two additional works.
