import fs from 'fs';
import { ChoreographyManager } from '../../src/playback/choreography/choreography-manager.js';
import { TimelineProcessor } from '../../src/playback/choreography/timeline-processor.js';
import { TriggerEvaluator } from '../../src/playback/choreography/trigger-evaluator.js';
import { ObjectRenderer } from '../../src/playback/rendering/object-renderer.js';
import { RenderManager, ANSI_CODES } from '../../src/playback/rendering/render-manager.js';
import { ColorSystem } from '../../src/playback/core/color-system.js';
import {
  buildLifecycleEventSchema,
  buildOperationsEventSchema,
} from '../../src/commands/generate-choreography-multi-agent.js';
import {
  ASCII_TRANSFORM_EFFECTS,
  buildChoreographySchemaV1_1,
} from '../../src/utils/choreography-schema.js';

describe('Choreography playback & multi-agent generator regression fixes', () => {
  const sampleArt = [
    '  ▲  ',
    ' ╱█╲ ',
    '──★──',
    ' ╲█╱ ',
    '  ▼  ',
  ].join('\n');

  test('TimelineProcessor honors action.delay so pulse/return pairs do not cancel in same tick', () => {
    const timeline = [
      {
        label: 'spawn',
        trigger: { type: 'time', at: 0 },
        actions: [{ type: 'spawn', objectId: 'clap', template: 't1', position: { x: 640, y: 360 } }],
      },
      {
        label: 'strike and decay',
        trigger: { type: 'onset', at: 1.0 },
        actions: [
          { type: 'transform', objectId: 'clap', scale: 1.5, alpha: 1.0, duration: 0.05 },
          { type: 'transform', objectId: 'clap', scale: 1.0, alpha: 0.4, duration: 0.2, delay: 0.1 },
        ],
      },
    ];

    const mgr = new ChoreographyManager({
      metadata: { duration: 10, bpm: 120 },
      templates: { objects: { t1: { shape: sampleArt } } },
      timeline,
    });
    mgr.start();

    // At t = 1.05s: first transform completed, delayed return has NOT fired yet
    mgr.startTime = Date.now() - 1000;
    mgr.update(0.05, { amplitude: 0.5, velocity: 0 });
    mgr.startTime = Date.now() - 1050;
    mgr.update(0.05, { amplitude: 0.5, velocity: 0 });
    const objAtPeak = mgr.getObjects()[0];
    expect(objAtPeak.scale).toBeCloseTo(1.5, 2);
    expect(objAtPeak.alpha).toBeCloseTo(1.0, 2);

    // At t = 1.15s: delayed action fired at 1.10s and is mid-tween back toward scale 1.0 / alpha 0.4
    mgr.startTime = Date.now() - 1100;
    mgr.update(0.05, { amplitude: 0.5, velocity: 0 });
    mgr.startTime = Date.now() - 1200;
    mgr.update(0.1, { amplitude: 0.5, velocity: 0 });
    const objMidDecay = mgr.getObjects()[0];
    expect(objMidDecay.scale).toBeLessThan(1.45);
    expect(objMidDecay.scale).toBeGreaterThan(1.05);

    // At t = 1.35s: decay completed
    mgr.startTime = Date.now() - 1350;
    mgr.update(0.15, { amplitude: 0.5, velocity: 0 });
    const objRest = mgr.getObjects()[0];
    expect(objRest.scale).toBeCloseTo(1.0, 2);
    expect(objRest.alpha).toBeCloseTo(0.4, 2);
  });

  test('ChoreographyManager smoothly tweens rotation (360° over 10s) and hex color over duration', () => {
    const timeline = [
      {
        label: 'spawn',
        trigger: { type: 'time', at: 0 },
        actions: [
          { type: 'spawn', objectId: 'gear', template: 't1', position: { x: 640, y: 360 } },
          { type: 'visual', objectId: 'gear', color: '#000000', duration: 0 },
        ],
      },
      {
        label: 'spin and fade color',
        trigger: { type: 'time', at: 1 },
        actions: [
          { type: 'transform', objectId: 'gear', rotation: 360, duration: 10 },
          { type: 'visual', objectId: 'gear', color: '#ffffff', duration: 10 },
        ],
      },
    ];

    const mgr = new ChoreographyManager({
      metadata: { duration: 20, bpm: 120 },
      templates: { objects: { t1: { shape: sampleArt } } },
      timeline,
    });
    mgr.start();

    mgr.startTime = Date.now();
    mgr.update(0.01, {});

    // Trigger at t = 1s
    mgr.startTime = Date.now() - 1000;
    mgr.update(0.01, {});

    // Halfway through 10s tween (t = 6s, elapsed = 5s -> eased 0.5)
    mgr.startTime = Date.now() - 6000;
    mgr.update(5.0, {});
    const midObj = mgr.getObjects()[0];
    expect(midObj.rotation).toBeGreaterThan(Math.PI * 0.8);
    expect(midObj.rotation).toBeLessThan(Math.PI * 1.2);
    expect(midObj.color).not.toBe('#000000');
    expect(midObj.color).not.toBe('#ffffff');

    // End of tween (t = 11.5s)
    mgr.startTime = Date.now() - 11500;
    mgr.update(5.5, {});
    const endObj = mgr.getObjects()[0];
    expect(endObj.rotation).toBeCloseTo(Math.PI * 2, 2);
    expect(endObj.color).toBe('#ffffff');
  });

  test('spawn and move use identical unified 1280x720 coordinate space (zero phantom jump)', () => {
    const prevCols = process.stdout.columns;
    const prevRows = process.stdout.rows;
    process.stdout.columns = 160;
    process.stdout.rows = 48;

    try {
      const timeline = [
        {
          label: 'spawn center',
          trigger: { type: 'time', at: 0 },
          actions: [
            { type: 'spawn', objectId: 'a', template: 't1', position: { x: 640, y: 360 } },
            { type: 'spawn', objectId: 'b', template: 't1', position: { x: 1280, y: 720 } },
          ],
        },
        {
          label: 'move a to its own coords',
          trigger: { type: 'time', at: 1 },
          actions: [
            { type: 'move', objectId: 'a', to: { x: 640, y: 360 }, duration: 1 },
          ],
        },
      ];

      const mgr = new ChoreographyManager({
        metadata: { duration: 10, bpm: 120 },
        templates: { objects: { t1: { shape: sampleArt } } },
        timeline,
      });
      expect(mgr.templateResolver.referenceResolution).toEqual({ width: 1280, height: 720 });
      mgr.start();
      mgr.startTime = Date.now();
      mgr.update(0.01, {});

      const [objA, objB] = mgr.getObjects();
      expect(objA.x).toBeCloseTo(80, 1); // exact terminal center
      expect(objA.y).toBeCloseTo(24, 1);
      expect(objB.x).toBeCloseTo(160, 1); // full right edge, not squished to 2/3
      expect(objB.y).toBeCloseTo(48, 1);

      mgr.startTime = Date.now() - 1000;
      mgr.update(0.01, {});
      expect(objA.moveAnimation.targetX).toBeCloseTo(objA.x, 2);
      expect(objA.moveAnimation.targetY).toBeCloseTo(objA.y, 2);
    } finally {
      process.stdout.columns = prevCols;
      process.stdout.rows = prevRows;
    }
  });

  test('ObjectRenderer supports fractional scales, negative/non-90 rotations, and alpha hiding', () => {
    const renderer = new ObjectRenderer(new ColorSystem());

    const base = renderer.transformArt(sampleArt, 1.0, 0);
    const scaled125 = renderer.transformArt(sampleArt, 1.25, 0);
    const scaled08 = renderer.transformArt(sampleArt, 0.8, 0);
    const scaled08Repeat = renderer.transformArt(sampleArt, 0.8, 0);

    // 1.25x actually grows instead of flooring to 1x
    expect(scaled125.length).toBeGreaterThan(base.length);
    // 0.8x is deterministic (no Math.random flicker!)
    expect(scaled08).toEqual(scaled08Repeat);

    // Arbitrary & negative angles actually rotate instead of returning identity
    const rotPos45 = renderer.transformArt(sampleArt, 1.0, (45 * Math.PI) / 180);
    const rotNeg28 = renderer.transformArt(sampleArt, 1.0, (-28 * Math.PI) / 180);
    const rotNeg90 = renderer.transformArt(sampleArt, 1.0, (-90 * Math.PI) / 180);
    expect(rotPos45.join('\n')).not.toBe(base.join('\n'));
    expect(rotNeg28.join('\n')).not.toBe(base.join('\n'));
    expect(rotNeg90.join('\n')).not.toBe(base.join('\n'));

    // Alpha <= 0.02 renders 0 characters (truly hidden)
    const buf = Array.from({ length: 20 }, () => Array(40).fill(' '));
    const cbuf = Array.from({ length: 20 }, () => Array(40).fill(''));
    const hiddenStats = renderer.renderObject(
      { art: sampleArt, x: 20, y: 10, scale: 1, rotation: 0, alpha: 0, color: '#ffffff' },
      buf, cbuf, 0.5, 1, 0, 40, 20
    );
    expect(hiddenStats.charsRendered).toBe(0);

    // Uncolored ColorSystem object respects alpha dimming
    const fullColors = renderer.determineColors({ color: null, alpha: 1.0 }, 0.5, 2.0, 0);
    const dimColors = renderer.determineColors({ color: null, alpha: 0.25 }, 0.5, 2.0, 0);
    expect(dimColors.borderColor).not.toBe(fullColors.borderColor);
  });

  test('RenderManager prefixes home cursor and synchronized update framing', () => {
    const rm = new RenderManager();
    let written = '';
    const origWrite = process.stdout.write;
    process.stdout.write = (chunk) => { written += String(chunk); return true; };
    try {
      rm.render([], 0.2, 1.0, false);
    } finally {
      process.stdout.write = origWrite;
    }
    expect(written.startsWith(ANSI_CODES.syncStart + ANSI_CODES.home)).toBe(true);
    expect(written.endsWith(ANSI_CODES.syncEnd)).toBe(true);
  });

  test('OSD renders as a single zero-wrap bottom-anchored row at every terminal width', () => {
    const prevCols = process.stdout.columns;
    const prevRows = process.stdout.rows;
    const origWrite = process.stdout.write;
    try {
      for (const cols of [32, 48, 80, 112, 140, 180]) {
        process.stdout.columns = cols;
        process.stdout.rows = 40;
        const rm = new RenderManager();
        let written = '';
        process.stdout.write = (chunk) => { written += String(chunk); return true; };
        rm.render([], 0.65, 74.2, true, null, {
          title: 'La Follia del Robot (Concerto Discotronico)',
          duration: 137.14,
          cueLabel: 'Bar 41 Blackout',
        });
        const bar = rm.statusRenderer.renderStatusBar(0.65, 74.2, {
          width: cols,
          title: 'La Follia del Robot (Concerto Discotronico)',
          duration: 137.14,
          cueLabel: 'Bar 41 Blackout',
        });
        const plain = bar.replace(/\x1B\[[0-9;?]*[A-Za-z]/g, '');
        expect(bar).not.toContain('\n');
        expect(plain).not.toContain('ENHANCED AUDIO VISUALIZATION');
        expect(plain.length).toBe(cols);
        expect(written).toContain('\x1B[40;1H');
        expect(written.endsWith(ANSI_CODES.syncEnd)).toBe(true);
      }
    } finally {
      process.stdout.write = origWrite;
      process.stdout.columns = prevCols;
      process.stdout.rows = prevRows;
    }
  });

  test('multi-agent generator removes prescriptive KEEP EVERY OBJECT MOVING rule and passes active windows to Agent 4b', () => {
    const src = fs.readFileSync('src/commands/generate-choreography-multi-agent.js', 'utf8');
    expect(src).not.toContain('KEEP EVERY OBJECT MOVING');
    expect(src).toContain('SPAWNED OBJECTS AND THEIR EXACT ACTIVE WINDOWS');
    expect(src).not.toContain('Return 15-40 operation events.');
  });

  test('legacy v1.1 objects without explicit despawn expire cleanly, while explicitly despawned objects survive until despawn', () => {
    const timeline = [
      {
        label: 'spawns',
        trigger: { type: 'time', at: 0 },
        actions: [
          { type: 'spawn', objectId: 'legacy_unmanaged', template: 't1', position: { x: 200, y: 200 } },
          { type: 'spawn', objectId: 'managed_long', template: 't1', position: { x: 640, y: 360 } },
          { type: 'spawn', template: 't1', position: { x: 900, y: 400 } }, // anonymous spawn (no objectId)
        ],
      },
      {
        label: 'explicit late despawn',
        trigger: { type: 'time', at: 30 },
        actions: [
          { type: 'despawn', objectId: 'managed_long' },
        ],
      },
    ];

    const mgr = new ChoreographyManager({
      metadata: { duration: 40, bpm: 120 },
      templates: { objects: { t1: { shape: sampleArt } } },
      timeline,
    });
    mgr.start();

    // At t = 0: all 3 spawned
    mgr.startTime = Date.now();
    mgr.update(0.01, { amplitude: 0, velocity: 0 });
    expect(mgr.getObjectCount()).toBe(3);

    // At t = 5s: both unmanaged/anonymous objects have expired (default 3s lifetime),
    // while managed_long survives because it has a scheduled despawn at t = 30s
    mgr.startTime = Date.now() - 5000;
    mgr.update(5.0, { amplitude: 0, velocity: 0 });
    expect(mgr.getObjectCount()).toBe(1);
    expect(mgr.getObjects()[0].choreographyId).toBe('managed_long');

    // At t = 30.1s: managed_long is despawned -> 0 objects remain
    mgr.startTime = Date.now() - 30100;
    mgr.update(25.1, { amplitude: 0, velocity: 0 });
    expect(mgr.getObjectCount()).toBe(0);
  });

  test('executeDestroy supports objectIds arrays with dissolve duration and duplicate spawn replaces prior instance', () => {
    const timeline = [
      {
        label: 'initial spawn',
        trigger: { type: 'time', at: 0 },
        actions: [
          { type: 'spawn', objectId: 'f1', template: 't1', position: { x: 300, y: 300 } },
          { type: 'spawn', objectId: 'f2', template: 't1', position: { x: 600, y: 300 } },
        ],
      },
      {
        label: 'duplicate spawn of f1 replaces without orphaning',
        trigger: { type: 'time', at: 1 },
        actions: [
          { type: 'spawn', objectId: 'f1', template: 't1', position: { x: 400, y: 400 } },
        ],
      },
      {
        label: 'batch destroy with dissolve duration',
        trigger: { type: 'time', at: 2 },
        actions: [
          { type: 'destroy', objectIds: ['f1', 'f2'], effect: 'DISSOLVE', duration: 2.0 },
        ],
      },
    ];

    const mgr = new ChoreographyManager({
      metadata: { duration: 10, bpm: 120 },
      templates: { objects: { t1: { shape: sampleArt } } },
      timeline,
    });
    mgr.start();

    mgr.startTime = Date.now();
    mgr.update(0.01, {});
    expect(mgr.getObjectCount()).toBe(2);

    // Duplicate f1 replaces old f1 instead of leaving 3 objects
    mgr.startTime = Date.now() - 1000;
    mgr.update(1.0, {});
    expect(mgr.getObjectCount()).toBe(2);

    // At t = 2s, dissolve starts on a normal frame; halfway at t = 3s alpha is ~0.5
    mgr.startTime = Date.now() - 2000;
    mgr.update(0.01, {});
    mgr.startTime = Date.now() - 3000;
    mgr.update(1.0, {});
    expect(mgr.getObjectCount()).toBe(2);
    expect(mgr.getObjects()[0].alpha).toBeLessThan(0.75);
    expect(mgr.getObjects()[0].alpha).toBeGreaterThan(0.25);

    // After duration completes (t = 4.5s), both objects are fully removed
    mgr.startTime = Date.now() - 4500;
    mgr.update(1.5, {});
    expect(mgr.getObjectCount()).toBe(0);
  });
});

describe('Choreography v1.1 rich ASCII effects, morphing, motion modes, formations, audio-map, and schemas', () => {
  const artA = [
    '┌─────────┐',
    '│  ▲▲▲▲▲  │',
    '│ ◀█████▶ │',
    '│  ▼▼▼▼▼  │',
    '└─────────┘',
  ].join('\n');

  const artB = [
    '   ◆◆◆   ',
    ' ◆◇◈◈◈◇◆ ',
    '◆◆◈◉◉◉◈◆◆',
    ' ◆◇◈◈◈◇◆ ',
    '   ◆◆◆   ',
  ].join('\n');

  function countOptionalZodParams(schema) {
    if (!schema || !schema._def) return 0;
    const def = schema._def;
    const typeName = def.typeName;
    if (typeName === 'ZodOptional') {
      return 1 + countOptionalZodParams(def.innerType);
    }
    if (typeName === 'ZodDefault' || typeName === 'ZodNullable') {
      return countOptionalZodParams(def.innerType);
    }
    if (typeName === 'ZodObject') {
      const shape = typeof def.shape === 'function' ? def.shape() : def.shape;
      return Object.values(shape || {}).reduce((s, v) => s + countOptionalZodParams(v), 0);
    }
    if (typeName === 'ZodArray') {
      return countOptionalZodParams(def.type);
    }
    if (typeName === 'ZodUnion') {
      return (def.options || []).reduce((s, opt) => s + countOptionalZodParams(opt), 0);
    }
    return 0;
  }

  test('Agent 4a & 4b Zod schemas stay strictly under Anthropic 24 optional-parameter limit', () => {
    const lcOpts = countOptionalZodParams(buildLifecycleEventSchema());
    const opOpts = countOptionalZodParams(buildOperationsEventSchema());
    expect(lcOpts).toBeLessThan(24);
    expect(opOpts).toBeLessThan(24);

    // Master v1.1 schema accepts rich flat actions cleanly
    const master = buildChoreographySchemaV1_1();
    const res = master.safeParse({
      metadata: { name: 'Test', duration: 30, bpm: 160 },
      templates: JSON.stringify({ objects: { a: { shape: artA.split('\n') } } }),
      timeline: [
        {
          label: 'rich ops',
          trigger: { type: 'time', at: 1 },
          actions: [
            { type: 'spawn', objectId: 'o1', template: 'a', position: { x: 640, y: 360 }, effect: 'dissolve', duration: 1 },
            { type: 'move', objectId: 'o1', to: { x: 800, y: 300 }, mode: 'arc', radius: 150, duration: 2 },
            { type: 'transform', objectId: 'o1', effect: 'plasma', intensity: 1.2, morphTo: 'a', duration: 3 },
            { type: 'visual', objectId: 'o1', color: '#00f5d4', borderColor: '#ffd166', duration: 1 },
            { type: 'formation', objectIds: ['o1'], pattern: 'circle', center: { x: 640, y: 360 }, radius: 200, duration: 2 },
            { type: 'audio-map', objectId: 'o1', property: 'jitter', intensity: 0.9 },
            { type: 'despawn', objectId: 'o1', effect: 'explode', duration: 1.2 },
          ],
        },
      ],
    });
    expect(res.success).toBe(true);
  });

  test('all ASCII art distortion effects mutate rendered art and timed effects revert cleanly', () => {
    const renderer = new ObjectRenderer(new ColorSystem());
    const artMutatingEffects = [
      'glitch', 'shatter', 'explode', 'melt', 'liquify', 'dissolve',
      'pixelate', 'corrupt', 'vortex', 'wormhole', 'singularity',
      'plasma', 'quantum', 'electric', 'crystallize', 'fractal',
      'inversion', 'mirror', 'flip', 'invert', 'noise',
    ];

    for (const effect of artMutatingEffects) {
      const mgr = new ChoreographyManager({
        metadata: { duration: 10, bpm: 120 },
        templates: { objects: { t1: { shape: artA, defaultColor: '#00f5d4' } } },
        timeline: [
          {
            label: 'spawn',
            trigger: { type: 'time', at: 0 },
            actions: [{ type: 'spawn', objectId: 'x', template: 't1', position: { x: 640, y: 360 } }],
          },
          {
            label: `effect ${effect}`,
            trigger: { type: 'time', at: 0.5 },
            actions: [{ type: 'transform', objectId: 'x', effect, intensity: 1.2, duration: 2.0 }],
          },
          {
            label: 'despawn',
            trigger: { type: 'time', at: 9 },
            actions: [{ type: 'despawn', objectId: 'x' }],
          },
        ],
      });
      mgr.start();
      mgr.startTime = Date.now();
      mgr.update(0.01, { amplitude: 0.6, velocity: 0.3 });
      mgr.startTime = Date.now() - 500;
      mgr.update(0.01, { amplitude: 0.6, velocity: 0.3 });
      // Advance to midpoint of 2s effect (t = 1.5s)
      mgr.startTime = Date.now() - 1500;
      mgr.update(1.0, { amplitude: 0.6, velocity: 0.3 });
      const obj = mgr.getObjects()[0];

      // Check across several ticks for stochastic effects like noise/electric
      let changed = false;
      for (let step = 0; step < 6; step++) {
        const out = renderer.applyArtEffects(obj, 1.5 + step * 0.1, 0.7);
        if (out !== artA) {
          changed = true;
          break;
        }
      }
      expect(changed).toBe(true);

      // After timed effect ends (t = 3.0s), non-toggle effects revert cleanly
      if (effect !== 'mirror' && effect !== 'flip') {
        mgr.startTime = Date.now() - 3000;
        mgr.update(1.5, { amplitude: 0.5, velocity: 0 });
        expect(obj.activeEffect).toBeUndefined();
        expect(renderer.applyArtEffects(obj, 3.0, 0.5)).toBe(artA);
      }
    }
  });

  test('transform morphTo blends Template A into Template B and commits B on completion', () => {
    const renderer = new ObjectRenderer(new ColorSystem());
    const mgr = new ChoreographyManager({
      metadata: { duration: 10, bpm: 120 },
      templates: {
        objects: {
          shapeA: { shape: artA },
          shapeB: { shape: artB },
        },
      },
      timeline: [
        {
          label: 'spawn A',
          trigger: { type: 'time', at: 0 },
          actions: [{ type: 'spawn', objectId: 'm', template: 'shapeA', position: { x: 640, y: 360 } }],
        },
        {
          label: 'morph A -> B',
          trigger: { type: 'time', at: 1 },
          actions: [{ type: 'transform', objectId: 'm', morphTo: 'shapeB', duration: 2.0 }],
        },
        {
          label: 'despawn',
          trigger: { type: 'time', at: 9 },
          actions: [{ type: 'despawn', objectId: 'm' }],
        },
      ],
    });
    mgr.start();
    mgr.startTime = Date.now();
    mgr.update(0.01, {});
    mgr.startTime = Date.now() - 1000;
    mgr.update(0.01, {});

    // Halfway through morph (t = 2.0s): neither pure A nor pure B
    mgr.startTime = Date.now() - 2000;
    mgr.update(1.0, {});
    const obj = mgr.getObjects()[0];
    const midArt = renderer.applyArtEffects(obj, 2.0, 0.5);
    expect(midArt).not.toBe(artA);
    expect(midArt).not.toBe(artB);

    // Completed (t = 3.5s): permanently equals artB
    mgr.startTime = Date.now() - 3500;
    mgr.update(1.5, {});
    expect(obj.morphState).toBeUndefined();
    expect(obj.art).toBe(artB);
  });

  test('transform effect multiply spawns decaying echo copies and pulse punches scale and returns', () => {
    const mgr = new ChoreographyManager({
      metadata: { duration: 10, bpm: 120 },
      templates: { objects: { t1: { shape: artA } } },
      timeline: [
        {
          label: 'spawn',
          trigger: { type: 'time', at: 0 },
          actions: [{ type: 'spawn', objectId: 'hero', template: 't1', position: { x: 640, y: 360 } }],
        },
        {
          label: 'multiply + pulse',
          trigger: { type: 'time', at: 1 },
          actions: [
            { type: 'transform', objectId: 'hero', effect: 'multiply', intensity: 1, duration: 1.5 },
            { type: 'transform', objectId: 'hero', effect: 'pulse', intensity: 1, duration: 1.0 },
          ],
        },
        {
          label: 'despawn',
          trigger: { type: 'time', at: 9 },
          actions: [{ type: 'despawn', objectId: 'hero' }],
        },
      ],
    });
    mgr.start();
    mgr.startTime = Date.now();
    mgr.update(0.01, {});
    expect(mgr.getObjectCount()).toBe(1);

    mgr.startTime = Date.now() - 1000;
    mgr.update(0.01, {});
    expect(mgr.getObjectCount()).toBeGreaterThan(1);

    // Peak of pulse at +0.4s
    mgr.startTime = Date.now() - 1400;
    mgr.update(0.4, {});
    const hero = mgr.getObjects().find((o) => o.choreographyId === 'hero');
    expect(hero.scale).toBeGreaterThan(1.2);

    // After 2.5s total: pulse returned to 1.0 and echo copies expired
    mgr.startTime = Date.now() - 3000;
    mgr.update(1.6, {});
    expect(hero.scale).toBeCloseTo(1.0, 2);
    expect(mgr.getObjectCount()).toBe(1);
  });

  test('move modes (arc, orbit, wave, shake, teleport) and formations arrange objects cleanly', () => {
    const prevCols = process.stdout.columns;
    const prevRows = process.stdout.rows;
    process.stdout.columns = 160;
    process.stdout.rows = 48;
    try {
      const mgr = new ChoreographyManager({
        metadata: { duration: 20, bpm: 120 },
        templates: { objects: { t1: { shape: artA } } },
        timeline: [
          {
            label: 'spawn 4',
            trigger: { type: 'time', at: 0 },
            actions: [
              { type: 'spawn', objectId: 'o1', template: 't1', position: { x: 200, y: 360 } },
              { type: 'spawn', objectId: 'o2', template: 't1', position: { x: 400, y: 360 } },
              { type: 'spawn', objectId: 'o3', template: 't1', position: { x: 800, y: 360 } },
              { type: 'spawn', objectId: 'o4', template: 't1', position: { x: 1000, y: 360 } },
            ],
          },
          {
            label: 'arc + teleport + orbit + shake',
            trigger: { type: 'time', at: 1 },
            actions: [
              { type: 'move', objectId: 'o1', to: { x: 1000, y: 360 }, mode: 'arc', radius: 180, duration: 2 },
              { type: 'move', objectId: 'o2', to: { x: 960, y: 180 }, mode: 'teleport', duration: 0 },
              { type: 'move', objectId: 'o3', to: { x: 640, y: 360 }, mode: 'orbit', radius: 200, speed: 3, duration: 2 },
              { type: 'move', objectId: 'o4', mode: 'shake', radius: 40, duration: 1 },
            ],
          },
          {
            label: 'circle formation',
            trigger: { type: 'time', at: 4 },
            actions: [
              {
                type: 'formation',
                objectIds: ['o1', 'o2', 'o3', 'o4'],
                pattern: 'circle',
                center: { x: 640, y: 360 },
                radius: 240,
                duration: 1.0,
              },
            ],
          },
          {
            label: 'despawn all',
            trigger: { type: 'time', at: 18 },
            actions: [{ type: 'despawn', objectId: 'all' }],
          },
        ],
      });
      mgr.start();
      mgr.startTime = Date.now();
      mgr.update(0.01, {});

      // Trigger moves at t = 1s
      mgr.startTime = Date.now() - 1000;
      mgr.update(0.01, {});
      const byId = (id) => mgr.getObjects().find((o) => o.choreographyId === id);

      // Teleport snapped immediately to (960/1280*160 = 120, 180/720*48 = 12)
      expect(byId('o2').x).toBeCloseTo(120, 1);
      expect(byId('o2').y).toBeCloseTo(12, 1);

      // Midpoint of arc (t = 2s): o1 lifted upward (y < 24)
      mgr.startTime = Date.now() - 2000;
      mgr.update(1.0, {});
      expect(byId('o1').y).toBeLessThan(20);
      // Orbit expired by t = 3.2s
      mgr.startTime = Date.now() - 3200;
      mgr.update(1.2, {});
      expect(byId('o3').circularMotion).toBeUndefined();

      // Formation at t = 4s -> complete by t = 5.5s: 4 distinct circle points around (80, 24)
      mgr.startTime = Date.now() - 4000;
      mgr.update(0.01, {});
      mgr.startTime = Date.now() - 5500;
      mgr.update(1.5, {});
      // Top of circle is o1 (angle = -PI/2 -> x=80, y<24); right is o2 (x>80, y=24)
      expect(byId('o1').x).toBeCloseTo(80, 1);
      expect(byId('o1').y).toBeLessThan(20);
      expect(byId('o2').x).toBeGreaterThan(95);
      expect(byId('o2').y).toBeCloseTo(24, 1);
    } finally {
      process.stdout.columns = prevCols;
      process.stdout.rows = prevRows;
    }
  });

  test('audio-map drives live scale/wave/hue/alpha reactivity and visual borderColor renders two-tone outlines', () => {
    const renderer = new ObjectRenderer(new ColorSystem());
    const mgr = new ChoreographyManager({
      metadata: { duration: 10, bpm: 120 },
      templates: { objects: { t1: { shape: artA, defaultColor: '#224466' } } },
      timeline: [
        {
          label: 'spawn + visual borderColor + audio-map',
          trigger: { type: 'time', at: 0 },
          actions: [
            { type: 'spawn', objectId: 'kick', template: 't1', position: { x: 640, y: 360 } },
            { type: 'visual', objectId: 'kick', color: '#224466', borderColor: '#ffd166', duration: 0 },
            { type: 'audio-map', objectId: 'kick', property: 'wave', intensity: 1.0 },
          ],
        },
        {
          label: 'despawn',
          trigger: { type: 'time', at: 9 },
          actions: [{ type: 'despawn', objectId: 'kick' }],
        },
      ],
    });
    mgr.start();
    mgr.startTime = Date.now();
    mgr.update(0.01, { amplitude: 0.9, velocity: 0.6 });

    const obj = mgr.getObjects()[0];
    const colors = renderer.determineColors(obj, 0.9, 1.0, 0);
    expect(colors.borderColor).not.toBe(colors.interiorColor);

    // Live audio-map wave distorts art when amplitude is high
    const waved = renderer.applyArtEffects(obj, 1.2, 0.9);
    expect(waved).not.toBe(artA);

    // Invert on a hex-colored object produces contrasting inverted interior vs border
    obj.inverted = true;
    const invColors = renderer.determineColors(obj, 0.9, 1.0, 0);
    expect(invColors.interiorColor).not.toBe(colors.interiorColor);
  });

  test('despawn with exit effect runs visual explosion and removes object cleanly after duration', () => {
    const renderer = new ObjectRenderer(new ColorSystem());
    const mgr = new ChoreographyManager({
      metadata: { duration: 10, bpm: 120 },
      templates: { objects: { t1: { shape: artA } } },
      timeline: [
        {
          label: 'spawn with entrance dissolve',
          trigger: { type: 'time', at: 0 },
          actions: [{ type: 'spawn', objectId: 'boom', template: 't1', position: { x: 640, y: 360 }, effect: 'dissolve', duration: 0.5 }],
        },
        {
          label: 'explode out',
          trigger: { type: 'time', at: 2 },
          actions: [{ type: 'despawn', objectId: 'boom', effect: 'explode', duration: 1.0 }],
        },
      ],
    });
    mgr.start();
    mgr.startTime = Date.now();
    mgr.update(0.1, {});
    const obj = mgr.getObjects()[0];
    expect(obj.entranceEffect).toBeDefined();
    expect(renderer.applyArtEffects(obj, 0.1, 0.5)).not.toBe(artA);

    // Entrance finishes by t = 1s
    mgr.startTime = Date.now() - 1000;
    mgr.update(0.9, {});
    expect(obj.entranceEffect).toBeUndefined();

    // Explode starts at t = 2s; mid-explosion at t = 2.5s mutates art & dims alpha
    mgr.startTime = Date.now() - 2000;
    mgr.update(0.01, {});
    mgr.startTime = Date.now() - 2500;
    mgr.update(0.5, {});
    expect(mgr.getObjectCount()).toBe(1);
    expect(obj.activeEffect?.name).toBe('explode');
    expect(renderer.applyArtEffects(obj, 2.5, 0.5)).not.toBe(artA);

    // Removed cleanly after 1.0s duration (t = 3.5s)
    mgr.startTime = Date.now() - 3500;
    mgr.update(1.0, {});
    expect(mgr.getObjectCount()).toBe(0);
  });

  test('all ASCII_TRANSFORM_EFFECTS are listed in schema and Agent 4b prompt exposes full toolkit without forced spinning', () => {
    expect(ASCII_TRANSFORM_EFFECTS.length).toBeGreaterThanOrEqual(24);
    const src = fs.readFileSync('src/commands/generate-choreography-multi-agent.js', 'utf8');
    expect(src).not.toContain('Rotate objects in coordinated patterns');
    expect(src).not.toContain('ANTI-SPIN RULE');
    expect(src).toContain('AVAILABLE TEMPLATES FOR morphTo');
  });
});
