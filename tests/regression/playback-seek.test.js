import fs from 'fs';
import os from 'os';
import path from 'path';
import net from 'net';
import { jest } from '@jest/globals';
import { ChoreographyManager } from '../../src/playback/choreography/choreography-manager.js';
import { RenderManager } from '../../src/playback/rendering/render-manager.js';
import {
  SEEK_STEP_SMALL,
  SEEK_STEP_LARGE,
  clampSeekTime,
  createKeyParser,
  coalesceInputEvents,
  createMpvIpcClient,
} from '../../src/playback/core/seek-controller.js';
import { createGhosttyController, GHOSTTY_STATE_FILE } from '../../src/utils/ghostty.js';

describe('Arrow-key seeking (key parser, ChoreographyManager.seekTo, Ghostty seek, mpv IPC)', () => {
  describe('createKeyParser & coalesceInputEvents', () => {
    test('parses CSI and SS3 arrow keys to ±5s (left/right) and ±20s (down/up)', () => {
      const parser = createKeyParser();
      expect(parser.feed('\x1b[C')).toEqual([{ type: 'seek', delta: SEEK_STEP_SMALL }]);
      expect(parser.feed('\x1b[D')).toEqual([{ type: 'seek', delta: -SEEK_STEP_SMALL }]);
      expect(parser.feed('\x1b[A')).toEqual([{ type: 'seek', delta: SEEK_STEP_LARGE }]);
      expect(parser.feed('\x1b[B')).toEqual([{ type: 'seek', delta: -SEEK_STEP_LARGE }]);

      expect(parser.feed('\x1bOC')).toEqual([{ type: 'seek', delta: 5 }]);
      expect(parser.feed('\x1bOD')).toEqual([{ type: 'seek', delta: -5 }]);
      expect(parser.feed('\x1bOA')).toEqual([{ type: 'seek', delta: 20 }]);
      expect(parser.feed('\x1bOB')).toEqual([{ type: 'seek', delta: -20 }]);
    });

    test('handles escape sequences split across multiple stdin chunks', () => {
      const parser = createKeyParser();
      expect(parser.feed('\x1b')).toEqual([]);
      expect(parser.feed('[')).toEqual([]);
      expect(parser.feed('A')).toEqual([{ type: 'seek', delta: 20 }]);

      expect(parser.feed(Buffer.from('\x1bO'))).toEqual([]);
      expect(parser.feed(Buffer.from('D'))).toEqual([{ type: 'seek', delta: -5 }]);
    });

    test('coalesces rapid multiple arrows in one chunk and ignores unknown CSI/mouse sequences', () => {
      const parser = createKeyParser();
      const events = parser.feed('\x1b[5~\x1b[C\x1b[C\x1b[<0;12;34M\x1b[A\x1b[D');
      expect(coalesceInputEvents(events)).toEqual({ quit: false, seekDelta: 25 });
    });

    test('recognizes q, Q, and Ctrl+C as quit without leaking from unknown escapes', () => {
      const parser = createKeyParser();
      expect(coalesceInputEvents(parser.feed('\x03'))).toEqual({ quit: true, seekDelta: 0 });
      expect(coalesceInputEvents(parser.feed('q'))).toEqual({ quit: true, seekDelta: 0 });
      expect(coalesceInputEvents(parser.feed('Q'))).toEqual({ quit: true, seekDelta: 0 });
      // Modified arrow key (\x1b[1;5C) must not produce seek or quit
      expect(parser.feed('\x1b[1;5C')).toEqual([]);
    });
  });

  describe('clampSeekTime', () => {
    test('clamps targets cleanly within [0, duration - 0.1]', () => {
      expect(clampSeekTime(-10, 120)).toBe(0);
      expect(clampSeekTime(50, 120)).toBe(50);
      expect(clampSeekTime(125, 120)).toBeCloseTo(119.9, 5);
      expect(clampSeekTime(NaN, 120)).toBe(0);
      expect(clampSeekTime(5, 0.05)).toBe(0);
    });
  });

  describe('ChoreographyManager.seekTo (forward & backward deterministic replay)', () => {
    const artA = '  ▲  \n ╱█╲ \n─────';
    const artB = '╔═══╗\n║ ★ ║\n╚═══╝';

    const choreography = {
      metadata: { duration: 60, bpm: 120 },
      templates: {
        objects: {
          chopperA: { shape: artA, defaultColor: '#ffbe0b' },
          chopperB: { shape: artB, defaultColor: '#00f5d4' },
        },
      },
      backgroundEvents: [
        { trigger: { type: 'time', at: 0 }, actions: [{ type: 'background', mode: 'static', static: { color: '#050814' } }] },
        { trigger: { type: 'time', at: 10 }, actions: [{ type: 'background', mode: 'static', static: { color: '#ff006e' } }] },
      ],
      timeline: [
        {
          label: 't=0 spawn A',
          trigger: { type: 'time', at: 0 },
          actions: [
            { type: 'spawn', objectId: 'objA', template: 'chopperA', position: { x: 100, y: 100 } },
          ],
        },
        {
          label: 't=2 move & color A, delayed scale',
          trigger: { type: 'time', at: 2 },
          actions: [
            { type: 'move', objectId: 'objA', to: { x: 500, y: 300 }, duration: 4 },
            { type: 'visual', objectId: 'objA', color: '#00ff00', duration: 2 },
            { type: 'transform', objectId: 'objA', scale: 2.0, duration: 1, delay: 0.5 },
          ],
        },
        {
          label: 't=8 despawn A and spawn B',
          trigger: { type: 'time', at: 8 },
          actions: [
            { type: 'despawn', objectId: 'objA' },
            { type: 'spawn', objectId: 'objB', template: 'chopperB', position: { x: 640, y: 360 } },
          ],
        },
        {
          label: 't=12 morph B into A',
          trigger: { type: 'time', at: 12 },
          actions: [
            { type: 'transform', objectId: 'objB', morphTo: 'chopperA', duration: 2 },
          ],
        },
        {
          label: 't=20 despawn B',
          trigger: { type: 'time', at: 20 },
          actions: [{ type: 'despawn', objectId: 'objB' }],
        },
      ],
    };

    test('seeks forward past despawns, completes moves/delayed actions/morphs, and seeks backward cleanly', () => {
      const renderManager = new RenderManager();
      const mgr = new ChoreographyManager(choreography, renderManager);
      mgr.start();

      // Seek forward to t=7s: objA should be alive, finished moving to (500,300), scaled to 2.0, colored #00ff00; objB not yet spawned
      const st7 = mgr.seekTo(7);
      expect(st7.currentTime).toBe(7);
      expect(st7.objects.map((o) => o.choreographyId)).toEqual(['objA']);
      const objA7 = st7.objects[0];
      expect(objA7.scale).toBeCloseTo(2.0, 2);
      expect(objA7.color).toBe('#00ff00');
      expect(renderManager.backgroundManager.currentConfig.color).toBe('#050814');

      // Seek forward to t=15s: objA despawned, objB alive and finished morphing into artA, bg changed at t=10s
      const st15 = mgr.seekTo(15);
      expect(st15.objects.map((o) => o.choreographyId)).toEqual(['objB']);
      expect(st15.objects[0].art).toBe(artA);
      expect(renderManager.backgroundManager.currentConfig.color).toBe('#ff006e');

      // Seek forward to t=25s: everything despawned
      const st25 = mgr.seekTo(25);
      expect(st25.objects).toHaveLength(0);

      // Seek BACKWARD to t=1s: objA restored at initial state, objB gone, bg reverted to t=0 color!
      const st1 = mgr.seekTo(1);
      expect(st1.currentTime).toBe(1);
      expect(st1.objects.map((o) => o.choreographyId)).toEqual(['objA']);
      expect(st1.objects[0].scale).toBeCloseTo(1.0, 2);
      expect(st1.objects[0].color).toBe('#ffbe0b');
      expect(renderManager.backgroundManager.currentConfig.color).toBe('#050814');

      // Seek to t=0: clean initial spawn
      const st0 = mgr.seekTo(0);
      expect(st0.objects.map((o) => o.choreographyId)).toEqual(['objA']);
    });
  });

  describe('Ghostty controller seek()', () => {
    test('switches shader forward and backward and suppresses redundant SIGUSR2 within the same segment', () => {
      const writes = [];
      const signals = [];
      const writeSpy = jest.spyOn(fs, 'writeFileSync').mockImplementation((file, text) => {
        if (file === GHOSTTY_STATE_FILE) writes.push(text);
      });
      const killSpy = jest.spyOn(process, 'kill').mockImplementation((pid, sig) => {
        signals.push({ pid, sig });
        return true;
      });

      try {
        const events = [
          { at: 0, label: 'Intro', shaderPaths: ['/s/intro.glsl'], background: '#050814' },
          { at: 30, label: 'Lift-Off', shaderPaths: ['/s/liftoff.glsl'], background: '#ffbe0b' },
          { at: 90, label: 'Zenith', shaderPaths: ['/s/zenith.glsl'], background: '#ffffff' },
        ];
        const ctrl = createGhosttyController(4242, events);

        ctrl.tick(0);
        expect(writes).toHaveLength(1);
        expect(writes[0]).toContain('Intro');

        // Seek forward within Intro (0 -> 15s): no redundant SIGUSR2
        ctrl.seek(15);
        expect(writes).toHaveLength(1);
        expect(signals).toHaveLength(1);

        // Seek forward across Lift-Off straight into Zenith (15 -> 100s): writes only Zenith once
        ctrl.seek(100);
        expect(writes).toHaveLength(2);
        expect(writes[1]).toContain('Zenith');

        // Seek backward into Lift-Off (100 -> 45s): restores Lift-Off
        ctrl.seek(45);
        expect(writes).toHaveLength(3);
        expect(writes[2]).toContain('Lift-Off');

        // Normal tick past 90s now fires Zenith again cleanly
        ctrl.tick(91);
        expect(writes).toHaveLength(4);
        expect(writes[3]).toContain('Zenith');
      } finally {
        writeSpy.mockRestore();
        killSpy.mockRestore();
      }
    });
  });

  describe('createMpvIpcClient', () => {
    test('queues early seek, sends absolute+exact seeks, reads time-pos, and cleans up socket', async () => {
      const sockPath = path.join(os.tmpdir(), `jest-mpv-ipc-${process.pid}-${Date.now()}.sock`);
      const received = [];
      const server = net.createServer((conn) => {
        let buf = '';
        conn.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          let idx;
          while ((idx = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            const msg = JSON.parse(line);
            received.push(msg);
            if (msg.command?.[0] === 'get_property' && msg.command?.[1] === 'time-pos') {
              conn.write(JSON.stringify({ data: 42.25, request_id: msg.request_id, error: 'success' }) + '\n');
            }
          }
        });
      });

      // Start client BEFORE server binds socket to verify retry + queued seek
      const client = createMpvIpcClient(sockPath, { retryIntervalMs: 15, maxRetries: 40 });
      client.seek(15);
      client.seek(25); // Supersedes earlier queued seek before connect

      await new Promise((resolve) => server.listen(sockPath, resolve));
      await new Promise((r) => setTimeout(r, 80));

      client.seek(42.5);
      const pos = await client.getTimePos(300);

      expect(pos).toBeCloseTo(42.25, 2);
      expect(received.filter((m) => m.command?.[0] === 'seek').map((m) => m.command)).toEqual([
        ['seek', 25, 'absolute+exact'],
        ['seek', 42.5, 'absolute+exact'],
      ]);

      client.close();
      await new Promise((resolve) => server.close(resolve));
      expect(fs.existsSync(sockPath)).toBe(false);
    });
  });
});
