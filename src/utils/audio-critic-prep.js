/**
 * Audio preparation, companion context discovery, and deterministic DSP telemetry
 * for the MEDIOCRE Audio Critic (`agy` Gemini 4 Neon high-effort multimodal listener).
 *
 * Accepts an audio file (`.wav`, `.mp3`, `.flac`, `.ogg`, `.m4a`, `.aiff`), an `.abc` score,
 * or a `.mid` file:
 *   - For `.abc`, auto-detects any existing rendered SC3 stereo/master WAV/MP3 sibling first
 *     (so the critic hears the REAL SuperCollider audio when present), or falls back to
 *     fast `abc2midi-llm` + TiMidity/FluidSynth rendering.
 *   - Computes ground-truth DSP measurements via `ffprobe`/`ffmpeg` (duration, integrated LUFS,
 *     true peak, LRA, mean/max dB, silence gaps >= 3s, and per-minute RMS trajectory).
 *   - Transcodes & chunks into compact 112 kbps / 44.1 kHz stereo MP3 files (default 240s per chunk,
 *     ~3.3 MB each) in an isolated temp dir so `agy`'s native `read_file` audio ingestion stays fast,
 *     exact in timestamps, and well within multimodal payload limits.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { execa } from 'execa';
import { getAbc2midiBinary } from './llm-client.js';
import { useFluidSynthPlayback } from './feature-flags.js';

export const AUDIO_EXTENSIONS = new Set(['.wav', '.mp3', '.flac', '.ogg', '.m4a', '.aiff', '.aif']);
export const DEFAULT_CHUNK_SECONDS = 240; // 4-minute chunks (~3.3 MB @ 112 kbps stereo)

export function formatMmSs(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

export function formatFileStamp(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}m${String(r).padStart(2, '0')}s`;
}

/**
 * Strip common render suffixes (`-stereo-24bit-48kHz`, `-master-m8lufs...`, `_1`, etc.)
 * to locate companion `.abc`, `.md`, `_description.json`, and `-sc3.log` files.
 */
export function deriveBaseStem(filePath) {
  const ext = path.extname(filePath);
  const raw = path.basename(filePath, ext);
  return raw
    .replace(/-master-.*$/i, '')
    .replace(/-stereo-(?:\d+bit|32f)-[\d.]+kHz$/i, '')
    .replace(/-multitrack-\d+ch-(?:\d+bit|32f)-[\d.]+kHz$/i, '')
    .replace(/-sc3$/i, '');
}

/**
 * Auto-discover existing rendered audio for an `.abc` file (preferring real SC3 WAVs over MP3s).
 */
export function findExistingAudioForAbc(abcPath) {
  const dir = path.dirname(path.resolve(abcPath));
  const stem = path.basename(abcPath, '.abc');
  const candidates = [
    path.join(dir, `${stem}-stereo-24bit-48kHz.wav`),
    path.join(dir, `${stem}-stereo-32f-48kHz.wav`),
    path.join(dir, `${stem}.wav`),
    path.join(dir, `${stem}.mp3`),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  // Check mastered / versioned WAV siblings matching stem prefix
  try {
    const entries = fs.readdirSync(dir);
    const wavMatch = entries.find(
      f => f.startsWith(stem) && /-stereo-.*\.wav$/i.test(f)
    ) || entries.find(
      f => f.startsWith(stem) && /\.wav$/i.test(f) && !/multitrack|delta/i.test(f)
    );
    if (wavMatch) return path.join(dir, wavMatch);
  } catch { /* ignore */ }
  return null;
}

/**
 * Discover companion score/context files (`.abc`, `.md`, `_description.json`, `-sc3.log`,
 * `_bespoke_manifest.json`) in the same or parent directory of the audio/score file.
 */
export function discoverCompanionFiles(inputPath, explicitAbcPath = null) {
  const absInput = path.resolve(inputPath);
  const dir = path.dirname(absInput);
  const parentDir = path.dirname(dir);
  const baseStem = deriveBaseStem(absInput);
  const noVerStem = baseStem.replace(/_\d+$/, '');
  const stems = [...new Set([baseStem, noVerStem])];
  const searchDirs = [...new Set([dir, parentDir])];

  const findFirst = (suffixes) => {
    for (const d of searchDirs) {
      for (const s of stems) {
        for (const suf of suffixes) {
          const cand = path.join(d, `${s}${suf}`);
          if (fs.existsSync(cand)) return cand;
        }
      }
    }
    return null;
  };

  const abcPath = explicitAbcPath
    ? path.resolve(explicitAbcPath)
    : (absInput.toLowerCase().endsWith('.abc') ? absInput : findFirst(['.abc']));

  const mdPath = findFirst(['.md']);
  const descPath = findFirst(['_description.json']);
  const sc3LogPath = findFirst(['-sc3.log']);
  const bespokeManifestPath = findFirst(['_bespoke_manifest.json']);

  let abcText = null;
  let mdText = null;
  let description = null;
  let sc3LogSummary = null;
  let bespokeSummary = null;

  if (abcPath && fs.existsSync(abcPath)) {
    try { abcText = fs.readFileSync(abcPath, 'utf8'); } catch { /* ignore */ }
  }
  if (mdPath && fs.existsSync(mdPath)) {
    try { mdText = fs.readFileSync(mdPath, 'utf8'); } catch { /* ignore */ }
  }
  if (descPath && fs.existsSync(descPath)) {
    try { description = JSON.parse(fs.readFileSync(descPath, 'utf8')); } catch { /* ignore */ }
  }
  if (sc3LogPath && fs.existsSync(sc3LogPath)) {
    try {
      const txt = fs.readFileSync(sc3LogPath, 'utf8');
      const lines = txt.split('\n');
      const errorLines = lines.filter(l => l.includes('ERROR:'));
      const warnLines = lines.filter(l => /WARNING:|FAILURE|late/i.test(l));
      sc3LogSummary = {
        path: sc3LogPath,
        playbackComplete: txt.includes('PLAYBACK COMPLETE'),
        errorCount: errorLines.length,
        errorSample: errorLines.slice(0, 8),
        warningCount: warnLines.length,
      };
    } catch { /* ignore */ }
  }
  if (bespokeManifestPath && fs.existsSync(bespokeManifestPath)) {
    try {
      const bm = JSON.parse(fs.readFileSync(bespokeManifestPath, 'utf8'));
      bespokeSummary = {
        customVoices: (bm.customVoiceDefs || []).map(v => ({
          name: v.defName || v.name,
          voice: v.voiceName || v.voice,
          role: v.description || v.purpose || '',
        })),
        customFx: (bm.customFxChains || []).map(f => ({
          name: f.defName || f.id,
          role: f.description || f.purpose || '',
        })),
        automationRampCount: (bm.automationRamps || []).length,
        conductorSummary: bm.conductorSummary || null,
      };
    } catch { /* ignore */ }
  }

  return {
    baseStem,
    abcPath,
    mdPath,
    descPath,
    sc3LogPath,
    bespokeManifestPath,
    abcText,
    mdText,
    description,
    sc3LogSummary,
    bespokeSummary,
  };
}

/**
 * Extract compact score metadata from ABC headers (title, composer, voices, tempo, directives, lyrics).
 */
export function summarizeAbcContext(abcText) {
  if (!abcText) return null;
  const lines = abcText.split(/\r?\n/);
  const title = (lines.find(l => /^T:/.test(l)) || '').replace(/^T:\s*/, '').trim();
  const composer = (lines.find(l => /^C:/.test(l)) || '').replace(/^C:\s*/, '').trim();
  const meter = (lines.find(l => /^M:/.test(l)) || '').replace(/^M:\s*/, '').trim();
  const tempo = (lines.find(l => /^Q:/.test(l)) || '').replace(/^Q:\s*/, '').trim();
  const key = (lines.find(l => /^K:/.test(l)) || '').replace(/^K:\s*/, '').trim();
  const voiceHeaderSet = new Map();
  for (const l of lines) {
    const m = l.match(/^V:(\S+)\s*(.*)$/);
    if (m && !voiceHeaderSet.has(m[1])) {
      voiceHeaderSet.set(m[1], m[2].trim());
    }
  }
  const lyricLines = lines
    .filter(l => /^w:/.test(l))
    .map(l => l.replace(/^w:\s*/, '').trim())
    .filter(Boolean);
  const sectionComments = lines
    .filter(l => /^%\s*(?:===|---|\b(?:Seg|Section|Part|Movement|Bar|Mvt)\b)/i.test(l))
    .map(l => l.replace(/^%\s*/, '').trim())
    .slice(0, 40);
  const inlineDirectives = [...new Set(
    (abcText.match(/"\^[^"]{2,80}"/g) || []).map(s => s.slice(2, -1))
  )].slice(0, 40);

  return {
    title,
    composer,
    meter,
    tempo,
    key,
    voices: [...voiceHeaderSet.entries()].map(([id, spec]) => ({ id, spec })),
    lyricLineCount: lyricLines.length,
    lyricSample: lyricLines.slice(0, 20),
    sectionComments,
    inlineDirectives,
  };
}

/**
 * Compile an `.abc` to `.mid` (via configured abc2midi-llm binary) and render quick audition audio
 * via TiMidity (or FluidSynth if enabled) into `workDir`.
 */
export async function renderFastAuditionWav({ abcPath, midiPath, workDir }) {
  let targetMidi = midiPath ? path.resolve(midiPath) : null;
  if (!targetMidi) {
    if (!abcPath) throw new Error('renderFastAuditionWav requires abcPath or midiPath');
    const stem = path.basename(abcPath, '.abc');
    targetMidi = path.join(workDir, `${stem}.mid`);
    const abc2midiBin = getAbc2midiBinary();
    await execa(abc2midiBin, [path.resolve(abcPath), '-o', targetMidi], { reject: true });
    if (!fs.existsSync(targetMidi) || fs.statSync(targetMidi).size === 0) {
      throw new Error(`${abc2midiBin} produced an empty MIDI file for ${path.basename(abcPath)}`);
    }
  }

  const outWav = path.join(workDir, `${path.basename(targetMidi, '.mid')}-audition.wav`);
  if (useFluidSynthPlayback()) {
    const sfCandidates = [
      '/usr/share/soundfonts/FluidR3_GM.sf2',
      '/usr/share/sounds/sf2/FluidR3_GM.sf2',
      '/usr/share/sounds/sf2/GeneralUser_GS.sf2',
    ];
    const sf = sfCandidates.find(p => fs.existsSync(p));
    if (sf) {
      await execa('fluidsynth', ['-ni', '-F', outWav, '-r', '44100', sf, targetMidi], { reject: true });
      return { wavPath: outWav, sourceKind: 'fluidsynth-audition' };
    }
  }

  const timidityBin = process.env.TIMIDITY_BIN || 'timidity';
  const baseNoExt = (abcPath || targetMidi).replace(/\.(abc|mid)$/i, '');
  const cfgPath = `${baseNoExt}.timidity.cfg`;
  const timidityArgs = [
    ...(fs.existsSync(cfgPath) ? ['-c', cfgPath] : []),
    targetMidi,
    '-Ow',
    '-o', outWav,
    '-s', '44100',
  ];
  await execa(timidityBin, timidityArgs, { reject: true });
  return { wavPath: outWav, sourceKind: 'timidity-audition' };
}

/**
 * Compute deterministic DSP ground-truth metrics via `ffprobe` and `ffmpeg`
 * (duration, sample rate, channels, mean/max dB, integrated LUFS, true peak, LRA,
 * silence intervals >= 3.0s below -50 dB, and per-30s RMS profile).
 */
export async function measureAudioDspMetrics(audioPath) {
  const abs = path.resolve(audioPath);
  const { stdout: probeOut } = await execa('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration,bit_rate:stream=sample_rate,channels,codec_name',
    '-of', 'json',
    abs,
  ]);
  const probe = JSON.parse(probeOut);
  const durationSec = Number(probe?.format?.duration) || 0;
  const stream = (probe?.streams || []).find(s => s.sample_rate) || {};

  // Single fast ffmpeg pass for volumedetect + silencedetect + ebur128
  const { stderr: afOut } = await execa('ffmpeg', [
    '-hide_banner',
    '-nostats',
    '-i', abs,
    '-af', 'volumedetect,silencedetect=noise=-50dB:d=3.0,ebur128=peak=true',
    '-f', 'null',
    '-',
  ], { reject: false });

  const numMatch = (re) => {
    const m = afOut.match(re);
    return m ? parseFloat(m[1]) : null;
  };
  const meanDb = numMatch(/mean_volume:\s*([-0-9.]+)\s*dB/);
  const maxDb = numMatch(/max_volume:\s*([-0-9.]+)\s*dB/);
  // Summary block of ebur128 appears near the end of stderr
  const summaryIdx = afOut.lastIndexOf('Summary:');
  const summaryBlock = summaryIdx >= 0 ? afOut.slice(summaryIdx) : afOut;
  const lufsMatch = summaryBlock.match(/I:\s*([-0-9.]+)\s*LUFS/);
  const lraMatch = summaryBlock.match(/LRA:\s*([-0-9.]+)\s*LU/);
  const tpMatch = summaryBlock.match(/Peak:\s*([-0-9.]+)\s*dBFS/);

  const silences = [];
  let curStart = null;
  for (const line of afOut.split(/\r?\n/)) {
    const ms = line.match(/silence_start:\s*([0-9.]+)/);
    if (ms) curStart = parseFloat(ms[1]);
    const me = line.match(/silence_end:\s*([0-9.]+)\s*\|\s*silence_duration:\s*([0-9.]+)/);
    if (me) {
      const end = parseFloat(me[1]);
      const dur = parseFloat(me[2]);
      silences.push({
        startSec: Number((curStart ?? Math.max(0, end - dur)).toFixed(2)),
        endSec: Number(end.toFixed(2)),
        durationSec: Number(dur.toFixed(2)),
        window: `${formatMmSs(curStart ?? Math.max(0, end - dur))}–${formatMmSs(end)}`,
      });
      curStart = null;
    }
  }
  if (curStart !== null && durationSec - curStart >= 3.0) {
    silences.push({
      startSec: Number(curStart.toFixed(2)),
      endSec: Number(durationSec.toFixed(2)),
      durationSec: Number((durationSec - curStart).toFixed(2)),
      window: `${formatMmSs(curStart)}–${formatMmSs(durationSec)} (tail)`,
    });
  }

  return {
    durationSec: Number(durationSec.toFixed(2)),
    durationFormatted: formatMmSs(durationSec),
    sampleRate: Number(stream.sample_rate) || null,
    channels: Number(stream.channels) || null,
    codec: stream.codec_name || null,
    meanDb,
    maxDb,
    integratedLufs: lufsMatch ? parseFloat(lufsMatch[1]) : null,
    loudnessRangeLu: lraMatch ? parseFloat(lraMatch[1]) : null,
    truePeakDbfs: tpMatch ? parseFloat(tpMatch[1]) : null,
    silenceGapsOver3s: silences,
  };
}

/**
 * Prepare compact, timestamp-labeled stereo MP3 chunks ready for `agy` `read_file` ingestion.
 */
export async function prepareAudioChunksForAgy({
  audioPath,
  durationSec,
  workDir,
  chunkSec = DEFAULT_CHUNK_SECONDS,
  maxDb = null,
}) {
  const abs = path.resolve(audioPath);
  const total = Math.max(1, Number(durationSec) || 0);
  const step = Math.max(30, Number(chunkSec) || DEFAULT_CHUNK_SECONDS);
  const chunks = [];
  // Prevent ffmpeg MP3 hard-clipping if given an unmastered >0 dBFS float WAV
  const scaleArgs =
    Number.isFinite(maxDb) && maxDb > -0.2
      ? ['-af', `volume=-${(maxDb + 1.0).toFixed(2)}dB`]
      : [];

  if (total <= step + 20) {
    const outPath = path.join(workDir, `chunk_01_00m00s_to_${formatFileStamp(total)}.mp3`);
    await execa('ffmpeg', [
      '-y', '-v', 'error',
      '-i', abs,
      ...scaleArgs,
      '-ar', '44100', '-ac', '2',
      '-c:a', 'libmp3lame', '-b:a', '112k',
      outPath,
    ]);
    chunks.push({
      index: 1,
      path: outPath,
      startSec: 0,
      endSec: Number(total.toFixed(2)),
      label: `00:00–${formatMmSs(total)}`,
      bytes: fs.statSync(outPath).size,
    });
    return chunks;
  }

  let idx = 1;
  for (let start = 0; start < total - 1; start += step) {
    // Absorb short trailing tails (< 45s) into the current chunk to avoid tiny stub files
    const remaining = total - start;
    const end = remaining <= step + 45 ? total : start + step;
    const dur = end - start;
    if (dur < 1.5 && chunks.length > 0) break;
    const fname = `chunk_${String(idx).padStart(2, '0')}_${formatFileStamp(start)}_to_${formatFileStamp(end)}.mp3`;
    const outPath = path.join(workDir, fname);
    await execa('ffmpeg', [
      '-y', '-v', 'error',
      '-ss', String(start),
      '-t', String(dur),
      '-i', abs,
      ...scaleArgs,
      '-ar', '44100', '-ac', '2',
      '-c:a', 'libmp3lame', '-b:a', '112k',
      outPath,
    ]);
    chunks.push({
      index: idx,
      path: outPath,
      startSec: Number(start.toFixed(2)),
      endSec: Number(end.toFixed(2)),
      label: `${formatMmSs(start)}–${formatMmSs(end)}`,
      bytes: fs.statSync(outPath).size,
    });
    idx++;
    if (end >= total) break;
  }
  return chunks;
}

/**
 * Full input-to-staged-chunks preparation pipeline.
 * Returns `{ audioPath, sourceKind, dspMetrics, chunks, companions, abcSummary, workDir, cleanup }`.
 */
export async function prepareAudioCriticInput(inputPath, options = {}) {
  const absInput = path.resolve(inputPath);
  if (!fs.existsSync(absInput)) {
    throw new Error(`Input file not found: ${absInput}`);
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediocre-critic-'));
  const cleanup = () => {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ }
  };

  try {
    const ext = path.extname(absInput).toLowerCase();
    let audioPath = null;
    let sourceKind = 'audio-file';

    if (AUDIO_EXTENSIONS.has(ext)) {
      audioPath = absInput;
      sourceKind = /stereo-(?:\d+bit|32f)-48kHz|master/i.test(absInput) ? 'sc3-render' : 'audio-file';
    } else if (ext === '.abc') {
      const existing = options.forceMidiRender ? null : findExistingAudioForAbc(absInput);
      if (existing) {
        audioPath = existing;
        sourceKind = 'sc3-render-sibling';
      } else {
        const rendered = await renderFastAuditionWav({ abcPath: absInput, workDir });
        audioPath = rendered.wavPath;
        sourceKind = rendered.sourceKind;
      }
    } else if (ext === '.mid' || ext === '.midi') {
      const rendered = await renderFastAuditionWav({ midiPath: absInput, workDir });
      audioPath = rendered.wavPath;
      sourceKind = rendered.sourceKind;
    } else {
      throw new Error(`Unsupported critic input "${ext}". Expected an audio file (.wav/.mp3/.flac/.ogg/.m4a), .abc, or .mid.`);
    }

    const companions = discoverCompanionFiles(absInput, options.abcPath || null);
    const abcSummary = summarizeAbcContext(companions.abcText);
    const dspMetrics = await measureAudioDspMetrics(audioPath);
    const chunks = await prepareAudioChunksForAgy({
      audioPath,
      durationSec: dspMetrics.durationSec,
      workDir,
      chunkSec: options.chunkSec || DEFAULT_CHUNK_SECONDS,
      maxDb: dspMetrics.maxDb,
    });

    return {
      inputPath: absInput,
      audioPath,
      sourceKind,
      dspMetrics,
      chunks,
      companions,
      abcSummary,
      workDir,
      cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}
