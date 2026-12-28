# File formats

Every folder in `exports/` becomes one plugin (VST3, CLAP, standalone).

## plugin.json: the sound, the knobs, the name
- `name`, `tagline`, `why`: product name, one line under it, and the score moment the name comes from
- `code`: 4 characters, unique. `from`: work and movement
- `kind`: `"synth"` (played by MIDI) or `"fx"` (audio in, audio out)
- `voice`: SynthDef played for each note (synth only). `fx`: list of SynthDefs run once, in order, on the whole sound
- `wrap`: true when the voice has no `gate` of its own; the engine then adds the release
- `hold`: value for `sustain` in seconds. `tail`, `voices`, `amp`, `seed`. `level`: the whole output is multiplied by it (1 if left out)
- `knobs[]`: `id, name, unit, min, max, def, skew, arg`. `arg` is the SynthDef argument that names the control bus.
  One knob can drive several: `args: [{arg, from, to, exp}]`, where `from`/`to` are the values at the two ends
- `fixed`: `{arg: value}`, control buses that never move
- `set`: `{synth: {arg: value}}`, how one synth is set up. A number is used as it is (also for audio buses: 0 is the output, 16 the input, 24 to 44 join two synths, 46 is heard nowhere).
  A name means: this argument shares the control bus of that argument
- An effect that writes back to the bus it reads (`bus` with `ReplaceOut`) needs no `set`. In an effect plugin, an audio bus argument called `sidechainBus`, `scBus` or `keyBus` becomes the plugin's sidechain input
- `morph`: which knob is the morph of the face (`knob` id), and `grow`: seconds it takes while a note is held (number, or a knob id)
- `samples[]`: `file, root, gain`
- SynthDefs are in `build/*.scsyndef`, source in `synths.scd`

## face.json: the window
- `work`, `movement`, `source`
- `scenes[]`, sorted by `morph` (0..1): `morph, label, background, text (or null), bg, fg, cursor, palette {"0": "#rrggbb"}`.
  Between two scenes the colours blend and the shaders cross-fade
- `shaders`: `{id: GLSL}`. Copied from the movement without any change (Ghostty / Shadertoy `mainImage` form)
- `art[]`: `name, shape (list of lines), color, motion, morph [from, to]`. Shapes are copied without any change.
  `motion`: `still`, `breathe` (swells with loudness), `strike` (lands on every hit), `sink` (goes down with morph), `drift`, `sag`
