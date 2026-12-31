/**
 * MEDIOCRE Studio — Composition Divergence Tree (Max-2 Direct Forks + Synthesis-Destroy Rule)
 *
 * Persists a lightweight `<run>_tree.json` DAG alongside composition artifacts.
 *
 * STRICT INVARIANT (User Rule):
 *   - Any parent node may have AT MOST 2 active direct child forks (Branch A & Branch B).
 *   - Attempting to create a 3rd direct child fork from a parent with 2 children is REJECTED
 *     with `MAX_FORKS_REACHED` unless the user invokes `synthesizeAndReplaceForks()`, which
 *     EXPLICITLY destroys the prior two sibling forks while combining aspects of both into
 *     the new synthesized descendant.
 */

import fs from 'fs';
import path from 'path';
import { parseScoreModel } from './abc-service.js';
import { keepCopies } from './studio-files.js';

function treeFilePath(runDir, runStem) {
  return path.join(runDir, `${runStem}_tree.json`);
}

function toRel(rootDir, absPath) {
  return path.relative(rootDir, absPath).split(path.sep).join('/');
}

/**
 * Load or auto-hydrate `<run>_tree.json` from existing disk artifacts.
 */
export function loadOrHydrateTree(rootDir, runDir, runStem, runState = null) {
  const tPath = treeFilePath(runDir, runStem);
  let tree = null;
  if (fs.existsSync(tPath)) {
    try {
      tree = JSON.parse(fs.readFileSync(tPath, 'utf-8'));
    } catch {
      tree = null;
    }
  }

  if (!tree || !Array.isArray(tree.nodes)) {
    tree = {
      version: 1,
      runStem,
      updatedAt: new Date().toISOString(),
      nodes: [
        {
          id: 'root',
          parentId: null,
          stage: 'blueprint',
          label: runState?.run?.genre || runStem,
          createdAt: runState?.run?.startedAt || new Date().toISOString(),
          directive: runState?.run?.style || 'Initial composition seed',
          files: {},
          qaAvg: null,
          isFork: false,
          synthesizedFrom: null,
        },
      ],
    };
  }

  // Idempotently attach discovered disk artifacts (movements, iterations, branches, sc3, masters)
  const existingById = new Map(tree.nodes.map((n) => [n.id, n]));
  const existingByFile = new Set(
    tree.nodes.flatMap((n) => Object.values(n.files || {}).filter(Boolean))
  );

  if (fs.existsSync(runDir)) {
    const entries = fs.readdirSync(runDir).sort();
    const mvtBaseAbcs = entries.filter((f) => f.endsWith('.abc') && !/_iter\d+\.abc$/.test(f) && !/_branch-/.test(f) && !/_1\.abc$/.test(f) && !/_drums_rejected\.abc$/.test(f) && !/_partial\.abc$/.test(f) && !/_acrev\d+\.abc$/.test(f));

    for (const f of mvtBaseAbcs) {
      const mvtM = f.match(/_mvt(\d+)-/);
      const mNum = mvtM ? Number(mvtM[1]) : 1;
      const nodeId = `mvt${mNum}-foundation`;
      const rel = toRel(rootDir, path.join(runDir, f));
      if (!existingById.has(nodeId)) {
        const node = {
          id: nodeId,
          parentId: 'root',
          stage: 'foundation',
          movement: mNum,
          label: `Mvt ${mNum} · Foundation`,
          createdAt: new Date(fs.statSync(path.join(runDir, f)).mtimeMs).toISOString(),
          directive: 'Initial segmented composition',
          files: { abc: rel },
          qaAvg: null,
          isFork: false,
          synthesizedFrom: null,
        };
        tree.nodes.push(node);
        existingById.set(nodeId, node);
        existingByFile.add(rel);
      }

      // Attach sequential iterations _iter1..N as linear chain under foundation
      const baseNoExt = f.replace(/\.abc$/, '');
      const iters = entries
        .filter((e) => e.startsWith(`${baseNoExt}_iter`) && e.endsWith('.abc'))
        .map((e) => ({ file: e, num: Number(e.match(/_iter(\d+)\.abc$/)[1]) }))
        .sort((a, b) => a.num - b.num);

      let prevId = nodeId;
      for (const it of iters) {
        const itId = `mvt${mNum}-iter${it.num}`;
        const itRel = toRel(rootDir, path.join(runDir, it.file));
        if (!existingById.has(itId)) {
          const sess = runState?.sessions?.find((s) => s.movement === mNum);
          const logEntry = sess?.sessionLog?.find((x) => x.iteration === it.num);
          const node = {
            id: itId,
            parentId: prevId,
            stage: 'iteration',
            movement: mNum,
            iteration: it.num,
            label: `Mvt ${mNum} · Iter ${it.num}`,
            createdAt: new Date(fs.statSync(path.join(runDir, it.file)).mtimeMs).toISOString(),
            directive: logEntry?.orchestrator?.directive?.slice(0, 160) || `Orchestrator refinement #${it.num}`,
            files: { abc: itRel },
            qaAvg: logEntry?.qa?.avgScore ? Number(logEntry.qa.avgScore.toFixed(1)) : null,
            isFork: false,
            synthesizedFrom: null,
          };
          tree.nodes.push(node);
          existingById.set(itId, node);
          existingByFile.add(itRel);
        }
        prevId = itId;
      }

      // The finished score, so that a fork can start from it too
      const finalFile = `${baseNoExt}_1.abc`;
      if (entries.includes(finalFile)) {
        const finalId = `mvt${mNum}-final`;
        if (!existingById.has(finalId)) {
          const node = { id: finalId, parentId: prevId, stage: 'final', movement: mNum, label: `Mvt ${mNum} · Final`, createdAt: new Date(fs.statSync(path.join(runDir, finalFile)).mtimeMs).toISOString(), directive: 'The finished score', files: { abc: toRel(rootDir, path.join(runDir, finalFile)) }, qaAvg: null, isFork: false, synthesizedFrom: null };
          tree.nodes.push(node);
          existingById.set(finalId, node);
        }
        prevId = finalId;
      }

      // Attach SC3 patch + WAV if present for this movement
      const scdFile = entries.find((e) => e.startsWith(`${baseNoExt}_1.scd`) || e === `${baseNoExt}.scd`);
      if (scdFile) {
        const sc3Id = `mvt${mNum}-sc3`;
        const scdRel = toRel(rootDir, path.join(runDir, scdFile));
        const stem = scdFile.replace(/\.scd$/, '');
        const wavFile = entries.find((e) => e.startsWith(stem) && e.endsWith('.wav') && !e.includes('crestiable'));
        if (!existingById.has(sc3Id)) {
          const node = {
            id: sc3Id,
            parentId: prevId,
            stage: 'sc3_mix',
            movement: mNum,
            label: `Mvt ${mNum} · SC3 24-bit`,
            createdAt: new Date(fs.statSync(path.join(runDir, scdFile)).mtimeMs).toISOString(),
            directive: 'SuperCollider 24-bit/48kHz mix & Section 6 DSP',
            files: {
              abc: entries.includes(`${stem}.abc`) ? toRel(rootDir, path.join(runDir, `${stem}.abc`)) : undefined,
              scd: scdRel,
              wav: wavFile ? toRel(rootDir, path.join(runDir, wavFile)) : undefined,
            },
            qaAvg: null,
            isFork: false,
            synthesizedFrom: null,
          };
          tree.nodes.push(node);
          existingById.set(sc3Id, node);
        } else if (wavFile && !existingById.get(sc3Id).files.wav) {
          existingById.get(sc3Id).files.wav = toRel(rootDir, path.join(runDir, wavFile));
        }

        // Attach Crestiable mastered WAVs under SC3 node
        const masters = entries.filter((e) => e.startsWith(`${stem}-crestiable-`) && e.endsWith('.wav'));
        for (const mf of masters) {
          const mRel = toRel(rootDir, path.join(runDir, mf));
          if (!existingByFile.has(mRel)) {
            const mId = `master-${mf.replace(/[^a-zA-Z0-9]+/g, '-').slice(0, 32)}`;
            const node = {
              id: mId,
              parentId: sc3Id,
              stage: 'master',
              movement: mNum,
              label: `Master · ${mf.match(/crestiable-([^-]+)/)?.[1] || 'WAV'}`,
              createdAt: new Date(fs.statSync(path.join(runDir, mf)).mtimeMs).toISOString(),
              directive: 'Crestiable 4x brickwall + 32x true-peak delivery',
              files: { wav: mRel },
              qaAvg: null,
              isFork: false,
              synthesizedFrom: null,
            };
            tree.nodes.push(node);
            existingById.set(mId, node);
            existingByFile.add(mRel);
          }
        }
      }
    }
  }

  // How far the writing of a fork is. It stays in the fork's own folder, not in the tree file
  for (const n of tree.nodes) if (n.isFork) { try { n.work = JSON.parse(fs.readFileSync(path.join(forkFolder(runDir, n.id), 'fork.json'), 'utf-8')); } catch { delete n.work; } }

  return tree;
}

/** Where everything stays that was made while a fork was written */
export const forkFolder = (runDir, nodeId) => path.join(runDir, 'studio_forks', String(nodeId).replace(/[^\w-]+/g, '_'));

export function saveTree(runDir, runStem, tree) {
  tree.updatedAt = new Date().toISOString();
  fs.writeFileSync(treeFilePath(runDir, runStem), JSON.stringify(tree, (k, v) => (k === 'work' ? undefined : v), 2), 'utf-8');
  return tree;
}

/**
 * Count active direct fork children descending from `parentId`.
 */
export function getDirectForkChildren(tree, parentId) {
  return (tree.nodes || []).filter((n) => n.parentId === parentId && n.isFork);
}

/**
 * Create a new fork descending from `parentId`.
 * Enforces the MAX 2 DIRECT FORKS invariant — rejects a 3rd unless `synthesizeAndReplaceForks` is used!
 */
export function createForkNode(rootDir, runDir, runStem, { parentId, label, directive = '', stage = 'fork', sourceAbcRel = null, editedAbc = null, runState = null }) {
  const tree = loadOrHydrateTree(rootDir, runDir, runStem, runState);
  const parent = tree.nodes.find((n) => n.id === parentId);
  if (!parent) throw new Error(`Parent node "${parentId}" not found in divergence tree`);

  const existingForks = getDirectForkChildren(tree, parentId);
  if (existingForks.length >= 2) {
    const err = new Error(`Parent "${parent.label}" already has 2 active forks (${existingForks.map((f) => f.label).join(' & ')}). To create a 3rd descendant, use Synthesize & Replace to combine aspects of both and destroy the prior two.`);
    err.code = 'MAX_FORKS_REACHED';
    err.existingForks = existingForks;
    throw err;
  }

  const slot = existingForks.length === 0 ? 'A' : 'B';
  const slug = String(label || `fork-${slot}`).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 28) || `fork-${slot}`;
  const ts = Date.now();
  const nodeId = `fork-${slug}-${ts}`;

  const srcRel = sourceAbcRel || parent.files?.abc || null;
  let newAbcRel = null;
  if (editedAbc !== null || srcRel) {
    const baseContent = editedAbc !== null
      ? editedAbc
      : fs.readFileSync(path.resolve(rootDir, srcRel), 'utf-8');
    const baseName = srcRel
      ? path.basename(srcRel, '.abc').replace(/_branch-[^_]+$/, '')
      : runStem;
    const outFile = `${baseName}_branch-${slug}-${ts}.abc`;
    const outAbs = path.join(runDir, outFile);
    fs.writeFileSync(outAbs, baseContent, 'utf-8');
    newAbcRel = toRel(rootDir, outAbs);
  }

  const node = {
    id: nodeId,
    parentId,
    stage,
    movement: parent.movement || 1,
    forkSlot: slot,
    label: label || `Fork ${slot}`,
    createdAt: new Date().toISOString(),
    directive: directive || `Divergence ${slot} from ${parent.label}`,
    files: newAbcRel ? { abc: newAbcRel } : {},
    qaAvg: null,
    isFork: true,
    synthesizedFrom: null,
  };

  tree.nodes.push(node);
  saveTree(runDir, runStem, tree);
  return { node, tree };
}

// Cuts a score into the header and segment headings (no id) and one block per [V:id]. A block keeps every line it holds: notes, lyrics, comments, directives.
// A block is named by its segment, its voice and how many times that voice came up in that segment.
function cutByVoice(abcText) {
  const parts = [{ seg: 0, lines: [] }];
  const seen = new Map();
  let seg = 0;
  for (const line of String(abcText || '').replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n')) {
    const segment = /^\s*%\s*SEGMENT\s+(\d+)\s*:/i.exec(line);
    const voice = /^\s*\[?V:\s*([^\s\]]+)/.exec(line);
    if (!segment && !voice) {
      if (/^\s*K:/.test(line) && parts.every((p) => p.seg === 0)) parts.push({ seg: 0, lines: [line] });   // voices named above K: belong to the header
      else parts.at(-1).lines.push(line);
      continue;
    }
    // Comment lines right above a voice or a segment are about what follows
    const above = [];
    while (parts.at(-1).id && parts.at(-1).lines.length > 1 && /^\s*%(?!%)/.test(parts.at(-1).lines.at(-1))) above.unshift(parts.at(-1).lines.pop());
    if (segment) { seg = Number(segment[1]); parts.push({ seg, lines: [...above, line] }); continue; }
    const place = `${seg}:${voice[1]}`;
    const n = (seen.get(place) || 0) + 1;
    seen.set(place, n);
    parts.push({ seg, id: voice[1], key: `${place}:${n}`, lines: [...above, line] });
  }
  return parts;
}

/**
 * Deterministic voice-level cherry-pick merger between Fork A and Fork B ABC scores.
 * `voiceAssignments`: Record<voiceId, 'A' | 'B'> (defaults to 'A' for unspecified voices).
 * The header and the segment headings are A's. Every line of a chosen voice is taken as it is written, lyrics and comments too.
 */
export function synthesizeAbcFromTwoForks(abcA, abcB, voiceAssignments = {}) {
  const a = cutByVoice(abcA);
  const b = cutByVoice(abcB);
  const inA = new Set(a.map((p) => p.id));
  const inB = new Set(b.map((p) => p.id));
  const fromB = (id) => (voiceAssignments[id] === 'B' && inB.has(id)) || !inA.has(id);
  const left = new Map(b.filter((p) => p.id && fromB(p.id)).map((p) => [p.key, p]));

  const out = [];
  for (const part of a) {
    if (!part.id || !fromB(part.id)) { out.push(part); continue; }
    if (left.has(part.key)) { out.push(left.get(part.key)); left.delete(part.key); }
  }
  // What only B has goes to the end of its own segment
  for (const part of left.values()) {
    const at = out.findLastIndex((p) => p.seg === part.seg);
    out.splice(at < 0 ? out.length : at + 1, 0, part);
  }
  const joined = out.flatMap((p) => p.lines).join('\n') + '\n';

  const bars = (text) => new Map(parseScoreModel(text).voices.map((v) => [String(v.id), v.bars.map((x) => x.rawAbc).join('|')]));
  const [wasA, wasB, now] = [bars(abcA), bars(abcB), bars(joined)];
  for (const id of new Set([...wasA.keys(), ...wasB.keys()])) {
    if (now.get(id) !== (fromB(id) ? wasB : wasA).get(id)) throw new Error(`Voice "${id}" would not come out whole, so nothing was joined and both forks are kept`);
  }
  return joined;
}

/**
 * Recursively collect all descendant IDs of a set of root node IDs.
 */
function collectSubtreeIds(nodes, seedIds) {
  const doomed = new Set(seedIds);
  let grew = true;
  while (grew) {
    grew = false;
    for (const n of nodes) {
      if (n.parentId && doomed.has(n.parentId) && !doomed.has(n.id)) {
        doomed.add(n.id);
        grew = true;
      }
    }
  }
  return doomed;
}

// A deleted fork is out of the way, not lost: its score is copied to studio_history/ first
function keepForks(rootDir, nodes) {
  const files = nodes.filter((n) => n.isFork && n.files?.abc?.includes('_branch-')).map((n) => path.resolve(rootDir, n.files.abc)).filter((f) => fs.existsSync(f));
  return files.length ? keepCopies(...files) : [];
}

/** Lets one fork go, with every fork made from it */
export function dropFork(rootDir, runDir, runStem, { nodeId, runState = null }) {
  const tree = loadOrHydrateTree(rootDir, runDir, runStem, runState);
  const node = tree.nodes.find((n) => n.id === nodeId && n.isFork);
  if (!node) throw new Error('This fork is not there any more');
  const gone = collectSubtreeIds(tree.nodes, [nodeId]);
  const list = tree.nodes.filter((n) => gone.has(n.id));
  const copies = keepForks(rootDir, list);
  for (const n of list) if (n.isFork && n.files?.abc?.includes('_branch-')) fs.rmSync(path.resolve(rootDir, n.files.abc), { force: true });
  tree.nodes = tree.nodes.filter((n) => !gone.has(n.id));
  saveTree(runDir, runStem, tree);
  return { tree, copies: copies.map((f) => toRel(rootDir, f)) };
}

/**
 * EXPLICIT SYNTHESIS & DESTRUCTION OF PRIOR TWO FORKS:
 * Combines aspects of Fork A and Fork B descending from `parentId` into a new single
 * synthesized child node, and explicitly deletes the prior two sibling forks (and their
 * descendants + branch `.abc` files) so the parent never exceeds 2 active forks.
 */
export function synthesizeAndReplaceForks(rootDir, runDir, runStem, { parentId, label, directive = '', voiceAssignments = {}, customMergedAbc = null, runState = null }) {
  const tree = loadOrHydrateTree(rootDir, runDir, runStem, runState);
  const parent = tree.nodes.find((n) => n.id === parentId);
  if (!parent) throw new Error(`Parent node "${parentId}" not found`);

  const priorTwo = getDirectForkChildren(tree, parentId);
  if (priorTwo.length < 2) {
    throw new Error(`Synthesize & Replace requires 2 existing sibling forks under "${parent.label}" (found ${priorTwo.length}).`);
  }

  const [forkA, forkB] = priorTwo;
  let mergedAbc = customMergedAbc;
  if (!mergedAbc) {
    if (!forkA.files?.abc || !forkB.files?.abc) {
      throw new Error('Both Fork A and Fork B must have ABC files to synthesize automatically');
    }
    const abcA = fs.readFileSync(path.resolve(rootDir, forkA.files.abc), 'utf-8');
    const abcB = fs.readFileSync(path.resolve(rootDir, forkB.files.abc), 'utf-8');
    mergedAbc = synthesizeAbcFromTwoForks(abcA, abcB, voiceAssignments);
  }

  // Write synthesized ABC before destroying old branch files
  const ts = Date.now();
  const slug = String(label || 'synthesis').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 28) || 'synthesis';
  const baseName = (parent.files?.abc ? path.basename(parent.files.abc, '.abc') : runStem).replace(/_branch-[^_]+$/, '');
  const synthFile = `${baseName}_branch-synth-${slug}-${ts}.abc`;
  const synthAbs = path.join(runDir, synthFile);
  fs.writeFileSync(synthAbs, mergedAbc, 'utf-8');
  const synthRel = toRel(rootDir, synthAbs);

  // Explicitly destroy prior two forks (and any sub-descendants) + delete their branch ABCs
  const doomedIds = collectSubtreeIds(tree.nodes, [forkA.id, forkB.id]);
  const destroyedLabels = [];
  keepForks(rootDir, tree.nodes.filter((n) => doomedIds.has(n.id)));
  for (const n of tree.nodes) {
    if (!doomedIds.has(n.id)) continue;
    destroyedLabels.push(n.label);
    if (n.isFork && n.files?.abc && n.files.abc.includes('_branch-')) {
      try { fs.unlinkSync(path.resolve(rootDir, n.files.abc)); } catch { /* ignore */ }
    }
  }
  tree.nodes = tree.nodes.filter((n) => !doomedIds.has(n.id));

  const synthNode = {
    id: `synth-${slug}-${ts}`,
    parentId,
    stage: 'synthesis',
    movement: parent.movement || 1,
    forkSlot: 'S',
    label: label || `Synthesis (${forkA.label} + ${forkB.label})`,
    createdAt: new Date().toISOString(),
    directive: directive || `Synthesized from ${forkA.label} & ${forkB.label} (prior two destroyed)`,
    files: { abc: synthRel },
    qaAvg: null,
    isFork: true,
    synthesizedFrom: [
      { id: forkA.id, label: forkA.label, directive: forkA.directive },
      { id: forkB.id, label: forkB.label, directive: forkB.directive },
    ],
    voiceAssignments,
  };

  tree.nodes.push(synthNode);
  saveTree(runDir, runStem, tree);
  return { node: synthNode, destroyed: destroyedLabels, destroyedIds: [...doomedIds], tree };
}
