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
import {
  buildOrchestratorContext,
  applyAudioReviewGates,
  orchestratorAudioReviewDecision,
} from '../../src/agents/orchestrator/index.js';
import {
  deriveRevisionAbcPath,
  buildAudioCriticSc3Options,
  runPerMovementAudioCriticLoop,
} from '../../src/agents/audio-critic/review-loop.js';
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
    expect(deriveBaseStem('/tmp/Xenakis_x_Painkiller-score1_mvt2-stereo-32f-48kHz.wav')).toBe(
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

  test('applyAudioReviewGates enforces revision cap, non-SC3 guardrail, and non-empty directive', () => {
    const capped = applyAudioReviewGates(
      { action: 'revise_sc3', reasoning: 'Fix sub', directive: 'Cut 60 Hz' },
      { sc3Enabled: true, revisionRound: 2, maxAudioRevisions: 2 }
    );
    expect(capped.action).toBe('accept');

    const noSc3 = applyAudioReviewGates(
      { action: 'revise_sc3', reasoning: 'Fix mix', directive: 'Cut 60 Hz' },
      { sc3Enabled: false, revisionRound: 0, maxAudioRevisions: 2 }
    );
    expect(noSc3.action).toBe('accept');

    const blankDir = applyAudioReviewGates(
      { action: 'revise_composition', reasoning: 'Tweak', directive: '   ' },
      { sc3Enabled: true, revisionRound: 0, maxAudioRevisions: 2 }
    );
    expect(blankDir.action).toBe('accept');

    const validSc3 = applyAudioReviewGates(
      { action: 'revise_sc3', reasoning: 'Sub masks sax', directive: 'High-pass sax at 120 Hz', preserveHighlights: ['01:20 drop'] },
      { sc3Enabled: true, revisionRound: 0, maxAudioRevisions: 2 }
    );
    expect(validSc3.action).toBe('revise_sc3');
    expect(validSc3.preserveHighlights).toEqual(['01:20 drop']);
  });

  test('orchestratorAudioReviewDecision skips LLM at cap and exposes revise_sc3 only when sc3Enabled', async () => {
    const sampleCritique = {
      verdict: 'needs_revision',
      scores: {
        overallImpact: 7.5, mixClarity: 6.5, timbralAuthenticity: 8.0,
        dynamicContour: 7.0, pacingAndForm: 8.0, vocalAndEnsembleFit: 7.5, scoreToAudioFidelity: 8.0,
      },
      chronologicalListeningLog: [],
      sonicIssues: [{ severity: 'major', category: 'mix', timestamp: '02:10', description: 'Muddy low mids', fixTarget: 'sc3-mix' }],
      highlights: [{ timestamp: '00:45', description: 'Killer horn entry' }],
      recommendations: [{ priority: 'high', target: 'sc3-mix', action: 'Carve 220 Hz', expectedAudibleImprovement: 'Cleaner brass' }],
      summary: 'Good arc, low-mid mud.',
    };

    const atCap = await orchestratorAudioReviewDecision({
      audioCriticResult: sampleCritique,
      sc3Enabled: true,
      revisionRound: 2,
      maxAudioRevisions: 2,
      _generateDecision: async () => { throw new Error('Should not call LLM at cap'); },
    });
    expect(atCap.action).toBe('accept');

    let capturedPrompt = '';
    const dec = await orchestratorAudioReviewDecision({
      audioCriticResult: sampleCritique,
      sc3Enabled: true,
      revisionRound: 0,
      maxAudioRevisions: 2,
      genres: { classical: 'Xenakis', modern: 'Painkiller', hybrid: 'Xenakis_x_Painkiller' },
      _generateDecision: async ({ prompt }) => {
        capturedPrompt = prompt;
        return {
          action: 'revise_sc3',
          reasoning: 'Low-mid masking belongs to SC3 mix.',
          directive: 'Carve 220 Hz on bass bus during horn entrance.',
          preserveHighlights: ['00:45 Killer horn entry'],
          segments: [],
          expectedAudibleFix: 'Horns cut clearly without losing sub weight.',
        };
      },
    });
    expect(dec.action).toBe('revise_sc3');
    expect(capturedPrompt).toContain('"revise_sc3"');
    expect(capturedPrompt).toContain('Muddy low mids');
  });

  test('buildAudioCriticSc3Options auto-enables silent stereo render and protects cached ElevenLabs stems on revision', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediocre-ac-sc3opts-'));
    try {
      const stem = 'Piece_mvt1';
      const elDir = path.join(tmpDir, 'assets_el', stem);
      fs.mkdirSync(elDir, { recursive: true });
      fs.writeFileSync(path.join(elDir, 'assets_manifest.scd'), '// cached vocal manifest\n');

      // Caller omitted --sc3-render: auto-forces silent stereo-only render
      const r0 = buildAudioCriticSc3Options({
        sc3Options: { render: false, mode: 'play', stereoOnly: false, elevenLabsMode: 'auto' },
        outDir: tmpDir,
        stem,
        isRevision: false,
      });
      expect(r0.render).toBe(true);
      expect(r0.mode).toBe('silent');
      expect(r0.stereoOnly).toBe(true);
      expect(r0.liveOnly).toBe(false);
      expect(r0.elevenLabsMode).toBe('auto');

      // Caller passed --sc3-render --sc3-mode play: preserves mode & multitrack
      const r0Explicit = buildAudioCriticSc3Options({
        sc3Options: { render: true, mode: 'play', stereoOnly: false, elevenLabsMode: 'auto' },
        outDir: tmpDir,
        stem,
        isRevision: false,
      });
      expect(r0Explicit.mode).toBe('play');
      expect(r0Explicit.stereoOnly).toBe(false);

      // Revision round with cached assets_manifest.scd: turns off ElevenLabs to avoid re-billing/mutating vocals
      const revMix = buildAudioCriticSc3Options({
        sc3Options: { render: false, elevenLabsMode: 'auto' },
        outDir: tmpDir,
        stem,
        revisionDirective: 'Carve 200 Hz mud on sub bass',
        isRevision: true,
      });
      expect(revMix.elevenLabsMode).toBe('off');

      // Revision round explicitly asking to regenerate vocals keeps elevenLabsMode
      const revVocal = buildAudioCriticSc3Options({
        sc3Options: { render: false, elevenLabsMode: 'auto' },
        outDir: tmpDir,
        stem,
        revisionDirective: 'Regenerate ElevenLabs vocal stem with harsher delivery',
        isRevision: true,
      });
      expect(revVocal.elevenLabsMode).toBe('auto');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('deriveRevisionAbcPath does not stack _acrev suffixes', () => {
    expect(deriveRevisionAbcPath('/tmp/song_mvt1_1.abc', 1)).toBe('/tmp/song_mvt1_1_acrev1.abc');
    expect(deriveRevisionAbcPath('/tmp/song_mvt1_1_acrev1.abc', 2)).toBe('/tmp/song_mvt1_1_acrev2.abc');
  });

  test('runPerMovementAudioCriticLoop (SC3 accept): runs critic ONCE on real SC3 WAV, never TiMidity', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediocre-ac-loop-acc-'));
    const abcPath = path.join(tmpDir, 'Test_mvt1_1.abc');
    const wavPath = path.join(tmpDir, 'Test_mvt1_1-stereo-24bit-48kHz.wav');
    fs.writeFileSync(abcPath, 'X:1\nT:Test\nM:4/4\nL:1/8\nK:C\nV:1\nCDEF GABc |\n');
    fs.writeFileSync(wavPath, 'RIFF-fake');

    let sc3Calls = 0;
    let criticCalls = 0;
    let decideCalls = 0;
    const makeCritique = (score) => ({
      verdict: 'pass',
      scores: {
        overallImpact: score, mixClarity: score, timbralAuthenticity: score,
        dynamicContour: score, pacingAndForm: score, vocalAndEnsembleFit: score, scoreToAudioFidelity: score,
      },
      chronologicalListeningLog: [],
      sonicIssues: [],
      highlights: [{ timestamp: '00:10', description: 'Clean opening' }],
      recommendations: [],
      summary: 'Solid studio realization.',
    });

    try {
      const res = await runPerMovementAudioCriticLoop({
        abcPath,
        sc3Enabled: true,
        sc3Options: { render: false },
        maxAudioRevisions: 2,
        _generateSc3: async (p, opts) => {
          sc3Calls++;
          expect(opts.render).toBe(true);
          expect(opts.stereoOnly).toBe(true);
          expect(opts.mode).toBe('silent');
          return { abcPath: p, stereoWavPath: wavPath };
        },
        _critiqueAudio: async (opts) => {
          criticCalls++;
          expect(opts.inputPath).toBe(wavPath);
          expect(opts.forceMidiRender).toBe(false);
          return { critique: makeCritique(8.8), meta: { audioPath: wavPath, sourceKind: 'sc3-render', dspMetrics: { durationSec: 120, durationFormatted: '02:00' } } };
        },
        _decide: async () => {
          decideCalls++;
          return { action: 'accept', reasoning: 'Clean recording.', directive: '', preserveHighlights: [], segments: [], expectedAudibleFix: '' };
        },
      });

      expect(sc3Calls).toBe(1);
      expect(criticCalls).toBe(1);
      expect(decideCalls).toBe(1);
      expect(res.revisionRoundsPerformed).toBe(0);
      expect(res.finalAbcPath).toBe(abcPath);
      expect(fs.existsSync(res.criticJsonPath)).toBe(true);
      expect(fs.existsSync(res.criticMdPath)).toBe(true);
      expect(fs.existsSync(res.historyPath)).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('runPerMovementAudioCriticLoop (SC3 revise_sc3 -> verify -> accept): forwards directive, reuses cached vocals, re-critiques once', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediocre-ac-loop-sc3-'));
    const abcPath = path.join(tmpDir, 'Piece_mvt2_1.abc');
    const wavPath = path.join(tmpDir, 'Piece_mvt2_1-stereo-24bit-48kHz.wav');
    fs.writeFileSync(abcPath, 'X:1\nT:Piece\nM:4/4\nL:1/8\nK:C\nV:1\nCDEF GABc |\n');
    fs.writeFileSync(wavPath, 'RIFF-fake');
    const elDir = path.join(tmpDir, 'assets_el', 'Piece_mvt2_1');
    fs.mkdirSync(elDir, { recursive: true });
    fs.writeFileSync(path.join(elDir, 'assets_manifest.scd'), '// existing vocals\n');

    const sc3OptsLog = [];
    const criticCallsLog = [];
    const mkCritique = (score, verdict) => ({
      verdict,
      scores: {
        overallImpact: score, mixClarity: score, timbralAuthenticity: score,
        dynamicContour: score, pacingAndForm: score, vocalAndEnsembleFit: score, scoreToAudioFidelity: score,
      },
      chronologicalListeningLog: [],
      sonicIssues: verdict === 'pass' ? [] : [{ severity: 'major', category: 'mix', timestamp: '03:00', description: 'Harsh 4 kHz peak', fixTarget: 'sc3-mix' }],
      highlights: [{ timestamp: '01:00', description: 'Sub drop hits hard' }],
      recommendations: [],
      summary: verdict === 'pass' ? 'Harshness resolved.' : 'Harsh 4 kHz peak.',
    });

    try {
      const res = await runPerMovementAudioCriticLoop({
        abcPath,
        sc3Enabled: true,
        sc3Options: { render: false, elevenLabsMode: 'auto' },
        maxAudioRevisions: 2,
        _generateSc3: async (p, opts) => {
          sc3OptsLog.push(opts);
          return { abcPath: p, stereoWavPath: wavPath };
        },
        _critiqueAudio: async (opts) => {
          criticCallsLog.push(opts);
          const isSecond = criticCallsLog.length >= 2;
          return {
            critique: mkCritique(isSecond ? 9.0 : 6.8, isSecond ? 'pass' : 'needs_revision'),
            meta: { audioPath: wavPath, sourceKind: 'sc3-render', dspMetrics: { durationSec: 200, durationFormatted: '03:20' } },
          };
        },
        _decide: async ({ revisionRound }) => {
          if (revisionRound === 0) {
            return {
              action: 'revise_sc3',
              reasoning: 'Warranted harshness defect in SC3 mix.',
              directive: 'Tame 4 kHz resonance on lead synth by -4 dB.',
              preserveHighlights: ['01:00 Sub drop hits hard'],
              segments: [],
              expectedAudibleFix: 'Smooth top end without losing punch.',
            };
          }
          return { action: 'accept', reasoning: 'Verified fixed.', directive: '', preserveHighlights: [], segments: [], expectedAudibleFix: '' };
        },
      });

      expect(sc3OptsLog).toHaveLength(2);
      expect(sc3OptsLog[0].revisionDirective).toBe('');
      expect(sc3OptsLog[1].revisionDirective).toContain('Tame 4 kHz');
      expect(sc3OptsLog[1].preserveHighlights).toEqual(['01:00 Sub drop hits hard']);
      expect(sc3OptsLog[1].elevenLabsMode).toBe('off');

      expect(criticCallsLog).toHaveLength(2);
      expect(criticCallsLog[1].appliedRevisionDirective).toContain('Tame 4 kHz');
      expect(criticCallsLog[1].priorCritique.summary).toBe('Harsh 4 kHz peak.');
      expect(res.revisionRoundsPerformed).toBe(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('runPerMovementAudioCriticLoop (SC3 revise_composition): writes _acrev1.abc, symlinks cached assets_el, rebuilds SC3 with fresh MIDI, and re-critiques', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediocre-ac-loop-comp-'));
    const abcPath = path.join(tmpDir, 'Symph_mvt1_1.abc');
    fs.writeFileSync(abcPath, 'X:1\nT:Symph\nM:4/4\nL:1/8\nK:C\nV:1\nCDEF GABc |\n');
    const elDir = path.join(tmpDir, 'assets_el', 'Symph_mvt1_1');
    fs.mkdirSync(elDir, { recursive: true });
    fs.writeFileSync(path.join(elDir, 'assets_manifest.scd'), '// original vocal manifest\n');

    const sc3Calls = [];
    const criticCalls = [];
    const mkCrit = (score) => ({
      verdict: score >= 8 ? 'pass' : 'needs_revision',
      scores: {
        overallImpact: score, mixClarity: score, timbralAuthenticity: score,
        dynamicContour: score, pacingAndForm: score, vocalAndEnsembleFit: score, scoreToAudioFidelity: score,
      },
      chronologicalListeningLog: [],
      sonicIssues: [],
      highlights: [{ timestamp: '00:20', description: 'Opening motif' }],
      recommendations: [],
      summary: score >= 8 ? 'Fixed ending.' : 'Weak abrupt ending.',
    });

    try {
      const res = await runPerMovementAudioCriticLoop({
        abcPath,
        sc3Enabled: true,
        sc3Options: { render: false, elevenLabsMode: 'auto' },
        maxAudioRevisions: 2,
        _generateSc3: async (p, opts) => {
          const stem = path.basename(p, '.abc');
          const wav = path.join(tmpDir, `${stem}-stereo-24bit-48kHz.wav`);
          fs.writeFileSync(wav, 'RIFF-fake');
          sc3Calls.push({ p, opts, wav });
          return { abcPath: p, stereoWavPath: wav };
        },
        _modifyMusic: async ({ modificationDirective }) => {
          expect(modificationDirective).toContain('Build a real 8-bar coda');
          expect(modificationDirective).toContain('00:20 Opening motif');
          return 'X:1\nT:Symph\nM:4/4\nL:1/8\nK:C\nV:1\nCDEF GABc | cBAG FEDC |\n';
        },
        _validateAbc: async (abc) => ({ valid: true, issues: [], warnings: [], fixedAbc: abc }),
        _critiqueAudio: async (opts) => {
          criticCalls.push(opts);
          return {
            critique: mkCrit(criticCalls.length >= 2 ? 8.7 : 6.2),
            meta: { audioPath: opts.inputPath, sourceKind: 'sc3-render', dspMetrics: { durationSec: 90, durationFormatted: '01:30' } },
          };
        },
        _decide: async ({ revisionRound }) => {
          if (revisionRound === 0) {
            return {
              action: 'revise_composition',
              reasoning: 'Ending cuts off prematurely — score needs a coda.',
              directive: 'Build a real 8-bar coda resolving the opening motif.',
              preserveHighlights: ['00:20 Opening motif'],
              segments: [3],
              expectedAudibleFix: 'Decisive climax and resolved tail.',
            };
          }
          return { action: 'accept', reasoning: 'Coda lands cleanly.', directive: '', preserveHighlights: [], segments: [], expectedAudibleFix: '' };
        },
      });

      const expectedRevAbc = path.join(tmpDir, 'Symph_mvt1_1_acrev1.abc');
      expect(res.finalAbcPath).toBe(expectedRevAbc);
      expect(fs.existsSync(expectedRevAbc)).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, 'assets_el', 'Symph_mvt1_1_acrev1', 'assets_manifest.scd'))).toBe(true);
      expect(sc3Calls).toHaveLength(2);
      expect(sc3Calls[1].p).toBe(expectedRevAbc);
      expect(sc3Calls[1].opts.reuseExistingMidi).toBe(false);
      expect(sc3Calls[1].opts.elevenLabsMode).toBe('off');
      expect(criticCalls).toHaveLength(2);
      expect(criticCalls[1].inputPath).toBe(sc3Calls[1].wav);
      expect(res.revisionRoundsPerformed).toBe(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('runPerMovementAudioCriticLoop stops cleanly at maxAudioRevisions cap and fails loudly if SC3 returns no WAV', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediocre-ac-loop-cap-'));
    const abcPath = path.join(tmpDir, 'Cap_mvt1.abc');
    const wavPath = path.join(tmpDir, 'Cap_mvt1-stereo-24bit-48kHz.wav');
    fs.writeFileSync(abcPath, 'X:1\nT:Cap\nM:4/4\nL:1/8\nK:C\nV:1\nCCCC |\n');
    fs.writeFileSync(wavPath, 'RIFF-fake');

    let criticCalls = 0;
    const mkCrit = () => ({
      verdict: 'needs_revision',
      scores: {
        overallImpact: 6, mixClarity: 6, timbralAuthenticity: 6,
        dynamicContour: 6, pacingAndForm: 6, vocalAndEnsembleFit: 6, scoreToAudioFidelity: 6,
      },
      chronologicalListeningLog: [],
      sonicIssues: [],
      highlights: [],
      recommendations: [],
      summary: 'Still needs work.',
    });

    try {
      // Missing stereoWavPath MUST throw — never fall back to TiMidity when sc3Enabled=true
      await expect(
        runPerMovementAudioCriticLoop({
          abcPath,
          sc3Enabled: true,
          _generateSc3: async () => ({ abcPath, stereoWavPath: null }),
          _critiqueAudio: async () => { throw new Error('Should never reach critic without SC3 WAV'); },
        })
      ).rejects.toThrow(/refusing to fall back to TiMidity/);

      // Cap=2 -> R0 listen + 2 revisions with 2 verification listens = 3 critic calls total
      const res = await runPerMovementAudioCriticLoop({
        abcPath,
        sc3Enabled: true,
        maxAudioRevisions: 2,
        _generateSc3: async (p) => ({ abcPath: p, stereoWavPath: wavPath }),
        _critiqueAudio: async () => {
          criticCalls++;
          return { critique: mkCrit(), meta: { audioPath: wavPath, sourceKind: 'sc3-render', dspMetrics: { durationSec: 60, durationFormatted: '01:00' } } };
        },
        _decide: async () => ({
          action: 'revise_sc3',
          reasoning: 'Keep tightening.',
          directive: 'Adjust low end.',
          preserveHighlights: [],
          segments: [],
          expectedAudibleFix: 'Tighter bass.',
        }),
      });
      expect(res.revisionRoundsPerformed).toBe(2);
      expect(criticCalls).toBe(3);
      expect(res.history).toHaveLength(3);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('runPerMovementAudioCriticLoop (non-SC3 mode): auditions via MIDI per movement and revises composition cleanly', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediocre-ac-loop-midi-'));
    const abcPath = path.join(tmpDir, 'MidiOnly.abc');
    fs.writeFileSync(abcPath, 'X:1\nT:MidiOnly\nM:4/4\nL:1/8\nK:C\nV:1\nCDEF |\n');

    const criticCalls = [];
    let midiConverted = 0;
    const mkCrit = (s) => ({
      verdict: s >= 8 ? 'pass' : 'needs_revision',
      scores: {
        overallImpact: s, mixClarity: s, timbralAuthenticity: s,
        dynamicContour: s, pacingAndForm: s, vocalAndEnsembleFit: s, scoreToAudioFidelity: s,
      },
      chronologicalListeningLog: [],
      sonicIssues: [],
      highlights: [],
      recommendations: [],
      summary: 'Audition summary.',
    });

    try {
      const res = await runPerMovementAudioCriticLoop({
        abcPath,
        sc3Enabled: false,
        maxAudioRevisions: 2,
        _generateSc3: async () => { throw new Error('SC3 must NOT be called when sc3Enabled=false'); },
        _modifyMusic: async () => 'X:1\nT:MidiOnly\nM:4/4\nL:1/8\nK:C\nV:1\nCDEF GABc |\n',
        _validateAbc: async (abc) => ({ valid: true, issues: [], warnings: [], fixedAbc: abc }),
        _convertMidi: async () => { midiConverted++; return []; },
        _critiqueAudio: async (opts) => {
          criticCalls.push(opts);
          expect(opts.forceMidiRender).toBe(true);
          return {
            critique: mkCrit(criticCalls.length >= 2 ? 8.5 : 6.0),
            meta: { audioPath: opts.inputPath, sourceKind: 'timidity-audition', dspMetrics: { durationSec: 30, durationFormatted: '00:30' } },
          };
        },
        _decide: async ({ revisionRound }) => {
          if (revisionRound === 0) {
            return {
              action: 'revise_composition',
              reasoning: 'Expand melody.',
              directive: 'Add contrasting second bar.',
              preserveHighlights: [],
              segments: [],
              expectedAudibleFix: 'Better phrase arc.',
            };
          }
          return { action: 'accept', reasoning: 'Good.', directive: '', preserveHighlights: [], segments: [], expectedAudibleFix: '' };
        },
      });
      expect(criticCalls).toHaveLength(2);
      expect(midiConverted).toBe(1);
      expect(res.finalAbcPath).toBe(path.join(tmpDir, 'MidiOnly_acrev1.abc'));
      expect(res.revisionRoundsPerformed).toBe(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('runPerMovementAudioCriticLoop never blocks composition or loses rendered SC3 WAV when agy auth fails', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediocre-ac-nonblock-'));
    try {
      const abcPath = path.join(tmpDir, 'AuthSkip_mvt1.abc');
      const wavPath = path.join(tmpDir, 'AuthSkip_mvt1-stereo-24bit-48kHz.wav');
      fs.writeFileSync(abcPath, 'X:1\nT:AuthSkip\nM:4/4\nL:1/8\nK:C\nV:1\nCDEF |\n');
      fs.writeFileSync(wavPath, 'RIFF');

      const res = await runPerMovementAudioCriticLoop({
        abcPath,
        sc3Enabled: true,
        sc3Options: { render: true, mode: 'silent' },
        maxAudioRevisions: 2,
        _generateSc3: async () => ({ stereoWavPath: wavPath }),
        _critiqueAudio: async () => {
          throw new Error('agy audio critic failed (exit 1, ERROR): authentication failed or timed out');
        },
        _decide: async () => { throw new Error('Should not call Orchestrator when critic skipped'); },
      });

      expect(res.criticSkipped).toBe(true);
      expect(res.criticError).toContain('authentication failed');
      expect(res.sc3Result.stereoWavPath).toBe(wavPath);
      expect(res.finalAbcPath).toBe(abcPath);
      expect(fs.existsSync(res.historyPath)).toBe(true);
      const saved = JSON.parse(fs.readFileSync(res.historyPath, 'utf8'));
      expect(saved.criticSkipped).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('runPerMovementAudioCriticLoop restores higher-scoring pass when a later revision regresses and forwards previousMixPlan', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediocre-ac-bestpass-'));
    try {
      const abcPath = path.join(tmpDir, 'BestPass_mvt1.abc');
      const wavPath = path.join(tmpDir, 'BestPass_mvt1-stereo-24bit-48kHz.wav');
      fs.writeFileSync(abcPath, 'X:1\nT:BestPass\nM:4/4\nL:1/8\nK:C\nV:1\nCDEF |\n');

      const scores = [5.5, 8.1, 4.9];
      let call = 0;
      const seenPrevPlans = [];
      const mkCrit = (s) => ({
        verdict: 'needs_revision',
        scores: {
          overallImpact: s, mixClarity: s, timbralAuthenticity: s,
          dynamicContour: s, pacingAndForm: s, vocalAndEnsembleFit: s, scoreToAudioFidelity: s,
        },
        chronologicalListeningLog: [],
        sonicIssues: [],
        highlights: [],
        recommendations: [],
        summary: `Score ${s}`,
      });

      const res = await runPerMovementAudioCriticLoop({
        abcPath,
        sc3Enabled: true,
        maxAudioRevisions: 2,
        _generateSc3: async (p, opts) => {
          seenPrevPlans.push(opts.previousMixPlan || null);
          const tag = `PASS_${seenPrevPlans.length - 1}_AUDIO`;
          fs.writeFileSync(wavPath, tag);
          return {
            abcPath: p,
            stereoWavPath: wavPath,
            mixPlan: { id: tag, voices: [], customVoiceDefs: [], customFxDefs: [] },
          };
        },
        _critiqueAudio: async () => {
          const s = scores[call++];
          return {
            critique: mkCrit(s),
            meta: { audioPath: wavPath, sourceKind: 'sc3-render', dspMetrics: { durationSec: 60, durationFormatted: '01:00' } },
          };
        },
        _decide: async () => ({
          action: 'revise_sc3',
          reasoning: 'Keep refining.',
          directive: 'Adjust vocal balance.',
          preserveHighlights: [],
          segments: [],
          expectedAudibleFix: 'Better vocals.',
        }),
      });

      expect(seenPrevPlans[0]).toBeNull();
      expect(seenPrevPlans[1]?.id).toBe('PASS_0_AUDIO');
      expect(seenPrevPlans[2]?.id).toBe('PASS_1_AUDIO');
      expect(res.restoredFromPass).toBe(1);
      expect(fs.readFileSync(wavPath, 'utf8')).toBe('PASS_1_AUDIO');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
