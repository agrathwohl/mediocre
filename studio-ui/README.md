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
| `RunLine` | Long runs | What it does now, time left by its own past speed, files at each step, redo of one step |
| `Brief` | A wish about one player in one place | Who, what, where. Shows the full command. Empty fields are left out |
| `Ramps` | What a sound does over the piece | One line per setting, with the reason and the words in the score. Drag to change |
| `Bench` | Trying a plugin before it is built | Runs the plugin's own C++ in the browser, alone or inside the piece |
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

## Connecting it to `src/console/server.js`

Every action that the server must hear about leaves as a `request` event with `{ path, body }`, in the server's own shape:

```js
document.querySelector('ms-studio').studio.addEventListener('request', async ({ detail: { path, body } }) => {
  const [method, url] = path.split(' ');
  await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
});
```

Your handler adds what the parts cannot know: `file` for `/api/score/edit-bar`, `runId` for the two `/api/tree` calls. Kept changes go out one bar at a time, because the server has no call that changes several bars at once.

`no endpoint yet: change a ramp` means the server has nothing for this today (`/api/sc3/param` only sets one live value). `GET /api/file` and `plugin <manifest> --def` are placeholders: a download, and the plugin command. `Bench` also sends `build-plugin`, with a `done()` to call when the files exist. For server events: `runLine.feed({ movement, stage, state, minutes, part, of, doing })` and `takes.arrived('b', abc)`.

## Plugins in the browser

`plugins/wasm/build.sh EXPORT_DIR OUT.wasm` compiles one plugin from the same `Engine.h` and `bound.h` as the VST3 and CLAP. On Ubuntu it needs three packages, named at the top of the script. With Nix it needs nothing installed: it fetches a ready-made compiler from `<nixpkgs>` the first time (226 MB; tested with nixos-25.11). Put `plugin.wasm`, `plugin.json` and `face.json` in one folder (samples too, if it has any) and name that folder in `demo.json` under `bench.folders`.

## Limits

- The score reader (`src/console/abc-service.js`) needs each voice's notes on the lines after `[V:id]`, not on the same line. That is how the composer writes them.
- Playing in the browser uses sketch sounds, except for a voice or effect with its plugin loaded. The finished sound is the SuperCollider patch.
- Trills and a few notes next to a tempo change can start slightly off in the browser. On a 96-bar test piece with 11 voices, 1043 of 1056 bars had exactly the notes abc2midi makes.
