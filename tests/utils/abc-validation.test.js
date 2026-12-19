/**
 * Tests for ABC notation validation and cleaning functions in validation.js / claude.js
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  validateAbcNotation,
  cleanAbcNotation,
  validateWithAbc2Midi,
} from '../../src/utils/claude.js';

describe('ABC Notation Validation', () => {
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
C,2 E,2 G,2 C2 | G,2 E,2 C,4 |`;

  const blankLineAbcNotation = `X:1
T:Invalid Test Piece with Blank Lines
M:4/4
L:1/8
K:C
%%MIDI program 1 0

[V:1] CDEF GABc | cBAG FEDC |

[V:2] C,E,G,C EGce | eGEC G,E,C, |`;

  const indentedAbcNotation = `X:1
T:Indented Test Piece
M:4/4
L:1/8
K:C
%%MIDI program 1 0
  [V:1] CDEF GABc | cBAG FEDC |
  [V:2] C,E,G,C EGce | eGEC G,E,C, |`;

  const badOctaveAbcNotation = `X:1
T:Invalid Lowercase Comma
M:4/4
L:1/8
K:C
[V:1] g,2 a,2 b,2 c,2 |`;

  const lyricsAbcNotation = `X:1
T:Piece with Lyrics
M:4/4
L:1/8
K:C
[V:1] CDEF GABc | cBAG FEDC |
w: This is a test of ly-rics in the piece

[V:2] C,E,G,C EGce | eGEC G,E,C, |`;

  describe('validateAbcNotation', () => {
    test('should validate a correctly formatted ABC notation', async () => {
      const result = await validateAbcNotation(validAbcNotation);
      expect(result.isValid).toBe(true);
      expect(result.issues.length).toBe(0);
      expect(result.fixedNotation).toBeNull();
    });

    test('should detect hard abc2midi syntax errors such as lowercase-comma pitches', async () => {
      const result = await validateAbcNotation(badOctaveAbcNotation);
      expect(result.isValid).toBe(false);
      expect(result.issues.length).toBeGreaterThan(0);
      expect(result.fixedNotation).not.toBeNull();
    });

    test('should not false-positive on titles containing the word Error', async () => {
      const abcWithErrorTitle = validAbcNotation.replace('Valid Test Piece', 'Trial and Error Suite');
      const result = await validateAbcNotation(abcWithErrorTitle);
      expect(result.isValid).toBe(true);
      expect(result.issues).toHaveLength(0);
    });
  });

  describe('cleanAbcNotation', () => {
    test('should clean blank lines between voice sections', async () => {
      const cleaned = cleanAbcNotation(blankLineAbcNotation);
      expect(cleaned).not.toMatch(/\n\s*\n/);
      const validation = await validateAbcNotation(cleaned);
      expect(validation.isValid).toBe(true);
    });

    test('should fix indentation issues in voice sections', async () => {
      const cleaned = cleanAbcNotation(indentedAbcNotation);
      expect(cleaned).not.toContain('\n  [V:1]');
      expect(cleaned).not.toContain('\n  [V:2]');
      const validation = await validateAbcNotation(cleaned);
      expect(validation.isValid).toBe(true);
    });

    test('should fix spacing in lyrics lines', () => {
      const cleaned = cleanAbcNotation(lyricsAbcNotation);
      expect(cleaned).not.toContain('w: This is a test of ly-rics in the piece\n\n');
    });

    test('should maintain required headers', () => {
      const cleaned = cleanAbcNotation(validAbcNotation);
      expect(cleaned).toContain('X:1');
      expect(cleaned).toContain('T:Valid Test Piece');
      expect(cleaned).toContain('M:4/4');
      expect(cleaned).toContain('K:C');
    });

    test('should not inject blank lines after standalone [Q:...] lines', () => {
      const withInlineTempo = `X:1
T:Tempo Test
M:4/4
L:1/8
Q:1/4=120
K:C
[V:1]
C2 D2 E2 F2 |
[Q:1/4=140]
G2 A2 B2 c2 |`;
      const cleaned = cleanAbcNotation(withInlineTempo);
      expect(cleaned).not.toMatch(/\n[ \t]*\n/);
      expect(cleaned).toContain('Q:1/4=140\nG2 A2 B2 c2 |');
    });

    test('should preserve valid GM program 0 (Acoustic Grand Piano)', () => {
      const cleaned = cleanAbcNotation(`X:1\nT:Piano\nM:4/4\nL:1/8\nK:C\n%%MIDI program 1 0\nC8 |`);
      expect(cleaned).toContain('%%MIDI program 1 0');
    });

    test('should not collapse trailing barline + next-line repeat start across newlines', () => {
      const abc = `X:1\nT:Repeat\nM:4/4\nL:1/8\nK:C\n[V:1]\nC2 D2 E2 F2 |\n|: G2 A2 B2 c2 :|`;
      const cleaned = cleanAbcNotation(abc);
      expect(cleaned).toContain('C2 D2 E2 F2 |\n|: G2 A2 B2 c2 :|');
    });
  });

  describe('validateWithAbc2Midi', () => {
    test('should report valid for good ABC and invalid for hard abc2midi errors', async () => {
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mediocre-val-'));
      try {
        const goodPath = path.join(dir, 'good.abc');
        const badPath = path.join(dir, 'bad.abc');
        await fs.promises.writeFile(goodPath, validAbcNotation);
        await fs.promises.writeFile(badPath, badOctaveAbcNotation);

        const goodRes = await validateWithAbc2Midi(goodPath);
        expect(goodRes.valid).toBe(true);

        const badRes = await validateWithAbc2Midi(badPath);
        expect(badRes.valid).toBe(false);
        expect(badRes.error).toMatch(/abc2midi errors/i);
      } finally {
        await fs.promises.rm(dir, { recursive: true, force: true });
      }
    });
  });
});
