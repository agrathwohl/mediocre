# Studio parts

Interface parts for the studio: Astro components, the web components behind them, and their styles. The page in `src/pages/index.astro` is the library that shows every part working. It is not a studio page.

```sh
npm install
npm run dev                          # with the small hand-made sample
npm run build && npx astro preview   # dist/ works from any folder
npm run check                        # note reader and bar edits, tested on the sample
```

## The parts

| Astro component | What is hard | What it does |
|---|---|---|
| `ScoreMap` | Finding one voice in a few bars | Drag to mark bars and voices, solo, mute, zoom, read what the score asks for there |
| `Notation` | Reading ABC | The marked bars as sheet music, piano roll or text. Drag a note, or type; all three follow |
| `BarEditor` | Changing one bar only | Before and After, the list of bars that would move, keep, one-step undo, notes pinned to bars |
| `Gate` | Answering a run that waits for you | Review points you can hear, tick and send. Shows the exact text the composer gets |
| `Takes` | Comparing and joining two forks | Swap while it plays, map of bars that differ, one choice per voice, clear warning before anything is deleted |
| `Dossier` | Waiting for the notes | All that a run writes besides the notes, in tabs that fill while you read |
| `RunLine` | Long runs | What it does now, time left by its own past speed, files at each step, redo of one step |
| `Brief` | A wish about one player in one place | Who, what, where. Shows the full command. Empty fields are left out |
| `Ramps` | What a sound does over the piece | One line per setting, with the reason and the words in the score. Drag to change |
| `Bench` | Trying a plugin before it is built | Runs the plugin's own C++ in the browser, alone or inside the piece |
| `Flow` | Ten agents and very long answers | Every step of the agents in one line each, and only the few findings worth knowing. The full log of a step opens only when you ask for it |
| `Desk` | Balance and files | Fader, meter, solo and mute per voice; everything that is ready to take |
| `Transport` | | Play bar. Space plays, L loops |

All of them sit inside `<Studio src="run.json" mark="5-8:Lead,Bass">`. It holds one shared state (`src/lib/studio.js`): marked bars, who you hear, what plays, drafts, kept changes, versions. A part never changes the music by itself; it calls a method there and every other part follows. `RunLine` and `Brief` also work alone.

## The run

`run.json` is one file with everything the parts read. Make it from the files of a finished run. No model is called, and the input is only read:

```sh
export MEDIOCRE_ABC2MIDI=/path/to/abc2midi
node scripts/make-run.mjs OUT.json --abc piece.abc --session piece_session.json
node scripts/make-run.mjs OUT.json --stem dir/piece_1      # after the sc3 step: reads the _sc3_meta, _sc3_events and _bespoke_manifest files
```

To see your own run in the library, make a folder with `demo.json` (copy `sample/demo.json`) and the run files, then `node scripts/demo.mjs FOLDER`. `private/` and `public/run/` are ignored by git.

## The Studio page (`/studio/`)

The page has three steps, with a switch at the top: **New piece**, **Piece** and **Score**. The play bar is always at the bottom.

- **New piece**: the form for a run, with the exact command always on screen. Start runs that command (plus a free `--web-port`) in a process of its own with its own Studio page, so it goes on when you close this one; all it says is in `studio_runs/`. Singing with ElevenLabs is off until you press it. Only in the `console` command, not on the page of a run. Start the console with your own `--abc2midi`, and the form uses it.
- A line at the top of every step shows what the composer does now, with its words as they come (`live` events of `/api/events`, from `src/utils/live.js`), how long it takes and how long it usually takes.
- **Piece** opens first: every movement as a row of parts, with the notes as they are written. Choose a part, a movement or the sound that is not made yet and say what should happen there, or tap an idea. The wish goes to the composer when that part starts (`POST /api/wishes`, `src/utils/wishes.js`). Wishes need a run that is started with this version.
- **What the agents do**, below the parts of the piece: every step from the study of the styles to the plugins, with the agent that works now, the score that QA gave and how it moved. **Worth knowing** beside it shows a few short lines, and only when there is something: a score that moved, a serious fault, a new sound, the best moment that the audio critic heard. No model is asked for this (`src/console/insights.js`). A line can play its bars, or hand the fault to the run or to a new version. **Full log** on a step loads all that its agents wrote. Data: `GET /api/flow`, and `GET /api/flow?step=ID` for one full log (`src/console/agent-flow.js`).
- **The audio critic**: turn on *Listen to it and improve it* in the form (`--audio-critic`), or start it later at the step *Listen to the recording*. It needs the program `agy`, and to improve by itself also what recording needs (`scsynth`, `jackd`).
- **Full plan and files**, below that. It is hidden until something is written: how far the run is, movement by movement, and all it writes besides the notes: the text about the two styles, the drum kit, the movements, the parts, its text about the score and the sound plan. Data: `/api/state`, which reads `_process.json`, `logs/trace.log` and `_studio_run.json`.
- **Score**: one screen for a piece. At the start nothing is marked. Click the score to play from there. Drag over it to mark bars, or click a name to mark a voice. Each voice has solo, mute and a level. Each new part comes in by itself while the run writes it; your place, marks and solos stay. When the run waits for you, its question stands beside the score. The panel beside the score has five tabs:
  - **Change**: for the marked notes: pitch, loudness, accent, staccato, marcato, tenuto, slide or silence. You hear a change first; Keep writes it into the score. While a run works you can also send words about these bars to its composer.
  - **Sounds**: see what each sound of the patch, each voice in the mix and the whole mix do bar by bar, and drag a line to change it. You hear it before you keep it. After the first improve round the run already makes a patch, and its sounds stay usable here while the later rounds run. It needs the `.scd` with its `_bespoke_manifest.json`, `_sc3_meta.json` and `_sc3_events.tsv`; the score itself may be missing.
  - **Plugins**: every new sound of the piece. Make one or all into VST3 and CLAP, or play it here with keys, alone or inside the piece. *Make its new sounds into plugins* in the form does this by itself at the end of a run (`MEDIOCRE_STUDIO_PLUGINS=1`).
  - **Save**: make WAV files (24 bit, at the sample rate of your sound card): the mix, one file per voice, or all voices in one multitrack file. The page writes them while it plays, so it takes as long as the music and needs no JACK. The files go to a new folder in `studio_takes/` and are checked for level and silence. Pick a saved one to hear it. **Keep these levels** writes your levels into the `.scd`, after a copy.
  - **Agents**: the same steps and findings, for the movement that is open.
- **Try another version**, above the score: two ideas (forks) from the same version. Type an idea and the run's composer changes a copy to fit it (one round, with `--claude-code`), or take a copy and change its bars yourself. Swap the two while they play, then join them voice by voice. A fork that you join or let go is copied to `studio_history/` first. The work files are in `studio_forks/`.

## Where the sound comes from

Play runs the score's own SuperCollider patch. scsynth, the part of SuperCollider that makes the sound, runs inside the page (package `supersonic-scsynth`, a WebAssembly build). `sclang` runs the patch on the Studio's computer, and `src/console/page-sound.js` passes its commands to the page (`src/lib/scsynth.js`). So you hear the patch's synths, samples, effects and mix. It needs `sclang` and the samples on that computer. It does not need JACK or supernova.

- A bar you changed, a fork or an older version goes through your own abc2midi first (`--abc2midi`), so marks and `%%` commands sound as that program plays them.
- A version without a patch of its own uses the newest patch of the same movement. A movement with no patch at all gets one in a temporary folder, with standard sounds. No model and no ElevenLabs call is made for that.
- Samples are read into the page before the music starts: only those the marked bars need, then the rest while it plays.
- `supersonic-scsynth` has the AGPL-3.0-or-later license. The build copies it, with its license, into `public/scsynth/`, which git ignores.

**Ask me**, at the top, sets how often the run stops and asks. You can change it at any time of the run.

```sh
cd studio-ui && npm install && npm run build     # once, and again after a change here
node src/index.js --claude-code console          # opens on the runs in your folder, at http://127.0.0.1:3333
node src/index.js --claude-code generate ... --web   # the same page, live, while a run is working
```

- When a run ends, its page stays open until you close it. Then the command ends (or press Ctrl+C).
- A kept change is written into the run's own files: a bar into the score, a sound's line into the patch and its `_bespoke_manifest.json`. Before each write, copies go to `studio_history/<time>/` next to them.
- Plugins go to `studio_plugins/` next to the run. One browser build and one VST3/CLAP build can run at a time. The first VST3/CLAP build fetches JUCE and can take 10 minutes or more.
- A changed line does not change files you already saved. Save the piece again to have it there.
- A running composer holds its own copy of the score. Your changed bars reach it only when you send them with your answer.
- The seven places where a run can stop, and what each button does there, are in `src/lib/answers.js`.

## Connecting the parts

`<ms-studio>` has a `send(path, body)` property. Give it `call` from `src/lib/server.js` and every action goes to `src/console/server.js`; when the server refuses, the part shows the reason and changes nothing. Without it (the library page) actions leave only as `request` events.

| Part | Call | Give it |
| --- | --- | --- |
| BarEditor, Notation | `POST /api/score/edit-bars` | `file` in the run (`GET /api/studio/run` adds it) |
| Ramps | `POST /api/sc3/ramps` | `manifest` in the run; `all` also lists sounds that never move |
| Bench | `POST /api/plugins/wasm`, `/api/plugins/build` | `manifest` in the run, `folders`, `files` and `silent` from `GET /api/plugins`; later `bench.stock(...)` and `bench.feed(jobs)` |
| Takes | `POST /api/forks`, `/api/forks/drop`, `/api/tree/synthesize` | props `run`, `parent`, `from`, `kids`; later `takes.feed(kids)`. The run needs the other version as `abcBefore` (`GET /api/studio/run?file=B&before=A`) |
| Brief | `POST /api/jobs/piece` | `brief.call = call`, props `abc2midi`, `out` from `GET /api/brief`; later `brief.feed(jobs)` |
| Gate | `POST /api/gate/resolve`, `/api/gate/mode` | the pending gate, and `live: true` |
| RunLine | `POST /api/jobs/...` | `abc` and `script` per movement |
| Desk | `GET /api/file?download=1` | `paths` per file |

Without a server, `Bench` sends `build-plugin` with `done([{ name, path }])` and `failed(why)` for the end of the job. For news from the server: `runLine.feed({ movement, stage, state, minutes, part, of, doing })` and `takes.arrived('b', abc)`.

Jobs always use `--claude-code`, and never paid singing unless the call says `paidSinging: true`.

## Plugins in the browser

`plugins/wasm/build.sh EXPORT_DIR OUT.wasm` compiles one plugin from the same `Engine.h` and `bound.h` as the VST3 and CLAP. On Ubuntu it needs three packages, named at the top of the script. With Nix it needs nothing installed: it fetches a ready-made compiler from `<nixpkgs>` the first time (226 MB; tested with nixos-25.11). Put `plugin.wasm`, `plugin.json` and `face.json` in one folder (samples too, if it has any) and name that folder in `demo.json` under `bench.folders`.

## Limits

- The score reader (`src/console/abc-service.js`) needs each voice's notes on the lines after `[V:id]`, not on the same line. That is how the composer writes them.
- The library page has no server, so nothing plays there. In the Studio, a sound module of SuperCollider that the browser version does not have (known: DFM1) is silent, and the play bar says so.
- Trills and a few notes next to a tempo change can start slightly off in the browser. On a 96-bar test piece with 11 voices, 1043 of 1056 bars had exactly the notes abc2midi makes.
