# Workflow: Job 4 — Per-Stem Note-Coverage, Pitch & Spectral Audio QA

## 1. Objective
Catch **every musical and technical render failure automatically before you ever press play**:
- Missing / silent voices or mid-piece dropouts (like the old Mahler Mvt 3 silence after 12:15)
- Wrong pitch / wrong octave / mis-mapped sample banks (like Steel Drums falling back to piano)
- Shrill single-voice / single-band dominance (like the trumpet shriek problem in Nebulae Dissolving)
- Blown filters, clipping, DC offset, or runaway feedback tails

Because SC3 already outputs **discrete per-voice 24-bit stems** alongside `_sc3_events.tsv`, we verify every single voice stem directly against its own MIDI note list — orders of magnitude cleaner than trying to separate a stereo mix.

---

## 2. Current Baseline
- [src/sc3/wav-verifier.js](file:///home/gwohl/code/mediocre-sc3/src/sc3/wav-verifier.js) currently measures overall stereo LUFS, True Peak, dead channels (`< -80 dBFS`), and quiet stems (`< -55 dBFS`).
- It does **not** yet inspect time-localized silence during active notes, per-note onset coverage, per-note pitch error in cents, or spectral-band dominance.

---

## 3. Implementation Stages

### Stage A — MIDI-Aligned Per-Stem Analyzer (`src/sc3/stem-qa-analyzer.js`)
For each discrete voice stem `stem_vi.wav` paired with its events `events.filter(e => e.vi === vi)`:
1. **Windowed Active-Note Silence Detector (kills mid-piece dropouts):**
   - Partition the piece into 2-second windows (and bar windows from `barTimes`).
   - Flag any window where MIDI has `>= 1` active note (`vel >= 0.25`) AND stem RMS drops `< -65 dBFS` (severity: `CRITICAL` — catches stuck gates, broken buses, or expired buffers immediately).
2. **Note-Onset Coverage Ratio:**
   - Compute high-frequency-content / spectral-flux onset envelope on the stem.
   - Match against expected note `t0` times within `±40 ms` (skipping dense fast rolls `< 60 ms` apart as sustained energy bursts).
   - Report `onsetCoveragePct` per voice and list uncovered bars/timestamps.
3. **Pitch Accuracy Check (YIN / FFT Harmonic Product Spectrum):**
   - For isolated/sustained monophonic notes (`dur >= 0.20s`, `csz === 1`, non-drum), estimate fundamental frequency `f0` at note midpoint.
   - Compute error in cents against `440 * 2^((ev.midi - 69) / 12)`.
   - Flag systematic octave errors (`±1200c`), wrong-root bank mappings, or out-of-tune microtonal passages (`> 15c` error on steady tones).
4. **Spectral Dominance & Harshness Detector (kills shrill trumpet/lead blowouts):**
   - Compute 7-band energy balance on both each stem and the stereo master: Sub (`20–80 Hz`), Bass (`80–250 Hz`), Low-Mid (`250–800 Hz`), Mid (`800–2 kHz`), Presence/Harsh (`2–5 kHz`), Brilliance (`5–10 kHz`), Air (`10–20 kHz`).
   - Flag any single stem accounting for `> 55%` of total mix energy in the `2–5 kHz` presence band for `> 10s` continuously while other stems are active (unless explicitly marked solo).
5. **Artifact & Stability Checks:**
   - NaN/Inf check, DC offset (`> 0.005`), consecutive clipped samples (`>= 3` samples at `0 dBFS`), and unclosed reverb/feedback tails extending `> 8s` after final note-off.

### Stage B — Structured QA Report + Click-to-Audition Output
- Emit `<stem>_audio_qa.json` and concise CLI summary listing:
  - Per-voice scorecard (`coverage %`, `median pitch err cents`, `dead-note windows`, `harshness flags`)
  - Exact `(bar, t0, voice, faultType, severity)` list
  - Ready-to-play audition commands (`--start <t0-2> --end <t0+6>`) or console audio jump links.

### Stage C — Automated Diagnose → Fix → Re-Verify Loop
- Feed `CRITICAL` / `HIGH` audio QA findings back to the SC3 Mix Designer Agent (bounded max 2 auto-fix retries):
  - Silent active window → inspect SynthDef / buffer / gate routing.
  - Harshness blowout → trim voice gain + dynamic EQ notch (`dynEqFreq` / `dynEqMaxCut`) + tame high-register brass/lead cutoff.
  - Octave/pitch mismatch → verify bank `rootMidi` and `startOffsetSec`.
- Re-render via Job 3 `scsynth -N` and re-verify before surfacing to the user.

### Stage D — Validation Against Real Historical Faults
- Run against the known broken-vs-fixed renders from Dec 22–26 (e.g., old silent Mahler Mvt 3 `mvt3-v4.mp3`, shrill Nebulae Dissolving, unmapped GM 114–116 piano fallbacks) — split 50/50 train vs held-out — plus synthetic note-deletion tests to verify zero blind spots and low false-alarm rate (`< 2` false alarms per movement).
- Final sign-off via blind listening test in **Crestiable**.
