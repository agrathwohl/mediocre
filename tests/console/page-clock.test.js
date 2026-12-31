import { describe, test, expect } from '@jest/globals';
import { scsynth } from '../../studio-ui/src/lib/scsynth.js';

// The page's clock for the music. All numbers are invented: the true difference of the clocks is 5 s
const hear = (...late) => { for (const d of late) scsynth.tick(5 + d); return scsynth.off; };

describe('the clock of the sound in the page', () => {
  test('messages that came late while the page started do not count', () => {
    scsynth.off = null;
    expect(hear(0.18, 0.16, 0.002)).toBeCloseTo(5.002, 4);
  });

  test('a late message in the middle of the music moves nothing', () => {
    scsynth.off = null; hear(0.001);
    expect(hear(0.09, 0.05, 0.2, 0.001)).toBeCloseTo(5.001, 4);
  });

  test('small steps only, so the music does not bend', () => {
    scsynth.off = null; hear(0.012);
    expect(hear(0)).toBeCloseTo(5.0115, 4);
  });

  test('after the computer slept, the new difference is taken', () => {
    scsynth.off = null; hear(0, 0, 0);
    expect(hear(3, 3.01, 3.002)).toBeCloseTo(8, 2);
  });
});
