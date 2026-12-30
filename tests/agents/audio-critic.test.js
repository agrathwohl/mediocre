import { jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  AUDIO_CRITIC_MODEL,
  AUDIO_CRITIC_EFFORT,
  buildAgentMarkdown,
  extractReadFilePathsFromAgyStream,
  runAgyWithAudio,
} from '../../src/utils/antigravity-provider.js';
import {
  deriveBaseStem,
  summarizeAbcContext,
  formatMmSs,
} from '../../src/utils/audio-critic-prep.js';
import {
  critiqueAudioWithAgent,
  formatAudioCriticForOrchestrator,
  formatAudioCriticMarkdown,
  averageAudioCriticScore,
} from '../../src/agents/audio-critic/index.js';
import { buildOrchestratorContext } from '../../src/agents/orchestrator/index.js';
import { isAudioCriticEnabled } from '../../src/utils/feature-flags.js';

describe('Audio Critic (agy gemini-4-neon high effort)', () => {
  test('pins model to gemini-4-neon and effort to high', () => {
    expect(AUDIO_CRITIC_MODEL).toBe('gemini-4-neon');
    expect(AUDIO_CRITIC_EFFORT).toBe('high');
  });

  test('buildAgentMarkdown supports explicit read_file + finish tools list', () => {
    const md = buildAgentMarkdown('Listen closely.', {
      hasSchema: true,
      tools: ['read_file', 'finish'],
    });
    expect(md).toContain('excludeDefaultComponents: true');
    expect(md).toContain('tools:\n  - read_file\n  - finish');
    expect(md).toContain('Listen closely.');
  });

  test('extractReadFilePathsFromAgyStream parses completed read_file tool steps only', () => {
    const ndjson = [
      JSON.stringify({ event: 'init', conversation_id: 'c1' }),
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_type: 'tool',
          tool_name: 'read_file',
          state: 'ACTIVE',
          tool_info: { parameters: { Path: '/tmp/chunk_01.mp3' } },
        },
      }),
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_type: 'tool',
          tool_name: 'read_file',
          state: 'DONE',
          tool_info: { parameters: { Path: '/tmp/chunk_01.mp3' } },
        },
      }),
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_type: 'tool',
          tool_name: 'read_file',
          state: 'DONE',
          tool_info: { parameters: { Path: '/tmp/chunk_02.mp3' } },
        },
      }),
      JSON.stringify({ event: 'result', result: { status: 'SUCCESS' } }),
    ].join('\n');

    const paths = extractReadFilePathsFromAgyStream(ndjson);
    expect(paths).toEqual([path.resolve('/tmp/chunk_01.mp3'), path.resolve('/tmp/chunk_02.mp3')]);
  });

  test('runAgyWithAudio passes --model gemini-4-neon --effort high, unlocks read_file, and verifies read_file call', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediocre-ac-test-'));
    const fakeAudio = path.join(tmpDir, 'chunk_01_00m00s_to_01m00s.mp3');
    const fakeBin = path.join(tmpDir, 'fake-agy.mjs');
    const argsLog = path.join(tmpDir, 'args.json');
    fs.writeFileSync(fakeAudio, 'fake-mp3-bytes');

    fs.writeFileSync(
      fakeBin,
      `#!/usr/bin/env node
import fs from 'fs';
const argv = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(argv));
const audioPath = ${JSON.stringify(fakeAudio)};
const ev1 = { event: 'step_update', step_update: { step_type: 'tool', tool_name: 'read_file', state: 'DONE', tool_info: { parameters: { Path: audioPath } } } };
const ev2 = { event: 'result', result: { status: 'SUCCESS', structured_output: { ok: true }, duration_seconds: 1.2, usage: { input_tokens: 100, output_tokens: 20 } } };
process.stdout.write(JSON.stringify(ev1) + '\\n' + JSON.stringify(ev2) + '\\n');
`,
      { mode: 0o755 }
    );

    const prevBin = process.env.MEDIOCRE_AGY_BIN;
    process.env.MEDIOCRE_AGY_BIN = fakeBin;
    try {
      const res = await runAgyWithAudio({
        system: 'Listen and judge.',
        user: `Read ${fakeAudio}`,
        schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
        audioPaths: [fakeAudio],
      });
      expect(res.structuredOutput).toEqual({ ok: true });
      expect(res.readPaths).toEqual([path.resolve(fakeAudio)]);
      expect(res.modelId).toBe('gemini-4-neon');
      expect(res.effort).toBe('high');

      const argv = JSON.parse(fs.readFileSync(argsLog, 'utf8'));
      expect(argv).toContain('--model');
      expect(argv[argv.indexOf('--model') + 1]).toBe('gemini-4-neon');
      expect(argv).toContain('--effort');
      expect(argv[argv.indexOf('--effort') + 1]).toBe('high');
      expect(argv).toContain('--add-dir');
      expect(argv[argv.indexOf('--add-dir') + 1]).toBe(tmpDir);
      const settingsRaw = argv[argv.indexOf('--settings') + 1];
      const settings = JSON.parse(settingsRaw);
      expect(settings.permissions.allow).toContain('read_file(*)');
      expect(settings.permissions.deny).toContain('command(*)');
      expect(settings.permissions.deny).toContain('write_file(*)');
    } finally {
      if (prevBin === undefined) delete process.env.MEDIOCRE_AGY_BIN;
      else process.env.MEDIOCRE_AGY_BIN = prevBin;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('runAgyWithAudio FAILS loudly when agy skips calling read_file on staged audio', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediocre-ac-unread-'));
    const fakeAudio = path.join(tmpDir, 'chunk_01.mp3');
    const fakeBin = path.join(tmpDir, 'fake-agy-cheat.mjs');
    fs.writeFileSync(fakeAudio, 'fake-mp3-bytes');
    fs.writeFileSync(
      fakeBin,
      `#!/usr/bin/env node
const ev = { event: 'result', result: { status: 'SUCCESS', structured_output: { ok: true } } };
process.stdout.write(JSON.stringify(ev) + '\\n');
`,
      { mode: 0o755 }
    );

    const prevBin = process.env.MEDIOCRE_AGY_BIN;
    process.env.MEDIOCRE_AGY_BIN = fakeBin;
    try {
      await expect(
        runAgyWithAudio({
          system: 'Listen.',
          user: `Read ${fakeAudio}`,
          schema: { type: 'object', properties: { ok: { type: 'boolean' } } },
          audioPaths: [fakeAudio],
        })
      ).rejects.toThrow(/Audio modality verification failed/);
    } finally {
      if (prevBin === undefined) delete process.env.MEDIOCRE_AGY_BIN;
      else process.env.MEDIOCRE_AGY_BIN = prevBin;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('prep helpers strip render suffixes, format MM:SS, and summarize ABC', () => {
    expect(deriveBaseStem('/tmp/Xenakis_x_Painkiller-score1_mvt2-stereo-24bit-48kHz.wav')).toBe(
      'Xenakis_x_Painkiller-score1_mvt2'
    );
    expect(formatMmSs(480)).toBe('08:00');
    const s = summarizeAbcContext(`X:1\nT:NO FLOOR\nC:Xenakis x Painkiller\nM:4/4\nQ:1/4=180\nK:C\nV:1 name="Sub Bass"\nV:2 name="Alto Sax"\n"^shriek" C4 |\nw: NO FLOOR`);
    expect(s.title).toBe('NO FLOOR');
    expect(s.voices).toHaveLength(2);
    expect(s.lyricLineCount).toBe(1);
    expect(s.inlineDirectives).toContain('shriek');
  });

  test('critiqueAudioWithAgent formats orchestrator + markdown summaries cleanly and layers on top of QA', async () => {
    const mockCritique = {
      verdict: 'needs_revision',
      scores: {
        overallImpact: 8.5,
        mixClarity: 7.0,
        timbralAuthenticity: 9.0,
        dynamicContour: 8.0,
        pacingAndForm: 7.5,
        vocalAndEnsembleFit: 8.0,
        scoreToAudioFidelity: 8.0,
      },
      chronologicalListeningLog: [
        { timestamp: '00:00–00:30', section: 'Opening', whatIsHeard: 'B0 drone and sax', assessment: 'Menacing' },
      ],
      sonicIssues: [
        {
          severity: 'major',
          category: 'mix',
          timestamp: '03:10–03:30',
          description: 'Sub bass masks low sax growl',
          fixTarget: 'sc3-mix',
        },
      ],
      highlights: [{ timestamp: '01:20', description: 'Explosive blast-beat drop' }],
      recommendations: [
        {
          priority: 'high',
          target: 'sc3-mix',
          action: 'Carve 120 Hz on sub during sax solo',
          expectedAudibleImprovement: 'Clearer sax growl articulation',
        },
      ],
      summary: 'Ferocious, high-impact track with minor low-mid masking at 03:10.',
    };

    let cleaned = false;
    const { critique, meta } = await critiqueAudioWithAgent({
      inputPath: '/tmp/test.wav',
      quiet: true,
      _prepareInput: async () => ({
        inputPath: '/tmp/test.wav',
        audioPath: '/tmp/test.wav',
        sourceKind: 'sc3-render',
        dspMetrics: {
          durationSec: 480,
          durationFormatted: '08:00',
          sampleRate: 48000,
          channels: 2,
          codec: 'pcm_s24le',
          meanDb: -11.5,
          maxDb: -0.9,
          integratedLufs: -9.8,
          loudnessRangeLu: 8.2,
          truePeakDbfs: -0.8,
          silenceGapsOver3s: [],
        },
        chunks: [{ index: 1, path: '/tmp/c1.mp3', startSec: 0, endSec: 240, label: '00:00–04:00', bytes: 3200000 }],
        companions: { baseStem: 'test', abcPath: null, sc3LogSummary: null, bespokeSummary: null, description: null },
        abcSummary: { title: 'NO FLOOR', composer: 'Xenakis', meter: '4/4', tempo: '1/4=180', key: 'C', voices: [], lyricLineCount: 0, lyricSample: [], sectionComments: [], inlineDirectives: [] },
        cleanup: () => { cleaned = true; },
      }),
      _runAgyWithAudio: async (opts) => {
        expect(opts.modelId).toBe('gemini-4-neon');
        expect(opts.effort).toBe('high');
        expect(opts.verifyAudioRead).toBe(true);
        return {
          structuredOutput: mockCritique,
          readPaths: ['/tmp/c1.mp3'],
          durationSeconds: 12.3,
          usage: { input_tokens: 5000, output_tokens: 900 },
        };
      },
    });

    expect(cleaned).toBe(true);
    expect(averageAudioCriticScore(critique)).toBeCloseTo(8.0, 1);
    expect(meta.verifiedChunksRead).toBe(1);

    const orch = buildOrchestratorContext({
      musicalContext: null,
      workHistory: [],
      qaResult: { verdict: 'pass', scores: { technical: 9 }, summary: 'Clean ABC' },
      audioCriticResult: critique,
    });
    expect(orch.qaFeedbackSummary).toContain('Clean ABC');
    expect(orch.audioCriticSummary).toContain('AUDIO CRITIC VERDICT (agy gemini-4-neon high)');
    expect(orch.audioCriticSummary).toContain('Sub bass masks low sax growl');

    const md = formatAudioCriticMarkdown(critique, meta);
    expect(md).toContain('# Audio Critic Report — NO FLOOR');
    expect(md).toContain('1 / 1 audio chunk(s) read via `read_file`');
    expect(formatAudioCriticForOrchestrator(critique)).toContain('PRESERVE THESE WORKING MOMENTS');
  });

  test('isAudioCriticEnabled respects explicit CLI overrides', () => {
    expect(isAudioCriticEnabled(true)).toBe(true);
    expect(isAudioCriticEnabled(false)).toBe(false);
  });
});
