# Ideas in finished works

Finds what several sounds or voices do together in a finished piece, and checks whether the piece does what its documents promise. The two kinds never mix:

1. **Sound ideas** (effect chains, one sound that turns others down, settings that move together) become `plugin.json` files, which the plugin compiler reads.
2. **Score ideas** ("this note is held back until movement 3") are only checked. They never become plugins.

## Run

```bash
cd plugins/moves
recorder/record.sh mvt1.scd mvt1.osc                      # what the patch sends to the sound server (needs sclang)
python3 from_midi.py mvt1.abc mvt1.mid mvt1               # mvt1_segs.tsv and mvt1_notes.tsv
python3 find.py work.json out                             # sound ideas: out/plugins/*/plugin.json, and the command that builds each one
node promises.mjs work.json out --claude-code             # score ideas: out/promises.md
node promises.mjs work.json out --again                   # measures the same promises again, without a model call
```

`work.json` names the files of the piece; the top of `find.py` lists them. Needs Python 3 with numpy, and `scsynth`.

To make a finished plugin, copy `out/plugins/NAME` to `plugins/exports/`, then run the printed command with that folder as `-o`, plus `--score`, `--bible`, `--movement` and `--claude-code`. The Mahler x Stott plugins "Test Copy" and "Mouths Open" were made this way.

## Good to know

- `render.py` renders a place twice: as it is, and with one thing taken out. It fixes the random numbers and also renders the same thing twice. A change counts only if it is at least 0.5 dB and at least twice the difference between two equal renders.
- In `promises.mjs` the model reads the documents and writes the list. The program does all the measuring. The model does not see the results.
- A "NO" in `promises.md` is a place to look at, not proof of a fault. Some come from the model reading the document too strictly.
- `measure.py` also warns about lines of music without a bar line. In them a sharp or flat runs on, and wrong notes sound.

| File | What |
|---|---|
| `find.py`, `moves.py`, `paths.py`, `notes.py` | find the ideas |
| `spec.py` | writes `plugin.json` |
| `live_knobs.py` | builds the sound engine of a new plugin, turns every knob, and takes out the ones that do nothing. `generate/index.js` runs it before a plugin of `find.py` gets its name |
| `reason.mjs` | names the ideas that were found, with a quote for each |
| `promises.mjs`, `measure.py` | list and check the promises |
| `record.py`, `render.py`, `words.py` | read the recording, compare sounds, read the score's written lines |
| `recorder/` | records a patch without a sound card |
