/**
 * Integration tests for ABC notation validation and MIDI conversion
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { jest } from '@jest/globals';
import { validateAbcNotation, cleanAbcNotation } from '../../src/utils/claude.js';
import { convertToMidi } from '../../src/commands/convert-midi.js';
import { parseMidiBuffer } from '../../src/utils/midi-verifier.js';

describe('ABC Notation Conversion Integration', () => {
  let tmpDir;

  const validAbcNotation = `X:1
T:Valid Test Piece
M:4/4
L:1/8
Q:1/4=120
K:C
[V:1 name="Lead" clef=treble]
%%MIDI program 0
C D E F G A B c | c B A G F E D C |
[V:2 name="Bass" clef=bass]
%%MIDI program 32
C,2 E,2 G,2 C2 | G,2 E,2 C,4 |
`;

  const fencedAbcNotation = `Sure, here is your piece:
\`\`\`abc
X:1
T:Fenced Test Piece
M:4/4
L:1/8
Q:1/4=120
K:C
[V:1] C2 D2 E2 F2 |

G2 A2 B2 c2 |
\`\`\`
`;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mediocre-conv-'));
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  test('validates and converts valid ABC notation into a playable MIDI file', async () => {
    const inputPath = path.join(tmpDir, 'valid.abc');
    await fs.promises.writeFile(inputPath, validAbcNotation);

    const validation = await validateAbcNotation(validAbcNotation);
    expect(validation.isValid).toBe(true);

    const midis = await convertToMidi({ input: inputPath, output: tmpDir });
    expect(midis.length).toBeGreaterThan(0);

    const midiBuf = await fs.promises.readFile(midis[0]);
    const parsed = parseMidiBuffer(midiBuf);
    expect(parsed.error).toBeUndefined();
    expect(parsed.noteCount).toBeGreaterThan(0);
    expect(parsed.trackAlignmentRatio).toBe(1);
  });

  test('cleans fenced/blank-line ABC and converts it cleanly to MIDI', async () => {
    const cleaned = cleanAbcNotation(fencedAbcNotation);
    const fixedPath = path.join(tmpDir, 'cleaned.abc');
    await fs.promises.writeFile(fixedPath, cleaned);

    const validation = await validateAbcNotation(cleaned);
    expect(validation.isValid).toBe(true);

    const midis = await convertToMidi({ input: fixedPath, output: tmpDir });
    expect(midis.length).toBeGreaterThan(0);

    const parsed = parseMidiBuffer(await fs.promises.readFile(midis[0]));
    expect(parsed.noteCount).toBe(8);
  });
});
