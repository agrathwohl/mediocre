#!/usr/bin/env node
/**
 * MEDIOCRE Studio — writes one fork: takes a copy of a score and has the run's own composer change it to fit one idea.
 *
 *   node src/console/fork-job.js --claude-code|--agy SCORE.abc --from START.abc --idea TEXT --work FOLDER
 *
 * SCORE.abc is the fork, a copy of START.abc. It changes only when the composer is done. All it writes on the way stays in FOLDER.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { movementStem } from './studio-run.js';

/** state: working, done, same (the composer changed nothing) or failed, with the reason in `why` */
export async function writeFork({ score, from, idea, work, compose }) {
  const note = path.join(work, 'fork.json');
  const say = (state, more) => { const t = `${note}.tmp`; fs.writeFileSync(t, JSON.stringify({ state, idea, at: new Date().toISOString(), ...more }, null, 1)); fs.renameSync(t, note); return state; };
  fs.mkdirSync(work, { recursive: true });
  say('working');
  try {
    const own = path.join(work, 'score.abc');
    fs.copyFileSync(score, own);
    const before = fs.readFileSync(own, 'utf-8');
    const after = await compose({ abcFilePath: own, about: path.join(path.dirname(from), `${movementStem(path.basename(from, '.abc'))}.abc`), idea });
    if (typeof after !== 'string' || !after.trim()) throw new Error('The composer gave back no score');
    if (after.replace(/\s+/g, ' ') === before.replace(/\s+/g, ' ')) return say('same');
    if (!fs.existsSync(score)) return say('failed', { why: 'This fork was let go while it was being written' });
    fs.writeFileSync(`${score}.tmp`, after);
    fs.renameSync(`${score}.tmp`, score);
    return say('done');
  } catch (e) {
    say('failed', { why: e.message.split('\n')[0].slice(0, 300) });
    throw e;
  }
}

/** One round of the run's own orchestrator, with the idea as the thing it must do */
async function compose({ abcFilePath, about, idea }) {
  const { loadCompositionContext } = await import('../utils/orchestrator-context.js');
  const { orchestratePostProcessing } = await import('../agents/orchestrator/index.js');
  const context = await loadCompositionContext(about);
  const m = context.metadata;
  const result = await orchestratePostProcessing({ abcFilePath, musicalContext: context, genres: { classical: m.classicalGenre || '', modern: m.modernGenre || '', hybrid: m.genre || '' }, maxIterations: 1, userComplaint: idea });
  return result.enhancedAbc;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , provider, score, ...rest] = process.argv;
  const value = (flag) => { const i = rest.indexOf(flag); return i < 0 ? null : rest[i + 1]; };
  const { setClaudeCode, setAntigravity, setAbc2midiBinary } = await import('../utils/llm-client.js');
  if (provider === '--claude-code') setClaudeCode(); else if (provider === '--agy') setAntigravity(); else { console.error('ABORT: give --claude-code or --agy first'); process.exit(2); }   // never a paid API
  if (process.env.MEDIOCRE_ABC2MIDI) setAbc2midiBinary(process.env.MEDIOCRE_ABC2MIDI);
  const [from, idea, work] = ['--from', '--idea', '--work'].map(value);
  if (!score?.endsWith('.abc') || !from || !idea || !work) { console.error('ABORT: give a score, --from, --idea and --work'); process.exit(2); }
  try { console.log(`Fork: ${await writeFork({ score, from, idea, work, compose })}`); process.exit(0); } catch (e) { console.error(e); process.exit(1); }
}
