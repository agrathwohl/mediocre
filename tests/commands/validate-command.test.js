/**
 * Tests for the validate-abc command
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { jest } from '@jest/globals';
import { validateAbcCommand } from '../../src/commands/validate-abc.js';
import { validateAbcNotation, cleanAbcNotation } from '../../src/utils/claude.js';

describe('validate-abc Command', () => {
  let tmpDir;

  const validAbc = `X:1
T:Valid Command Test
M:4/4
L:1/8
Q:1/4=120
K:C
[V:1] C2 D2 E2 F2 | G2 A2 B2 c2 |
`;

  const fencedBrokenAbc = `Here is the score:
\`\`\`abc
X:1
T:Fenced Broken Test
M:4/4
L:1/8
Q:1/4=120
K:C
[V:1]
C2 D2 E2 F2 |

G2 A2 B2 c2 |
\`\`\`
`;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mediocre-validate-cmd-'));
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  test('passes a valid ABC file without modifying it', async () => {
    const inputPath = path.join(tmpDir, 'valid.abc');
    await fs.promises.writeFile(inputPath, validAbc);

    await validateAbcCommand({ input: inputPath });

    const after = await fs.promises.readFile(inputPath, 'utf8');
    expect(after).toBe(validAbc);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('validation passed'));
  });

  test('fixes markdown-fenced / blank-line ABC and writes verified output', async () => {
    const inputPath = path.join(tmpDir, 'broken.abc');
    const outputPath = path.join(tmpDir, 'fixed.abc');
    await fs.promises.writeFile(inputPath, fencedBrokenAbc);

    const beforeCheck = await validateAbcNotation(fencedBrokenAbc);
    expect(beforeCheck.isValid).toBe(false);

    await validateAbcCommand({ input: inputPath, output: outputPath });

    const fixed = await fs.promises.readFile(outputPath, 'utf8');
    expect(fixed).not.toContain('```');
    expect(fixed).not.toMatch(/\n\s*\n/);
    const afterCheck = await validateAbcNotation(fixed);
    expect(afterCheck.isValid).toBe(true);
  });

  test('cleanAbcNotation strips leading prose before X: header', () => {
    const cleaned = cleanAbcNotation(fencedBrokenAbc);
    expect(cleaned.startsWith('X:1')).toBe(true);
  });
});
