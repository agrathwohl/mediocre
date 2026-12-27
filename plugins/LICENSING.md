# Licensing: how to be able to sell closed-source builds

Checked 27 December 2026. This is a plan, not legal advice. Do not give this file to the clean writer (part 3): its author has read `rt.h`.

## 1. Recommendation

**Rewrite `rt.h` and `rt_fx.h` as plain C++ from textbooks, in a clean room. Do not move to Faust.** Until that is done, release the plugins as open source.

- **Why not Faust.** Its compiler is no problem: [Grame says](https://faustdoc.grame.fr/manual/faq/) the output depends only on the licences of the input files. But its look-ahead limiters and most of its compressors are GPL-3, its envelopes have other shapes, and voices, buses and doneAction would still need C++. Use single functions only where the table says so.
- **Work.** The five exports use 25 audio blocks plus arithmetic. My estimate, not measured: 2 to 3 weeks of work in total for two people. `hammer` alone needs 6 blocks, a few days. Agents write faster; your listening and the record keeping stay.
- **Money.** JUCE costs $0 until $20,000 a year, then $40 a month or $800 once per person (part 4). VST3, CLAP and the textbooks are free. Get a quote for a lawyer to read the record before the first closed sale.

**What applies today.** [JUCE's own terms](https://juce.com/legal/juce-9-licence/) (2.3) forbid mixing it with GPL code. So a build with the present `rt.h` must use JUCE under AGPL-3 and come with its full source (GPL-3 section 13 allows that mix). You may charge for it, but a buyer may pass it on.

**Do now:** `package.json` says MIT and there is no LICENSE file. Before `plugins/` is pushed, put a GPL-3-or-later notice at the top of `rt.h` and `rt_fx.h`, and say in `plugins/` that MIT does not cover them.

## 2. The blocks

Used by: **H** hammer, **S** sixty-four-sines, **D** drowning, **W** worn-cassette, **C** cello-to-tape. **(!)** = the textbook does not define the behaviour; the spec sheet must, from measurements. "Closeness" is what I expect, not a test result.

Faust licences are from [faustlibraries](https://github.com/grame-cncm/faustlibraries) at commit d501ba4:
- **STK**: STK-4.3, an MIT-style licence. Ship its notice.
- **MIT**: ship its notice.
- **LGPL+E**: LGPL with an exception that lets compiled code be closed.
- **GPL-3**: do not use.

| Block | Used by | What it does | Source for the clean version | Faust function, licence | Closeness |
|---|---|---|---|---|---|
| `EnvGen` (!) | H S W C | Breakpoint envelope with a gate | Segment curves are school maths. Gate, release, retrigger and first/last sample: help pages `Env`, `EnvGen`, plus measurement | `en.asr`, `en.adsr`, LGPL+E; other shapes | Same curve; edges can move by a block (1.3 ms) |
| doneAction (!) | H S W C | Frees a voice when its envelope or line ends | Help page `Done`. Only 2 and 14 are used | none | Same, if the end time is measured |
| `Line` (!) | H | Straight ramp, then done | School maths; end rule measured | `ba.line`, LGPL+E; not the same behaviour | Same |
| `SinOsc` (!) | H S W C | Sine | Compute the sine directly, or a table: Smith, online books. Table precision is not in any textbook | `os.osc`, LGPL+E (table without interpolation) | Same to the ear, slightly cleaner |
| `LPF`, `HPF` | LPF: D W C; HPF: all | 2nd-order Butterworth | Smith, *Introduction to Digital Filters*, "Butterworth Lowpass Design"; Bristow-Johnson, [Audio EQ Cookbook](https://www.w3.org/TR/audio-eq-cookbook/) | `fi.lowpass(2)`, `fi.highpass(2)`, STK | Near identical when still. (!) How coefficients glide when the knob moves |
| `BPeakEQ` | W C | Peak EQ | Same cookbook, peaking EQ, Q = 1/rq | `fi.svf.bell`, STK | Near identical |
| `BHiShelf` | none | High shelf | Same cookbook, high shelf, S = 1/rs | `fi.svf.hs`, STK | Near identical |
| `RLPF` (!) | D | Resonant low-pass | Cookbook LPF with Q. The original is not the cookbook filter | `fi.resonlp`, STK | Differs at high resonance and high cutoff; retune by ear |
| `LeakDC` | all | Removes DC | Smith, *Introduction to Digital Filters*, "DC Blocker" | `fi.zero(1) : fi.pole(c)`, STK | Near identical |
| `Lag`, `LagUD` | Lag: S D W C; LagUD: H S D | Exponential smoothing; separate up and down times | One-pole filter, 60 dB time (help page `Lag`); Smith, same book | `si.smooth`, LGPL+E; `si.lag_ud`, STK | Near identical |
| `Amplitude` (!) | D | Peak follower | Giannoulis, Massberg, Reiss, JAES 60(6), 2012. Meaning of the times: measure | `an.amp_follower_ar`, LGPL+E | Close; attack and release need a fit |
| `Compander` (!) | S | Hard-knee compressor | Same paper. The help page says RMS level, but the present version follows peaks: trust the measurement | `co.compressor_mono`, STK. Not `co.peak_compression_gain_*`: GPL-3 | Close; the "sixty-four" pumping needs listening |
| `Limiter` (!) | D C | Look-ahead limiter, delay of twice its time | Help page gives the delay and "no overshoot"; the gain curve is not published. Design: same paper, plus a delay | **`co.limiter_lad_*` is GPL-3: do not use** | Same ceiling and delay, slightly different pumping |
| `FreeVerb2` | D C | Reverb | Original Freeverb by "Jezar at Dreampoint", June 2000, [public domain](https://ccrma.stanford.edu/~jos/pasp/Freeverb.html); Smith, *Physical Audio Signal Processing*; Moorer, CMJ 3(2), 1979; Schroeder, JAES 10(3), 1962. The SuperCollider file is GPL: do not use it | `re.stereo_freeverb`, LGPL+E | Same character. (!) Match the `room` and `damp` knob ranges by measurement |
| `AllpassC` | D C | Schroeder allpass | Equation printed in its help page; Schroeder 1962; Smith, "Schroeder Allpass Sections" | `fi.allpass_fcomb`, STK (linear interpolation) | Near identical. (!) Start-up before the first echo |
| `DelayC` | D C | Moving delay | Cubic interpolation: Catmull and Rom, 1974; Niemitalo, [*Polynomial Interpolators*](http://yehar.com/blog/wp-content/uploads/2009/08/deip.pdf), 2001 | `de.fdelay4`, LGPL+E; `it.interpolate_cubic`, MIT | Near identical |
| `DelayN` | none | Whole-sample delay | School maths | `de.delay`, LGPL+E | Same |
| `PlayBuf`, `BufRd`, `Phasor`, buffer info | W C | Sample player and loop | Niemitalo, as above; linear interpolation. (!) End of sample, loop wrap | `it.interpolate_linear`, `it.interpolate_cubic`, MIT. Not `it.frdtable`: LGPL-3, no exception | Near identical |
| `LFNoise0` | C | Random steps | School maths | `no.lfnoise0`, LGPL+E | Same statistics, other values |
| `LFNoise2` (!) | D W C | Smooth random curve | Help page says only "quadratic". Quadratic spline through random points (any spline textbook) | `no.lfnoise`, LGPL+E (filtered steps, another curve) | Same kind of drift, another random path |
| `PinkNoise` | C | Pink noise | [Voss-McCartney](https://www.firstpr.com.au/dsp/pink-noise/), named in the help page | `no.pink_noise_vm`, `no.pink_noise`, LGPL+E | Same spectrum and level, other values |
| `Rand`, noise source, seed (!) | D W C | Random numbers | L'Ecuyer, *Math. of Computation* 65, 1996, pp. 203-213; or any public generator. The seeding is SuperCollider's own: choose a new one | `no.noise`, LGPL+E | Never the same values, so never a null test |
| `Pan2`, `XFade2`, `Balance2` | Pan2: W; XFade2: C | Equal-power pan and fade | cos/sin law, any audio textbook | `sp.constantPowerPan`, `ef.dryWetMixerConstantPower`, LGPL+E | Near identical |
| `PitchShift` (!) | none | Overlapping grains | Dattorro, "Effect Design, Part 2", JAES 45(10), 1997. The help page gives window and overlap | `ef.transpose_windowed`, MIT (Hann windows) | Audibly different |
| `LocalIn/Out`, buses, arithmetic, `tanh`, `Sanitize` | all (LocalIn/Out: none) | Plumbing | School maths, `std::sin`, `std::tanh`. (!) Order and mixing of buses | not needed | Same |

**Also needs a rewrite: `compile.py`.** It writes its own text into every plugin, and that text follows SuperCollider rules (when values glide, how voices start). The operator numbers can be found cleanly by compiling one tiny SynthDef per operator. `bind.py`, `Engine.h` and `Bind.h` hold no SuperCollider code, but they were written in the same session as `rt.h`, with the SuperCollider source open. To be safe, they join the rewrite too: about 200 lines. The `.scsyndef` files are output from your own SynthDefs; GPL-3 section 2 covers output only if its content is itself a covered work.

## 3. Clean-room procedure

| | Person A: spec and tests | Person B: writer |
|---|---|---|
| May read | SuperCollider help pages, this file, everything here | The spec sheet, the books and papers above, Faust functions marked STK, MIT or LGPL+E |
| May not | Send B any code, constant or comment from SuperCollider or `rt.h` | See SuperCollider source, `rt.h`, `rt_fx.h`, `compile.py`, generated headers, or this file. Must never have read them |

1. **Spec sheet, one page per block, by A.** Inputs, units, ranges, edge behaviour, measured curves (WAV and CSV), allowed error, the source to use. No code, no internal constants, new function names. The help pages are CC BY-SA: write the facts in your own words.
2. **B writes the code**, and notes the book or paper beside each formula.
3. **A tests against the present version as a black box.** B gets only the result and the audio.
   - Filters, EQ, pan, delay, sample player: null test with still knobs, starting at -80 dB below the signal. Loosen it only with a written reason.
   - Envelopes, limiter, compressor: level curves, and when each stage starts and ends.
   - Noise: spectrum, level and range over a minute.
   - Whole plugins: blind A/B by you. "Different but good" is a pass.
4. **Record, in its own folder:** who did what and when, a signed statement from B, all spec versions, sources with dates, every question and answer, test results. For agents: full transcript, model version, list of files opened.

**If B is a language model, this is a grey area.** It has very probably seen SuperCollider's source in training, so "never read it" cannot be claimed. I found no court ruling that settles this; in March 2026 the same dispute broke out over a [model-written rewrite of chardet](https://lwn.net/Articles/1061534/). The procedure removes the risk of copying from files on your disk. **It leaves the risk that the model repeats GPL code from memory.** To shrink it: A searches the result for passages similar to SuperCollider's, and a person writes the (!) blocks. Also, the [US Copyright Office](https://www.copyright.gov/newsnet/2025/1060.html) says prompts alone do not make model output copyrightable, so your own claim to such code may be weak.

## 4. Other parts that need a decision

- **JUCE 9** ([prices](https://juce.com/get-juce/), per person, before tax). Closed-source sales are allowed on all three:

  | Tier | Yearly limit | Price |
  |---|---|---|
  | Starter | $20,000 | free |
  | Indie | $300,000 | $40 a month or $800 once |
  | Pro | none | $175 a month (12 months minimum) or $3,500 once |

  - For a person, only money from using JUCE counts towards the limit. **For a company, all its income counts, and that of linked companies.**
  - If you stop a subscription, you must stop distributing. The one-off licence does not end, but does not cover JUCE 10.
  - Section 1.12: you may not offer a JUCE product or service that makes other JUCE products. Ask sales@juce.com before other people make plugins with this generator.
- **VST3**: MIT since SDK 3.8, also the copy in JUCE. Using the name is optional. If you do, [Steinberg's guidelines](https://steinbergmedia.github.io/vst3_dev_portal/pages/VST+3+Licensing/Index.html) ask for the VST Compatible logo on every page that mentions VST, ® at first use, and "VST is a registered trademark of Steinberg Media Technologies GmbH." Never "VSTi", never in a company name.
- **CLAP, clap-helpers, clap-juce-extensions**: all MIT. Ship the notices.
- **ASIO and AAX**: leave both off. Closed builds need a separate agreement with Steinberg or Avid.
- **Cello samples: known and fine.** University of Iowa Musical Instrument Samples, cello G string. I compared the four WAVs with the Iowa files and they match. Iowa allows "any projects, [without restrictions](https://theremin.music.uiowa.edu/MIS.html)"; save a dated copy of that page. This covers only these four files. The Mahler x Stott patches also name SSO, whose [licence](https://creativecommons.org/licenses/sampling+/1.0/) does not fit paid plugins.
- **Shaders and art**: yours. One check: 15 of the 24 Mahler x Stott shaders contain a one-line random function in a widely copied style (`h21`, `h11`). I found no credit or source for it. Write your own for closed builds.
- **Fonts**: none are baked in; `Faceplate.h` uses the computer's own monospace font. The website's JetBrains Mono (OFL-1.1) may be embedded in paid software with its licence text.
- **Notices**: add a file with the licences of JUCE's dependencies (`JUCE.spdx.json`), VST3, CLAP, and any STK or MIT Faust code.

## 5. Order of work

Each step finishes the DSP of one plugin. Counted from the `.scsyndef` files of the five exports.

| Step | Plugin | New blocks |
|---|---|---|
| 0 | none | GPL notices; spec sheet format; clean `compile.py`; buses, arithmetic, doneAction |
| 1 | hammer | `EnvGen`, `SinOsc`, `HPF`, `LeakDC`, `LagUD`, `Line` |
| 2 | sixty-four-sines | `Lag`, `Compander` |
| 3 | drowning | `LPF`, `RLPF`, `Amplitude`, `LFNoise2`, `DelayC`, `AllpassC`, `FreeVerb2`, `Limiter` |
| 4 | worn-cassette | `PlayBuf`, `BufRd`, `Phasor`, buffer info, `BPeakEQ`, `Pan2`, `Rand` |
| 5 | cello-to-tape | `LFNoise0`, `PinkNoise`, `XFade2` |

Leave out until a plugin needs them: `PitchShift`, `BHiShelf`, `Balance2`, `DelayN`, `LocalIn/Out`, cubic `BufRd`, and envelope loops.

**Decide after step 1.** If hammer sounds right and the record is easy to keep, go on. If not, stay open source and sell that way.
