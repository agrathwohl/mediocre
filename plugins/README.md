# Plugins from the works

A sound from a finished work becomes a DAW plugin: VST3, CLAP and a standalone program. SuperCollider is not inside. The SynthDef is turned into plain C++, and the window shows the movement's own shaders and ASCII shapes.

## Make one

```bash
node plugins/generate/index.js --claude-code \
  --scd mvt3_v4.scd --synth m3SurroundSubChorus \
  --score mvt3.abc --bible bible.md --movement docs/mahler-stott/assets/mvt3.json \
  -o plugins/exports/sixty-four-sines

cmake -S plugins -B build -G Ninja -DCMAKE_BUILD_TYPE=Release -DEXPORTS=sixty-four-sines
cmake --build build
```

- `--fx` adds SynthDefs that run on the whole sound. A SynthDef that reads a bus and has no gate becomes an effect.
- `--scsyndef file` alone turns any compiled SynthDef into a plugin with no score, no model call and a plain window.
- With a score, one model call (`--claude-code` or `--agy`) picks the product name from the score, the reason, five more names (`names.json`), and which shaders and shapes the window uses.
- The knobs in `plugin.json` are a draft. Edit names and ranges by hand; a second run keeps your edits and replaces only the name, tagline and reason.
- `sclang` is needed only to compile a patch. The build needs CMake 3.22, a C++20 compiler and Python 3. It downloads JUCE 9.0.7 unless you give `-DJUCE_PATH=`.

## What the compiler covers

All 21 SynthDefs of this repository's own generator, all 72 in the Mahler x Stott patches, and 509 of 717 in SuperCollider's help files and examples. Anything else stops with one line that names the missing block. Missing: FFT, demand UGens, mouse, `Pitch`, `Osc`, disk and record buffers, more than two outputs.

## What is where

| Folder | What |
|---|---|
| `generate/` | patch and score to `plugin.json`, `names.json`, `face.json` |
| `compiler/` | `.scsyndef` to C++ (`compile.py`, `rt.h`), and which knob goes where (`bind.py`) |
| `engine/` | `Engine.h` plays the voices, `Faceplate.h` draws the window, `Plugin.cpp` joins them to JUCE |
| `exports/` | one folder for each plugin. The file formats are in [FORMATS.md](FORMATS.md) |
| `moves/` | finds the ideas of a finished piece, writes `plugin.json` for them, and checks the score's promises: see [its page](moves/README.md) |
| `film/` | records a plugin's window and sound from a script: build with `-DFILM=ON`, then `film_hammer film/hammer.json out`. The effects need a wav to work on, named in their script |
| `tests/` | see below |

`exports/*/build/` (compiled SynthDefs and recordings) and `synths.scd` are not in git, because this repository is public. Without them an export cannot be built. On Linux the window needs `libegl-dev` and `libgl-dev`.

## Tests

| File | Checks |
|---|---|
| `blocks_test.sh` | 212 sound blocks and operators against SuperCollider |
| `engine_test.sh` | no memory allocation while playing, note-off, voice stealing, pedal, block sizes, sample rates |
| `knobs_test.cpp` | how much each knob changes the sound (used by `moves/live_knobs.py`) |
| `against_sc.cpp` | the same notes through SuperCollider and through the C++, sample by sample |
| `clap_test.cpp` | the finished CLAP files, as a host opens them, with allocations counted |
| `carla_test.py`, `reaper_test.lua` | loading and playing in Carla and Reaper |
| `face_test.cpp` | the window |
| `generate.test.mjs` | the generator: `node --test plugins/tests/generate.test.mjs` |

pluginval 10 itself crashes in about 1 run of 8 on Linux, just after it opens a plugin. An empty JUCE plugin does the same: pluginval was built with an older JUCE that has this fault. Run it again.

## Licence

`rt.h` and `rt_fx.h` follow SuperCollider's code and are GPL-3.0-or-later. `dfm1.h` is the DFM-1 filter from sc3-plugins, GPL-2.0-or-later. A plugin built with them must be given out with its source. The way to closed-source builds is in [LICENSING.md](LICENSING.md).
