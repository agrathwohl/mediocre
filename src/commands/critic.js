/**
 * Standalone `mediocre critic <input>` CLI Command.
 *
 * Strictly uses `agy` (`gemini-4-neon`, `--effort high`) with native multimodal audio `read_file`
 * regardless of whatever global provider flag (`--claude-code`, `--model`, `--api-key`, etc.)
 * is passed on the CLI.
 *
 * Accepts:
 *   - Rendered audio files (`.wav`, `.mp3`, `.flac`, `.ogg`, `.m4a`, `.aiff`)
 *   - `.abc` files (auto-prefers sibling rendered SC3 stereo WAV if present, else renders audition WAV)
 *   - `.mid` files (renders audition WAV)
 *
 * Saves `<stem>_critic.json` and `<stem>_critic.md` alongside the input (or `-o <dir>`) unless `--no-save`.
 */

import fs from 'fs';
import path from 'path';
import {
  critiqueAudioWithAgent,
  formatAudioCriticMarkdown,
  averageAudioCriticScore,
} from '../agents/audio-critic/index.js';

export async function criticCommand(inputPath, options = {}) {
  const {
    abc = null,
    genre = '',
    brief = '',
    chunkSec = 240,
    forceMidiRender = false,
    output = null,
    save = true,
    json = false,
  } = options;

  const { critique, meta } = await critiqueAudioWithAgent({
    inputPath,
    abcPath: abc,
    genre,
    userInstructions: brief,
    chunkSec: Number(chunkSec) || 240,
    forceMidiRender: Boolean(forceMidiRender),
    quiet: Boolean(json),
  });

  let jsonOutPath = null;
  let mdOutPath = null;
  if (save) {
    const outDir = path.resolve(output || path.dirname(path.resolve(inputPath)));
    fs.mkdirSync(outDir, { recursive: true });
    const stem = meta.baseStem || path.basename(inputPath, path.extname(inputPath));
    jsonOutPath = path.join(outDir, `${stem}_critic.json`);
    mdOutPath = path.join(outDir, `${stem}_critic.md`);

    const payload = {
      schemaVersion: 1,
      avgScore: Number(averageAudioCriticScore(critique).toFixed(2)),
      meta,
      critique,
    };
    fs.writeFileSync(jsonOutPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    fs.writeFileSync(mdOutPath, formatAudioCriticMarkdown(critique, meta), 'utf8');

    if (!json) {
      console.log(`💾 Saved critic JSON: ${jsonOutPath}`);
      console.log(`📝 Saved critic report: ${mdOutPath}`);
    }
  }

  if (json) {
    console.log(JSON.stringify({ avgScore: Number(averageAudioCriticScore(critique).toFixed(2)), meta, critique }, null, 2));
  }

  return { critique, meta, jsonOutPath, mdOutPath };
}
