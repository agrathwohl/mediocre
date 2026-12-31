/**
 * MEDIOCRE Studio — starts a new piece from the form on the page. It runs the same command that the page shows, in a process of its own
 * with its own Studio page, so the piece goes on when this Studio is closed. All it says goes to studio_runs/<time>.log and to this terminal.
 */
import fs from 'fs';
import net from 'net';
import path from 'path';
import { getAbc2midiBinary } from '../utils/llm-client.js';
import { refuse } from './studio-files.js';

const TEXT = { classical: '-C', modern: '-M', style: '-s', producer: '--producer', instruments: '--instruments', instructions: '--instructions' };
const PROVIDERS = ['--claude-code', '--agy'];   // never a paid API

/** The settings of STUDIO_CONTRACT.md. Without them the CLI leaves its agents out */
export const SETTINGS = {
  USE_AGENTS: 'true',
  AGENT_TITLE: 'true',
  AGENT_COMPOSITION: 'true',
  AGENT_QA: 'true',
  AGENT_DESCRIPTION: 'true',
  AGENT_ORNAMENTATION: 'true',
  AGENT_MIDI_EXTENSIONS: 'true',
  AGENT_SEQUENTIAL: 'true',
  AGENT_SC3: 'true',
  SC3_OUTPUT: 'true',
  MEDIOCRE_STUDIO_EVENTS: '1',
};

/** Makes the new sounds of the finished piece into VST3 and CLAP plugins, before the run ends (server.js, close) */
export const PLUGINS_AT_END = 'MEDIOCRE_STUDIO_PLUGINS';

/** What the page needs to show the exact command. where: the folder for the files, seen from the workspace */
export const briefBase = (where) => ({ abc2midi: getAbc2midiBinary(), out: where || 'output', providers: PROVIDERS, settings: SETTINGS });

/** The parts of the command after `node src/index.js`. Only what the person filled in; nothing is added in silence. */
export function commandOf(b, { abc2midi, out }, port) {
  const word = (k) => { const v = b[k] ?? ''; if (typeof v !== 'string' || v.length > 20000) throw refuse(400, 'BAD_FORM', `This field must be text: ${k}`); return v.trim(); };
  const count = (k, most) => { const n = Number(b[k]); if (!Number.isInteger(n) || n < 1 || n > most) throw refuse(400, 'BAD_FORM', `This must be a whole number from 1 to ${most}: ${k}`); return String(n); };
  if (!PROVIDERS.includes(b.provider)) throw refuse(400, 'BAD_FORM', 'Choose who composes: Claude Code or agy');
  if (!word('classical') || !word('modern')) throw refuse(400, 'BAD_FORM', 'Say where the form and the sound come from');
  if (word('model') && !/^[\w.:/[\]-]{1,120}$/.test(word('model'))) throw refuse(400, 'BAD_FORM', 'This is not the name of a model');
  const args = [b.provider, ...(word('model') ? ['--model', word('model')] : []), '--abc2midi', abc2midi, 'generate', '-o', out];
  for (const [k, flag] of Object.entries(TEXT)) if (word(k)) args.push(flag, word(k));
  if (b.solo === true) args.push('--solo');
  args.push('--movements', count('movements', 12), '--sequential', '--max-iterations', count('passes', 20), '--interactive', '--web', '--web-port', String(port), '--sc3');
  if (b.record === true) args.push('--sc3-render');
  if (b.listen) args.push('--audio-critic', '--max-audio-revisions', count('listen', 10));
  args.push(...(b.sing === true ? ['--sc3-elevenlabs', 'auto'] : ['--no-sc3-elevenlabs']));   // singing costs credits, so only when it was chosen
  return args;
}

export const freePort = () => new Promise((ok, no) => { const s = net.createServer(); s.once('error', no); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });

/** A new file for what the run says */
export function logFile(rootDir) {
  const dir = path.join(rootDir, 'studio_runs');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}.log`);
}
