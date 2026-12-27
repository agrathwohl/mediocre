import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import {
  loadOrHydrateTree,
  createForkNode,
  getDirectForkChildren,
  synthesizeAndReplaceForks,
  synthesizeAbcFromTwoForks,
} from '../../src/console/branch-store.js';
import { parseScoreModel } from '../../src/console/abc-service.js';

const BASE_ABC = `X:1
T:Parent Draft
M:4/4
L:1/16
Q:1/4=120
K:C
% SEGMENT 1: Theme
[V:1 name="Flute" clef=treble]
C4 D4 E4 F4 | G16 |
[V:2 name="Bass" clef=bass]
C,8 G,8 | C,16 |
`;

const FORK_A_ABC = `X:1
T:Parent Draft
M:4/4
L:1/16
Q:1/4=120
K:C
% SEGMENT 1: Theme
[V:1 name="Flute" clef=treble]
c4 d4 e4 f4 | g16 |
[V:2 name="Bass" clef=bass]
C,8 G,8 | C,16 |
`;

const FORK_B_ABC = `X:1
T:Parent Draft
M:4/4
L:1/16
Q:1/4=120
K:C
% SEGMENT 1: Theme
[V:1 name="Flute" clef=treble]
C4 D4 E4 F4 | G16 |
[V:2 name="Bass" clef=bass]
F,8 G,8 | A,16 |
`;

describe('branch-store Max-2 Direct Fork & Synthesize-Destroy Invariant', () => {
  let tmpDir;
  let runDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediocre-tree-'));
    runDir = path.join(tmpDir, 'run1');
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, 'piece_mvt1-opening.abc'), BASE_ABC, 'utf-8');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('enforces strict max 2 direct forks per parent and rejects a 3rd', () => {
    const tree = loadOrHydrateTree(tmpDir, runDir, 'piece');
    expect(tree.nodes.some((n) => n.id === 'mvt1-foundation')).toBe(true);

    const fA = createForkNode(tmpDir, runDir, 'piece', {
      parentId: 'mvt1-foundation',
      label: 'Fork A High Flute',
      editedAbc: FORK_A_ABC,
    });
    expect(fA.node.forkSlot).toBe('A');

    const fB = createForkNode(tmpDir, runDir, 'piece', {
      parentId: 'mvt1-foundation',
      label: 'Fork B Walking Bass',
      editedAbc: FORK_B_ABC,
    });
    expect(fB.node.forkSlot).toBe('B');
    expect(getDirectForkChildren(fB.tree, 'mvt1-foundation')).toHaveLength(2);

    // 3rd fork MUST be rejected with MAX_FORKS_REACHED
    let caught = null;
    try {
      createForkNode(tmpDir, runDir, 'piece', {
        parentId: 'mvt1-foundation',
        label: 'Illegal 3rd Fork',
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).not.toBeNull();
    expect(caught.code).toBe('MAX_FORKS_REACHED');
    expect(caught.existingForks).toHaveLength(2);
  });

  test('synthesizeAndReplaceForks combines both forks AND permanently destroys prior two forks + files', () => {
    const fA = createForkNode(tmpDir, runDir, 'piece', {
      parentId: 'mvt1-foundation',
      label: 'Fork A',
      editedAbc: FORK_A_ABC,
    });
    const fB = createForkNode(tmpDir, runDir, 'piece', {
      parentId: 'mvt1-foundation',
      label: 'Fork B',
      editedAbc: FORK_B_ABC,
    });

    const absA = path.resolve(tmpDir, fA.node.files.abc);
    const absB = path.resolve(tmpDir, fB.node.files.abc);
    expect(fs.existsSync(absA)).toBe(true);
    expect(fs.existsSync(absB)).toBe(true);

    const syn = synthesizeAndReplaceForks(tmpDir, runDir, 'piece', {
      parentId: 'mvt1-foundation',
      label: 'Best of A + B',
      voiceAssignments: { '1': 'A', '2': 'B' },
    });

    // Prior two forks are destroyed in tree and on disk
    expect(syn.destroyedIds).toEqual(expect.arrayContaining([fA.node.id, fB.node.id]));
    expect(syn.destroyed).toEqual(expect.arrayContaining(['Fork A', 'Fork B']));
    expect(syn.tree.nodes.some((n) => n.id === fA.node.id)).toBe(false);
    expect(syn.tree.nodes.some((n) => n.id === fB.node.id)).toBe(false);
    expect(fs.existsSync(absA)).toBe(false);
    expect(fs.existsSync(absB)).toBe(false);

    // Synthesized node exists and merged V:1 from A + V:2 from B
    expect(syn.node.synthesizedFrom).toHaveLength(2);
    const mergedAbs = path.resolve(tmpDir, syn.node.files.abc);
    expect(fs.existsSync(mergedAbs)).toBe(true);
    const mergedModel = parseScoreModel(fs.readFileSync(mergedAbs, 'utf-8'));
    expect(mergedModel.voices[0].bars[0].rawAbc).toBe('c4 d4 e4 f4');
    expect(mergedModel.voices[1].bars[0].rawAbc).toBe('F,8 G,8');
  });

  test('synthesizeAbcFromTwoForks deterministically merges voices', () => {
    const merged = synthesizeAbcFromTwoForks(FORK_A_ABC, FORK_B_ABC, { '1': 'A', '2': 'B' });
    const m = parseScoreModel(merged);
    expect(m.voices[0].bars[1].rawAbc).toBe('g16');
    expect(m.voices[1].bars[1].rawAbc).toBe('A,16');
  });
});
