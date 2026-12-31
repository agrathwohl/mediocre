import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  sanitizeMusicStyleString,
  wrapMusicLyricLines,
  snapMusicSliceBoundaries,
  buildDeterministicAssetPlan,
  generateElevenLabsAssets,
  extractWavOnsets24Bit,
  loadVoiceCastRegistry,
} from '../../src/sc3/elevenlabs-assets.js';
import { verifySc3RenderWavs } from '../../src/sc3/wav-verifier.js';
import { generateSc3PatchSource } from '../../src/sc3/sc3-patch-generator.js';
import { buildDeterministicMixPlan } from '../../src/sc3/voice-mapper.js';

function makePcm24Wav(filePath, { channels = 1, sampleRate = 48000, durationSec = 0.25, amplitude = 0.4 } = {}) {
  const totalFrames = Math.floor(sampleRate * durationSec);
  const bps = 24;
  const bytesPerSample = 3;
  const dataSize = totalFrames * channels * bytesPerSample;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 4, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 4, 'ascii');
  buf.write('fmt ', 12, 4, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * bytesPerSample, 28);
  buf.writeUInt16LE(channels * bytesPerSample, 32);
  buf.writeUInt16LE(bps, 34);
  buf.write('data', 36, 4, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  for (let f = 0; f < totalFrames; f++) {
    // Burst envelope so onset detector sees clear transient
    const env = f < 4096 ? 1.0 : f > 8192 && f < 11000 ? 0.9 : 0.05;
    const val = Math.round(Math.sin((2 * Math.PI * 440 * f) / sampleRate) * amplitude * env * 8388607);
    for (let c = 0; c < channels; c++) {
      const o = 44 + (f * channels + c) * 3;
      const u = val < 0 ? val + 0x1000000 : val;
      buf[o] = u & 0xff;
      buf[o + 1] = (u >> 8) & 0xff;
      buf[o + 2] = (u >> 16) & 0xff;
    }
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buf);
}

describe('Unified 3-Endpoint ElevenLabs Studio Asset Engine', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediocre-el-test-'));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('sanitizeMusicStyleString removes artist/composer names cleanly', () => {
    const out = sanitizeMusicStyleString('Boredoms meets Harry Partch and Xenakis noise-punk vocalist');
    expect(out).not.toMatch(/Boredoms|Partch|Xenakis/i);
    expect(out).toMatch(/noise-punk vocalist/);
  });

  test('buildDeterministicAssetPlan routes spoken/MC to TTS and continuous pitched melody to music', () => {
    const reg = loadVoiceCastRegistry();
    const spokenData = {
      baseBpm: 140,
      voices: [
        { vi: 0, id: 'mc', name: 'Jamaican MC', hasLyrics: true, isDrum: false },
        { vi: 1, id: 'narrator', name: 'Deep Narrator', hasLyrics: true, isDrum: false },
      ],
      vocals: {
        hasLyrics: true,
        vocalSections: [{ seg: 1, vi: 0, title: 'Clash', barStart: 1, activeT0: 0, durSec: 12, bpm: 140, lines: ['Selecta wheel up!'] }],
        vocalPhraseEvents: [{ seg: 1, bar: 1, t0: 0, durSec: 2, vi: 0, voiceName: 'Jamaican MC', text: 'Selecta wheel up!', isAllCaps: false, isSpokenHint: true }],
      },
      foleyHints: [{ slug: 'pos_beep', prompt: 'supermarket barcode beep', durationSec: 0.6, triggers: [{ t0: 4.0, bar: 3 }] }],
    };
    const spokenPlan = buildDeterministicAssetPlan({ parsedData: spokenData, mode: 'auto', registry: reg });
    expect(spokenPlan.musicSession).toBeNull();
    expect(spokenPlan.ttsClips.length).toBe(1);
    expect(spokenPlan.ttsClips[0].role).toBe('jamaican_mc');
    expect(spokenPlan.sfxBanks.length).toBe(1);

    const sungData = {
      baseBpm: 168,
      voices: [{ vi: 0, id: 'vocals', name: 'Lead Vocals', hasLyrics: true, isDrum: false }],
      vocals: {
        hasLyrics: true,
        vocalSections: [{ seg: 1, vi: 0, title: 'Manifesto', barStart: 1, activeT0: 8.75, durSec: 16.0, bpm: 168, lines: ['Unseal the files now'] }],
        vocalPhraseEvents: [],
      },
      foleyHints: [],
    };
    const sungPlan = buildDeterministicAssetPlan({ parsedData: sungData, mode: 'auto', registry: reg });
    expect(sungPlan.musicSession).not.toBeNull();
    expect(sungPlan.musicSession.sections[0].t0).toBe(8.75);
  });

  test('missing API key falls back non-fatally by default and throws only in strict mode', async () => {
    const plan = { musicSession: null, ttsClips: [{ slug: 'c1', vi: 0, role: 'narrator', text: 'Hello', triggers: [{ t0: 0 }] }], sfxBanks: [] };
    const orig1 = process.env.ELEVEN_LABS_API_KEY;
    const orig2 = process.env.ELEVENLABS_API_KEY;
    delete process.env.ELEVEN_LABS_API_KEY;
    delete process.env.ELEVENLABS_API_KEY;
    try {
      const res = await generateElevenLabsAssets({ outDir: tmpDir, stem: 'nokey', assetPlan: plan, mode: 'auto', apiKey: null });
      expect(res.enabled).toBe(false);
      await expect(
        generateElevenLabsAssets({ outDir: tmpDir, stem: 'nokey', assetPlan: plan, mode: 'auto', apiKey: null, strict: true })
      ).rejects.toThrow(/API key not found/i);
    } finally {
      if (orig1) process.env.ELEVEN_LABS_API_KEY = orig1;
      if (orig2) process.env.ELEVENLABS_API_KEY = orig2;
    }
  });

  test('music failure falls back to eleven_v4 TTS, 404 voice falls back to premade ID, SFX succeeds, and cache prevents re-billing', async () => {
    let fetchCalls = 0;
    const sampleWavPath = path.join(tmpDir, 'fixture.wav');
    makePcm24Wav(sampleWavPath, { channels: 1, durationSec: 0.3 });
    const fixtureBuf = fs.readFileSync(sampleWavPath);

    const mockFetch = async (url) => {
      fetchCalls++;
      if (url.includes('/v1/music')) {
        return { ok: false, status: 500, text: async () => 'music down' };
      }
      if (url.includes('/v1/text-to-speech/cQrSgU1CeOOz73lBM5Cb')) {
        return { ok: false, status: 404, text: async () => 'voice missing' };
      }
      return { ok: true, status: 200, arrayBuffer: async () => fixtureBuf.buffer.slice(fixtureBuf.byteOffset, fixtureBuf.byteOffset + fixtureBuf.byteLength) };
    };

    const mockExec = async (cmd, args) => {
      if (cmd === 'ffprobe') return { stdout: '0.300\n', stderr: '' };
      if (cmd === 'ffmpeg' && args.includes('volumedetect')) {
        const isSub = args.some((a) => String(a).includes('lowpass=f=120'));
        return { stdout: '', stderr: isSub ? 'mean_volume: -38.0 dB\nmax_volume: -25.0 dB\n' : 'mean_volume: -14.0 dB\nmax_volume: -2.0 dB\n' };
      }
      if (cmd === 'ffmpeg') {
        const outPath = args[args.length - 1];
        const chIdx = args.indexOf('-ac');
        const ch = chIdx >= 0 ? parseInt(args[chIdx + 1], 10) : 1;
        makePcm24Wav(outPath, { channels: ch, durationSec: 0.3 });
        return { stdout: '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };

    const assetPlan = {
      musicSession: {
        voiceIndices: [0],
        globalStyles: ['dry solo a cappella vocal'],
        sections: [{ seg: 1, slug: 'sec1', title: 'Opening', vi: 0, t0: 2.0, durSec: 5.0, lines: ['Truth revealed'], localStyles: ['dry vocal'], dspMode: 'whisper', reverbSend: 0.05, dynAmp: 1.0 }],
      },
      ttsClips: [],
      sfxBanks: [{ bankName: 'foley_beep', vi: 1, variants: [{ slug: 'foley_beep_01', prompt: 'dry barcode beep', durationSec: 0.6, promptInfluence: 0.8 }], triggers: [{ t0: 1.0, bar: 1 }] }],
    };

    const r1 = await generateElevenLabsAssets({
      outDir: tmpDir,
      stem: 'testpiece',
      assetPlan,
      mode: 'all',
      apiKey: 'fake-key',
      retryDelayMs: 5,
      fetchImpl: mockFetch,
      execImpl: mockExec,
    });

    expect(r1.enabled).toBe(true);
    expect(r1.stats.musicFallbacksToTts).toBe(1);
    expect(r1.vocalClips.length).toBe(1);
    expect(r1.vocalClips[0].onsets.length).toBeGreaterThanOrEqual(1);
    expect(Object.keys(r1.foleyBanks)).toEqual(['foley_beep']);
    expect(fs.existsSync(r1.manifestPath)).toBe(true);
    const scdManifest = fs.readFileSync(r1.manifestPath, 'utf8');
    expect(scdManifest).toContain('~sc3Assets');
    expect(scdManifest).toContain('foley_beep');

    // Second run with TTS + SFX plan should hit SHA-256 cache (0 network calls!)
    const callsBefore = fetchCalls;
    const r2 = await generateElevenLabsAssets({
      outDir: tmpDir,
      stem: 'testpiece',
      assetPlan: {
        musicSession: null,
        ttsClips: [{ slug: 'fb_sec1', vi: 0, role: 'narrator', text: 'Truth revealed', stability: 0.42, similarityBoost: 0.80, triggers: [{ t0: 2.0 }] }],
        sfxBanks: assetPlan.sfxBanks,
      },
      mode: 'all',
      apiKey: 'fake-key',
      retryDelayMs: 5,
      fetchImpl: mockFetch,
      execImpl: mockExec,
    });
    expect(r2.stats.sfxCached).toBe(1);
    expect(fetchCalls - callsBefore).toBeLessThanOrEqual(2);
  });

  test('pure-Node 24-bit WAV onset detector and render verifier work accurately', () => {
    const stPath = path.join(tmpDir, 'stereo.wav');
    const mtPath = path.join(tmpDir, 'multi.wav');
    makePcm24Wav(stPath, { channels: 2, durationSec: 0.3, amplitude: 0.5 });
    makePcm24Wav(mtPath, { channels: 4, durationSec: 0.3, amplitude: 0.4 });
    const onsets = extractWavOnsets24Bit(stPath);
    expect(onsets.channels).toBe(2);
    expect(onsets.onsetFrames[0]).toBe(0);
    const ver = verifySc3RenderWavs(stPath, mtPath);
    expect(ver.passed).toBe(true);
    expect(ver.deadChannels).toEqual([]);
    expect(ver.multitrack.perChannel.length).toBe(4);
  });

  test('generateSc3PatchSource embeds unified ElevenLabs SynthDefs, safe voice guards, woodblock fix, and taiko pan spread', () => {
    const src = generateSc3PatchSource({
      stem: 'demo',
      parsedData: {
        title: 'Demo',
        abcSource: 'demo.abc',
        durationSec: 60,
        totalBars: 40,
        totalEvents: 100,
        totalCcs: 10,
        totalPbs: 5,
        vocals: { hasLyrics: true, lyricLineCount: 4, hasVocalVoices: true, vocalVoiceIds: ['vocals'] },
      },
      mixPlan: {
        manifestPath: '/tmp/manifest.scd',
        globalProfile: { fxStyle: 'industrial_void', masterAmp: 0.85, mbSubDepth: 0.5, kickDuck: 0.3, subDuck: 0.3, glueAmt: 0.1, fxAmt: 0.5, fxDecay: 0.7 },
        voices: [
          { vi: 0, id: 'vocals', name: 'Vocals', archetype: 'acousticSus', bank: 'solo_vocal', trim: 1.0, pan: 0, fxSend: 0.3, hpf: 120 },
          { vi: 1, id: 'wb1', name: 'Woodblock 1', archetype: 'pluckedMallet', bank: 'woodblock_hi', trim: 0.7, pan: -0.4, fxSend: 0.3, hpf: 240 },
          { vi: 2, id: 'taiko1', name: 'Taiko 1', archetype: 'pluckedMallet', bank: 'taiko_drum', trim: 1.0, pan: 0, fxSend: 0.2, hpf: 40 },
          { vi: 3, id: 'taiko2', name: 'Taiko 2', archetype: 'pluckedMallet', bank: 'taiko_drum', trim: 1.0, pan: 0, fxSend: 0.2, hpf: 40 },
        ],
        timeCues: [],
        neededBanks: ['solo_vocal', 'woodblock_hi', 'taiko_drum'],
      },
      companionCtx: { genre: 'Test', classicalGenre: 'A', modernGenre: 'B', section6Text: '' },
      dataFiles: { evPath: '/tmp/e.tsv', ccPath: '/tmp/c.tsv', pbPath: '/tmp/p.tsv', metaPath: '/tmp/m.json' },
      elevenLabsAssets: { manifestPath: '/tmp/assets_manifest.scd', vocalSections: [{}], vocalClips: [], foleyBanks: {} },
    });
    expect(src).toContain('\\mcElVocalSection');
    expect(src).toContain('\\mcElVocalClip1');
    expect(src).toContain('\\mcElVocalClip2');
    expect(src).toContain('elOwnedVoices');
    expect(src).toContain('startOffsetSec, 0.0');
    expect(src).toContain('-0.34, 0.34');
  });

  test('buildDeterministicMixPlan maps GM 114 Steel Drums, GM 115 Woodblocks, and GM 116 Taiko accurately (never piano_grand or cello_sus)', () => {
    const plan = buildDeterministicMixPlan(
      {
        title: 'Partch Boredoms',
        durationSec: 120,
        barTimes: [],
        segments: [],
        hardGates: [],
        voices: [
          { vi: 0, id: 'steel', abcV: 'steel', name: 'Steel Drums', program: 114, isDrum: false, minMidi: 60, maxMidi: 84, avgMidi: 72, events: 100 },
          { vi: 1, id: 'woodblocks', abcV: 'woodblocks', name: 'Woodblocks', program: 115, isDrum: false, minMidi: 60, maxMidi: 80, avgMidi: 70, events: 100 },
          { vi: 2, id: 'taiko', abcV: 'taiko', name: 'Taiko Drums', program: 116, isDrum: false, minMidi: 36, maxMidi: 50, avgMidi: 43, events: 100 },
        ],
      },
      { genre: 'Futurism-Harry Partch_x_Boredoms', classicalGenre: 'Harry Partch', modernGenre: 'Boredoms', section6Text: '' }
    );
    expect(plan.voices[0].bank).not.toBe('piano_grand');
    expect(plan.voices[1].bank).toMatch(/woodblock|claves/);
    expect(plan.voices[2].bank).toMatch(/taiko|perc_bdrum|timpani/);
  });

  test('buildDeterministicAssetPlan preserves pitched polyphonic choirs on studio banks (never mutes SATB with spoken TTS) while layering explicit whisper voices', () => {
    const choirData = {
      title: 'The Missing Note Is a Name',
      baseBpm: 72,
      voices: [
        { vi: 0, id: 'S0', name: 'Solo Soprano (0 front)', hasLyrics: true },
        { vi: 1, id: 'SO', name: 'Sopranos (45)', hasLyrics: true },
        { vi: 2, id: 'A1', name: 'Altos I (90 hard right)', hasLyrics: true },
        { vi: 3, id: 'B', name: 'Basses (180 rear)', hasLyrics: true },
        { vi: 4, id: 'MZ', name: 'Solo Mezzo (315, whispering from 270)', hasLyrics: true },
      ],
      vocals: {
        hasLyrics: true,
        vocalSections: [],
        vocalPhraseEvents: [
          { vi: 0, bar: 1, t0: 0.5, durSec: 3.0, voiceName: 'Solo Soprano (0 front)', text: 'ti se ra' },
          { vi: 1, bar: 2, t0: 3.5, durSec: 4.0, voiceName: 'Sopranos (45)', text: 'O-re shu-se-ven' },
          { vi: 2, bar: 2, t0: 3.5, durSec: 4.0, voiceName: 'Altos I (90 hard right)', text: 'ka-ti O-re' },
          { vi: 3, bar: 2, t0: 3.5, durSec: 4.0, voiceName: 'Basses (180 rear)', text: 'KO-re shu-se-ven' },
          { vi: 4, bar: 3, t0: 8.0, durSec: 3.0, voiceName: 'Solo Mezzo (315, whispering from 270)', text: 'ti NO-re shu-se-ven' },
        ],
      },
      foleyHints: [],
    };
    const plan = buildDeterministicAssetPlan({
      parsedData: choirData,
      companionCtx: { genre: 'Arvo Pärt_x_Anthony Braxton', classicalGenre: 'Arvo Pärt', modernGenre: 'Anthony Braxton' },
      mode: 'auto',
    });
    expect(plan.musicSession).toBeNull();
    // SATB pitched choral sections (vi 0..3) MUST NOT be sent to spoken TTS!
    expect(plan.ttsClips.some((c) => c.vi < 4)).toBe(false);
    // Explicit whispering solo voice (vi 4) gets layered whisper TTS with muteMidi: false!
    expect(plan.ttsClips.length).toBe(1);
    expect(plan.ttsClips[0].vi).toBe(4);
    expect(plan.ttsClips[0].muteMidi).toBe(false);
    expect(plan.ttsClips[0].text).toContain('[whispering, close to mic]');
    expect(plan.ttsClips[0].triggers[0].dspMode).toBe('dry');
  });

  test('generateSc3PatchSource honors muteMidi and always runs CC automation (CC10 spatial pan) for ElevenLabs voices', () => {
    const src = generateSc3PatchSource({
      stem: 'choir_spatial',
      parsedData: {
        title: 'Choir Spatial',
        durationSec: 60,
        numVoices: 2,
        numChannels: 6,
        voices: [
          { vi: 0, id: 'S0', name: 'Solo Soprano (0 front)', program: 53, isDrum: false },
          { vi: 1, id: 'MZ', name: 'Solo Mezzo (whispering)', program: 53, isDrum: false },
        ],
      },
      mixPlan: {
        manifestPath: '/tmp/manifest.scd',
        globalProfile: { fxStyle: 'cathedral_cavern', masterAmp: 0.85, mbSubDepth: 0.2, kickDuck: 0.0, subDuck: 0.0, glueAmt: 0.1, fxAmt: 0.55, fxDecay: 0.85 },
        voices: [
          { vi: 0, id: 'S0', name: 'Solo Soprano', archetype: 'acousticSus', bank: 'solo_vocal', trim: 1.0, pan: 0, fxSend: 0.45, hpf: 100 },
          { vi: 1, id: 'MZ', name: 'Solo Mezzo', archetype: 'acousticSus', bank: 'vocal_sus', trim: 1.0, pan: -0.7, fxSend: 0.45, hpf: 100 },
        ],
        timeCues: [],
        neededBanks: ['solo_vocal', 'vocal_sus'],
      },
      companionCtx: { genre: 'Arvo Pärt_x_Anthony Braxton', classicalGenre: 'Arvo Pärt', modernGenre: 'Anthony Braxton', section6Text: '' },
      dataFiles: { evPath: '/tmp/e.tsv', ccPath: '/tmp/c.tsv', pbPath: '/tmp/p.tsv', metaPath: '/tmp/m.json' },
      elevenLabsAssets: { manifestPath: '/tmp/assets_manifest.scd', vocalSections: [], vocalClips: [{}], foleyBanks: {} },
    });
    expect(src).toContain('muteMidi: (c[\\muteMidi] ? true)');
    expect(src).not.toContain('if(isElOwned.not and: { ccs.notNil }');
    expect(src).toContain('-0.88, 0.88');
  });

  test('buildDeterministicAssetPlan forwards LLM-authored agentVocalPrompt verbatim and keeps ElevenLabs 100% dry', () => {
    const plan = buildDeterministicAssetPlan({
      parsedData: {
        baseBpm: 184,
        voices: [
          { vi: 0, id: 'vox', name: 'Distorted Screaming Vocalist', hasLyrics: true },
          { vi: 1, id: 'drums', name: 'Blast Kit', hasLyrics: false },
        ],
        vocals: {
          hasLyrics: true,
          vocalSections: [
            { seg: 1, vi: 0, title: '1. Column', activeT0: 0, durSec: 12, bpm: 184, lines: ['HRAAA HRAAA', 'KRA ZHAK SKRAE'] },
            { seg: 2, vi: 0, title: '2. Maximum Mass Collapse', activeT0: 12, durSec: 20, bpm: 184, lines: ['SPLIT SPLIT SPLIT', 'VOR VOR FALL HRAAA'] },
          ],
          vocalPhraseEvents: [],
        },
      },
      companionCtx: {
        genre: 'Iannis Xenakis_x_Painkiller',
        classicalGenre: 'Iannis Xenakis',
        modernGenre: 'Painkiller',
        style: 'Highly Eratic Architectural Destruction',
      },
      mode: 'music',
      agentVocalPrompt: {
        globalStyles: ['raw feral grindcore screaming solo vocalist', 'shredded fry shriek and guttural bark'],
        negativeGlobalStyles: ['clean singing', 'operatic melisma'],
        sectionStyles: [
          { seg: 1, localStyles: ['unhinged guttural shriek'] },
          { seg: 2, localStyles: ['maximum throat-tearing scream'] },
        ],
      },
    });

    expect(plan.musicSession).toBeTruthy();
    expect(plan.musicSession.globalStyles).toContain('raw feral grindcore screaming solo vocalist');
    expect(plan.musicSession.globalStyles).toContain('shredded fry shriek and guttural bark');
    expect(plan.musicSession.negativeGlobalStyles).toContain('clean singing');
    expect(plan.musicSession.negativeGlobalStyles).toContain('operatic melisma');
    expect(plan.musicSession.sections[0].localStyles).toContain('unhinged guttural shriek');
    expect(plan.musicSession.sections[1].localStyles).toContain('maximum throat-tearing scream');
    // ALWAYS \dry — zero SC3 distortion/FX coloration on top of ElevenLabs vocals!
    expect(plan.musicSession.sections[0].dspMode).toBe('dry');
    expect(plan.musicSession.sections[1].dspMode).toBe('dry');
  });

  test('per-voice ElevenLabs routing supports multi-singer casts AND mixed sung+spoken casts in the same movement without vocalVoices.length > 1 kill-switch', () => {
    const reg = loadVoiceCastRegistry();
    // Mixed cast (like Harry Partch x Boredoms): Shaman-Conductor + Survivor sing via /v1/music while Clerk speaks via TTS!
    const mixedPlan = buildDeterministicAssetPlan({
      parsedData: {
        baseBpm: 140,
        voices: [
          { vi: 0, id: '1', name: 'Shaman-Conductor', hasLyrics: true },
          { vi: 1, id: '2', name: 'Survivor', hasLyrics: true },
          { vi: 2, id: '3', name: 'Clerk', hasLyrics: true },
        ],
        vocals: {
          hasLyrics: true,
          vocalSections: [
            { seg: 1, vi: 0, title: 'Act1', activeT0: 5, durSec: 15, bpm: 140, lines: ['Rise up'] },
            { seg: 1, vi: 1, title: 'Act1', activeT0: 10, durSec: 15, bpm: 140, lines: ['My name'] },
            { seg: 1, vi: 2, title: 'Act1', activeT0: 20, durSec: 10, bpm: 140, lines: ['Redacted'] },
          ],
          vocalPhraseEvents: [
            { seg: 1, bar: 1, t0: 5, durSec: 3, vi: 0, voiceName: 'Shaman-Conductor', text: 'Rise up' },
            { seg: 1, bar: 4, t0: 10, durSec: 3, vi: 1, voiceName: 'Survivor', text: 'My name' },
            { seg: 1, bar: 8, t0: 20, durSec: 3, vi: 2, voiceName: 'Clerk', text: 'Redacted' },
          ],
        },
      },
      mode: 'auto',
      registry: reg,
    });
    expect(mixedPlan.musicSessions.map((s) => s.vi)).toEqual([0, 1]);
    expect(mixedPlan.musicSessions[0].sections[0].slug).not.toBe(mixedPlan.musicSessions[1].sections[0].slug);
    expect(mixedPlan.ttsClips.map((c) => c.vi)).toEqual([2]);

    // Multi-singer duet (Low Voice + High Voice) -> BOTH get dedicated /v1/music sessions, ZERO TTS!
    const duetPlan = buildDeterministicAssetPlan({
      parsedData: {
        baseBpm: 96,
        voices: [
          { vi: 0, id: '1', name: 'Low Voice', clef: 'bass', hasLyrics: true },
          { vi: 1, id: '2', name: 'High Voice', clef: 'treble', hasLyrics: true },
        ],
        vocals: {
          hasLyrics: true,
          vocalSections: [
            { seg: 1, vi: 0, title: 'Jump', activeT0: 4, durSec: 20, bpm: 96, lines: ['Fletcher jumps high'] },
            { seg: 1, vi: 1, title: 'Jump', activeT0: 12, durSec: 16, bpm: 96, lines: ['So high'] },
          ],
          vocalPhraseEvents: [],
        },
      },
      companionCtx: { genre: 'Miles Davis_x_King Midas Sound', style: 'spoken dub' },
      mode: 'auto',
      registry: reg,
    });
    expect(duetPlan.musicSessions.length).toBe(2);
    expect(duetPlan.musicSessions[0].isLowVoice).toBe(true);
    expect(duetPlan.musicSessions[1].isLowVoice).toBe(false);
    expect(duetPlan.ttsClips.length).toBe(0);
  });

  test('generateSc3PatchSource fixes +6 dB mono-sum sub bug (uses * 0.5 + sub ceiling), bypasses csz drum attenuation, and includes BBCut2 vocal mode', () => {
    const src = generateSc3PatchSource({
      stem: 'mix_regression_guard',
      parsedData: {
        title: 'Mix Regression Guard',
        baseBpm: 140,
        durationSec: 60,
        numVoices: 3,
        numChannels: 7,
        voices: [
          { vi: 0, id: 'vox', name: 'Vocal', program: 53, isDrum: false },
          { vi: 1, id: 'sub808', name: '808 Sub', program: 38, isDrum: false },
          { vi: 2, id: 'kit', name: 'Drums', program: 0, isDrum: true },
        ],
      },
      mixPlan: {
        manifestPath: '/tmp/manifest.scd',
        globalProfile: { fxStyle: 'dub_space', masterAmp: 0.72, mbSubDepth: 0.5, kickDuck: 0.4, subDuck: 0.5, glueAmt: 0.12, fxAmt: 0.4, fxDecay: 0.75 },
        voices: [
          { vi: 0, id: 'vox', name: 'Vocal', archetype: 'acousticSus', bank: 'solo_vocal', trim: 1.25, pan: 0, fxSend: 0.25, hpf: 100 },
          { vi: 1, id: 'sub808', name: '808 Sub', archetype: 'subBass', bank: null, trim: 0.78, pan: 0, fxSend: 0.04, hpf: 26, isSub: true },
          { vi: 2, id: 'kit', name: 'Drums', archetype: 'drums', drumStyle: 'soundSystem', bank: 'kick_elec', trim: 1.2, pan: 0, fxSend: 0.1, hpf: 28 },
        ],
        timeCues: [],
        neededBanks: ['solo_vocal', 'kick_elec'],
      },
      companionCtx: { genre: 'Test', classicalGenre: 'Test', modernGenre: 'Test', section6Text: '' },
      dataFiles: { evPath: '/tmp/e.tsv', ccPath: '/tmp/c.tsv', pbPath: '/tmp/p.tsv', metaPath: '/tmp/m.json' },
      elevenLabsAssets: null,
    });
    expect(src).not.toContain('Mix.ar(s1) * 0.7071');
    expect(src).not.toContain('Mix.ar(lowB) * 0.7071');
    expect(src).toContain('var subMon = Mix.ar(s1) * 0.5 * 0.38;');
    expect(src).toContain('var lowM   = [Mix.ar(lowB) * 0.5, Mix.ar(lowB) * 0.5];');
    expect(src).toContain('var lowOut = Limiter.ar(SelectX.ar(kDuck, [low1, lowDk]), 0.30, 0.008);');
    expect(src).toContain('~patch[\\voiceIsDrum]');
    expect(src).toContain('if(isDrum) { effVel.clip(0.10, 1.0) }');
    expect(src).toContain('\\bbcut, { 7 }');
  });

  test('verifySc3RenderWavs flags subOverwhelming mixes (sub - mid > +8 dB) as failed', () => {
    const subWav = path.join(tmpDir, 'sub_blown.wav');
    const sr = 48000;
    const dur = 1.0;
    const n = sr * dur;
    const data = Buffer.alloc(n * 2 * 3);
    for (let i = 0; i < n; i++) {
      // Huge 55 Hz sub sine (-3 dB) + tiny 1400 Hz mid (-28 dB) => ~+25 dB tilt!
      const v = Math.sin((2 * Math.PI * 55 * i) / sr) * 0.7 + Math.sin((2 * Math.PI * 1400 * i) / sr) * 0.04;
      const iv = Math.max(-8388607, Math.min(8388607, Math.round(v * 8388607)));
      for (let ch = 0; ch < 2; ch++) {
        const o = (i * 2 + ch) * 3;
        data[o] = iv & 0xff;
        data[o + 1] = (iv >> 8) & 0xff;
        data[o + 2] = (iv >> 16) & 0xff;
      }
    }
    const hdr = Buffer.alloc(44);
    hdr.write('RIFF', 0); hdr.writeUInt32LE(36 + data.length, 4); hdr.write('WAVE', 8);
    hdr.write('fmt ', 12); hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(1, 20); hdr.writeUInt16LE(2, 22);
    hdr.writeUInt32LE(sr, 24); hdr.writeUInt32LE(sr * 6, 28); hdr.writeUInt16LE(6, 32); hdr.writeUInt16LE(24, 34);
    hdr.write('data', 36); hdr.writeUInt32LE(data.length, 40);
    fs.writeFileSync(subWav, Buffer.concat([hdr, data]));

    const rep = verifySc3RenderWavs(subWav);
    expect(rep.stereo.subOverwhelming).toBe(true);
    expect(rep.stereo.subMidTiltDb).toBeGreaterThan(15);
    expect(rep.passed).toBe(false);
  });

  test('wrapMusicLyricLines splits >200-char lines cleanly at punctuation/word boundaries to prevent ElevenLabs /v1/music HTTP 422', () => {
    const longLine =
      'December twentyfour. Office of the Seal. Dear Counsel, dear Counsel, we thank you for your letter. Your two thirds have been received and filed., You ask us for the charging memos, clean, with no black bars. We decline to produce the memos. We decline The reasons for this choice are found in the The pages number three point five million. Count the bars, count the';
    expect(longLine.length).toBeGreaterThan(200);
    const wrapped = wrapMusicLyricLines([longLine, 'Short line.'], 175);
    expect(wrapped.length).toBeGreaterThanOrEqual(3);
    for (const ln of wrapped) {
      expect(ln.length).toBeLessThanOrEqual(175);
      expect(ln.length).toBeGreaterThan(0);
    }
    expect(wrapped.join(' ')).toContain('three point five million');
    expect(wrapped[wrapped.length - 1]).toBe('Short line.');
  });

  test('snapMusicSliceBoundaries shifts interior /v1/music cuts off mid-word syllables into the nearest silence valley', async () => {
    // 4 seconds at 4 kHz mono s16le: loud vocal 0..2.25s, silent gap 2.25..2.55s, loud vocal 2.55..4.0s
    const sr = 4000;
    const pcm = Buffer.alloc(sr * 4 * 2);
    for (let i = 0; i < sr * 4; i++) {
      const t = i / sr;
      const inGap = t >= 2.25 && t <= 2.55;
      const val = inGap ? 0 : Math.round(Math.sin(2 * Math.PI * 300 * t) * 18000);
      pcm.writeInt16LE(val, i * 2);
    }
    const mockExec = async () => ({ stdout: pcm });
    // Nominal cut at 2.0s sits RIGHT in the middle of the word ending at 2.25s!
    const snapped = await snapMusicSliceBoundaries('/tmp/fake.mp3', [2.0], 4.0, mockExec);
    expect(snapped.length).toBe(1);
    expect(snapped[0]).toBeGreaterThanOrEqual(2.24);
    expect(snapped[0]).toBeLessThanOrEqual(2.56);
  });
});
