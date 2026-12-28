# Workflow: Job 8 — Exact Per-Note Just Intonation & Planned Microtonal Drift Engine

## 1. Objective
Guarantee that every individual note — including every note inside a polyphonic microtonal chord — renders in SuperCollider at its exact mathematical ratio (within ±0.1 cent for steady tones), and support whole-form planned comma/pitch drift without MIDI channel-wide pitch-bend clobbering.

---

## 2. Already Completed (2026-12-27)
- **`abc2midi-llm` (`abcmidi/genmidi.c`):**
  - Fixed `midiPitchBendRange()` to emit spec-compliant RPN 0 (`CC 101=0` **and** `CC 100=0`) before `CC 6` / `CC 38`.
  - Fixed `%%MIDI pitchbend` to emit `write_event_with_delay(delta_time, ...)` instead of dropping pending rest/tie durations.
- **`mediocre-sc3` (`src/sc3/midi-to-sc3-data.js`):**
  - Tracks per-channel RPN 0 Pitch Bend Sensitivity (`bendRangeSemis + bendRangeCents/100`) instead of hardcoding ±2 semitones.
  - Snapshots per-channel pitch bend at each individual NoteOn in byte-stream order and bakes exact floating-point `midi` (`pitch + onsetPbSemis`, written to 4 decimals = `0.01`-cent resolution in `_sc3_events.tsv`).
  - Emits only *relative* mid-note bend deltas onto the shared voice `pbBus` during sustaining notes (plus zero-reset at note end) — eliminating both chord clobbering and double-bending.
  - Covered by Jest regression tests in `tests/sc3/sc3-workflow.test.js`.

---

## 3. Remaining Implementation Stages

### Stage A — Rational Tuning & Ratio Resolver (`src/sc3/ji-tuning-engine.js`)
1. **Input grammar:** Support explicit score tuning directives:
   - `%%TUNING lattice 5-limit | 7-limit | 11-limit | partch-43 | bohlen-pierce | scl <file.scl>`
   - Per-chord/per-note ratio annotations (`"^7/4"`, `"^11/8"`, `"^21/16"`) and exact cent offsets (`"^-31c"`, `"^+51c"`).
2. **Harmonic lattice solver:**
   - Given a vertical sonority (chord notes within a 20 ms window) + current tonal center (e.g. `A = 220 Hz` or `C = 261.6256 Hz`), solve for lowest harmonic-complexity prime-limit ratios (Tenney height `log2(p*q)`) subject to voice-leading smoothness.
   - Emit exact floating-point `midi` per event directly into `_sc3_events.tsv` (`midi = refMidi + 12 * log2(ratio)`).

### Stage B — Whole-Form Planned Comma & Pitch Drift
1. **Drift plan file (`<stem>_tuning_plan.json`):**
   - Declarative section-by-section pitch-center trajectory (e.g., `S01: 0.0c -> S05: -21.5c (syntonic comma) -> S09: +119% tape lift`).
   - Supports continuous piecewise-linear or exponential drift curves evaluated at each note's `t0`, PLUS continuous `pbBus` ramp events for sustained drones crossing drift boundaries.
2. **Human override win rule:**
   - If `<stem>_tuning_override.json` exists, its per-bar/per-voice ratios override the solver deterministically.

### Stage C — External Interop (Scala `.scl` / `.kbm` & MTS-ESP)
1. Export any resolved tuning palette as `.scl` + `.kbm` alongside `_sc3_meta.json` so external synths / DAW plugins (including the JUCE Plugin Foundry) can load the identical lattice.

### Stage D — Acoustic Verification Harness
1. Render single-voice and chord stems in SC3 (`scsynth -N` or `--silent`).
2. Run FFT peak / YIN fundamental estimation on steady-state note centers (`t0 + 0.08s .. t1 - 0.05s`).
3. **Pass criteria:**
   - Steady-tone pitch error `<= 1.0 cent` on single lines and `<= 2.0 cents` on polyphonic chords (via multi-peak harmonic-comb verification).
   - Section-end drift matches planned trajectory within `±1.5 cents`.
   - Zero pitch-bend bleed onto adjacent unbent notes.
4. Hold-out validation: verify on a held-back Partch 43-tone chord set and one full movement untouched during tuning.
