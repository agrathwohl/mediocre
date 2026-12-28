# Workflow: Job 3 — Offline `scsynth -N` NRT Stems & Sub-Second Bar-Edit Splicing

## 1. Objective
Eliminate waiting 15–31 minutes in real time via `jack_capture` whenever a composition renders or a few bars are edited:
- **Full movement NRT render:** `>= 6–10×` faster than real time via `scsynth -N`, producing bit-clean 24-bit / 48 kHz multi-channel stems + stereo master.
- **Single-bar / range edit:** `< 1 second` from bar edit to audible audition + updated full-length stems via pre-rolled stem splicing.
- **Keep `--sc3-mode play`** intact for real-time live listening over JACK2.

---

## 2. Why `supernova -N` Failed & Architecture Choice
- `supernova -N` terminates early on certain multi-bus graphs; single-threaded **`scsynth -N`** already rendered 69 minutes of Mahler × Stott (`v4`) in `98s + 95s + 199s` (~`6–10×` real time on 1 core).
- For 4-movement symphonies, running 4 parallel `scsynth -N` processes (1 per movement across CPU cores) delivers `24–40×` aggregate throughput with zero JACK2 xruns!

---

## 3. Implementation Stages

### Stage A — Deterministic Binary OSC Score Compiler (`src/sc3/nrt-osc-builder.js`)
1. Convert the exact patch state (buffer loads `b_allocRead`, SynthDef loads `d_recv`, group/bus/FX instantiation, `_sc3_events.tsv`, `_sc3_cc.tsv`, `_sc3_pb.tsv`, `_sc3_directives.tsv`, ElevenLabs vocal cues, and Section 6 master cues) into a **SuperCollider binary OSC score file (`.osc`)**.
2. Stamp deterministic RNG seeds (`RandSeed.ir(1, seed)`) per voice so repeated renders are bit-identical and spliced segments match seamlessly.
3. Run:
   ```bash
   scsynth -N score.osc _ out_multich.wav 48000 WAV int24 -o <numChannels> -m 131072 -w 1024 -z 64
   ```
4. Split `out_multich.wav` into stereo master (`ch 1..2`) + discrete stems (`ch 3..N`) using our existing pure-Node/ffmpeg splitter, then run `verifySc3RenderWavs()`.

### Stage B — Live-vs-NRT Parity Verification
1. Render a 60-second window with BOTH `jack_capture` (real-time) and `scsynth -N` (offline).
2. Compare per-stem RMS, LUFS (`<= 0.15 dB`), spectral correlation (`>= 0.995`), and onset alignment (`<= 1 ms`).
3. Verify `scsynth -N` handles every SynthDef in `sc3-patch-generator.js` + `assets_manifest.scd` (ElevenLabs buffers).

### Stage C — Sub-Second Bar-Edit Stem Splicer (`src/sc3/stem-splicer.js`)
1. Hook into the console bar editor (`/api/score/edit-bar`) and CLI (`mediocre sc3 --patch-bars 42-46`):
   - Diff old vs new ABC (`diffAbcScores`) to identify **only the modified voice(s) and bar span `[b0..b1]`**.
   - Compute a **pre-roll** (`max(0, t(b0) - preRollSec)`, default 6s for sustained notes/FX state) and **tail margin** (`t(b1) + tailSec`, default 6s for reverb/delay decay).
   - Run `scsynth -N` ONLY for the modified voice(s) across `[tPre..tTail]` (takes `~150–400 ms`!).
   - **Splice** the re-rendered voice stem into the cached full-length stem WAV with sample-accurate cosine crossfade (`5 ms`) at a quiet/zero boundary.
   - **Fast master re-sum:** Re-run only the lightweight `mcGlobalFx + mcMaster` bus pass over the cached + updated stems (runs at `~30–50×` real time — `< 0.5s` for most pieces, or local window sum for instant audition).
2. **Stateful / feedback voice guard:** Flag voices with feedback/self-oscillating SynthDefs so their splice window extends to the next silence gate (`hardGates`) or full stem re-render automatically.

### Stage D — CLI & Benchmarking
- Add `--sc3-mode nrt` (fast offline 24-bit stems) alongside `--sc3-mode play` and `--sc3-mode silent`.
- Benchmark 100 real bar edits (keypress → audio) and compare spliced stems against full NRT renders (verify untouched stems are SHA-256 identical).
- Hold-out validation: Mahler Mvt 1 + one piece with feedback synths (`mcFeedbackChain`).
