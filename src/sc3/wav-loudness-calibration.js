/**
 * Pure Linear True-Peak Calibration (-1.0 dBTP) & Windowed LUFS Telemetry for Incoming Audio Assets.
 *
 * Guarantees a uniform, uncolored studio reference contract for EVERY incoming WAV
 * (fresh ElevenLabs API stems & non-destructively imported legacy WAV copies):
 *   1. Pure linear True-Peak normalization to -1.0 dBTP (ZERO compression, ZERO limiting, ZERO EQ).
 *   2. Exact EBU R128 integrated LUFS, True Peak, crest factor, and 30-second windowed LUFS
 *      telemetry exposed as factual data to the SC3 Mix Architect and Conductor.
 *
 * STRICT IMMUTABILITY: Never modifies source files; refuses to overwrite existing targets
 * unless `allowOverwrite: true` is explicitly passed for in-place newly-generated API files.
 */

import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';

export const DEFAULT_TARGET_TRUE_PEAK_DBFS = -1.0;
export const DEFAULT_LUFS_WINDOW_SEC = 30;

function formatMmSs(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

/**
 * Measure duration, sample peak, True Peak (ebur128), and Integrated LUFS / mean RMS (read-only).
 */
export function measureWavLoudness(wavPath) {
  const durRes = spawnSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', wavPath],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  );
  const durationSec = parseFloat(String(durRes.stdout || '0').trim()) || 0;

  // Run ebur128=peak=true + volumedetect in a single ffmpeg pass
  const ffRes = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-i',
      wavPath,
      '-filter_complex',
      'ebur128=peak=true[e];[e]volumedetect',
      '-f',
      'null',
      '-',
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  );
  const txt = `${ffRes.stdout || ''}\n${ffRes.stderr || ''}`;

  const meanMatch = txt.match(/mean_volume:\s*([-\d.]+)\s*dB/i);
  const maxMatch = txt.match(/max_volume:\s*([-\d.]+)\s*dB/i);
  // Summary block of ebur128 prints `I:   -18.4 LUFS` and `Peak:  -1.2 dBFS`
  const iMatches = [...txt.matchAll(/^\s*I:\s*([-\d.]+)\s*LUFS/gm)];
  const tpMatches = [...txt.matchAll(/^\s*Peak:\s*([-\d.]+)\s*dBFS/gm)];

  const meanDb = meanMatch ? parseFloat(meanMatch[1]) : null;
  const samplePeakDbfs = maxMatch ? parseFloat(maxMatch[1]) : null;
  const rawLufs = iMatches.length > 0 ? parseFloat(iMatches[iMatches.length - 1][1]) : null;
  const rawTp = tpMatches.length > 0 ? parseFloat(tpMatches[tpMatches.length - 1][1]) : null;

  // True Peak = max(ebur128 true peak, sample peak) when available
  const truePeakDbfs =
    Number.isFinite(rawTp) && Number.isFinite(samplePeakDbfs)
      ? Math.max(rawTp, samplePeakDbfs)
      : Number.isFinite(rawTp)
        ? rawTp
        : samplePeakDbfs;

  // EBU R128 gated integrated LUFS returns -70 on ultra-short (<0.4s) clips; fall back cleanly to mean RMS dB
  const integratedLufs =
    Number.isFinite(rawLufs) && rawLufs > -68.0
      ? rawLufs
      : meanDb;

  return {
    durationSec: Number(durationSec.toFixed(3)),
    truePeakDbfs: Number.isFinite(truePeakDbfs) ? Number(truePeakDbfs.toFixed(2)) : null,
    samplePeakDbfs: Number.isFinite(samplePeakDbfs) ? Number(samplePeakDbfs.toFixed(2)) : null,
    integratedLufs: Number.isFinite(integratedLufs) ? Number(integratedLufs.toFixed(2)) : null,
    meanDb: Number.isFinite(meanDb) ? Number(meanDb.toFixed(2)) : null,
  };
}

/**
 * Pure linear True-Peak normalization of `srcWav` into `destWav` at `targetTruePeakDbfs` (default -1.0 dBTP).
 * ZERO compression, ZERO limiting, ZERO EQ — pure linear gain only.
 * Never modifies `srcWav` (when `srcWav !== destWav`), and refuses to overwrite existing `destWav`
 * unless `allowOverwrite: true` is explicitly passed.
 */
export function normalizeWavTruePeakLinear(
  srcWav,
  destWav,
  {
    targetTruePeakDbfs = DEFAULT_TARGET_TRUE_PEAK_DBFS,
    maxAbsGainDb = 24.0,
    allowOverwrite = false,
  } = {}
) {
  const samePath = path.resolve(srcWav) === path.resolve(destWav);
  if (!allowOverwrite && !samePath && fs.existsSync(destWav)) {
    throw new Error(`REFUSED: target WAV already exists and will NEVER be overwritten: ${destWav}`);
  }

  const before = measureWavLoudness(srcWav);
  const measuredPeak = before.truePeakDbfs;
  if (!Number.isFinite(measuredPeak) || measuredPeak <= -70.0) {
    if (!samePath) {
      fs.copyFileSync(srcWav, destWav, allowOverwrite ? 0 : fs.constants.COPYFILE_EXCL);
    }
    return {
      appliedGainDb: 0,
      before,
      after: before,
    };
  }

  const rawGainDb = targetTruePeakDbfs - measuredPeak;
  const appliedGainDb = Number(Math.max(-maxAbsGainDb, Math.min(maxAbsGainDb, rawGainDb)).toFixed(2));

  // If already within 0.15 dB of target true peak, copy cleanly without re-encoding
  if (Math.abs(appliedGainDb) < 0.15) {
    if (!samePath) {
      fs.copyFileSync(srcWav, destWav, allowOverwrite ? 0 : fs.constants.COPYFILE_EXCL);
    }
    return {
      appliedGainDb: 0,
      before,
      after: before,
    };
  }

  const writeTarget = samePath ? `${destWav}.tpnorm.tmp.wav` : destWav;
  const ffArgs = [
    '-hide_banner',
    '-loglevel',
    'error',
    allowOverwrite || samePath ? '-y' : '-n',
    '-i',
    srcWav,
    '-af',
    `volume=${appliedGainDb.toFixed(2)}dB`,
    '-c:a',
    'pcm_s24le',
    writeTarget,
  ];
  const run = spawnSync('ffmpeg', ffArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (run.status !== 0 || !fs.existsSync(writeTarget)) {
    throw new Error(`True-peak linear normalization failed for ${path.basename(srcWav)}: ${run.stderr || run.status}`);
  }
  if (samePath) {
    fs.renameSync(writeTarget, destWav);
  }
  const after = measureWavLoudness(destWav);
  return {
    appliedGainDb,
    before,
    after,
  };
}

/**
 * Measure 30-second windowed LUFS trajectory directly inside a single long WAV file (> windowSec).
 * For shorter clips/sections, returns the clip's own integrated LUFS.
 */
export function measureWavWindowedLufs(wavPath, windowSec = DEFAULT_LUFS_WINDOW_SEC) {
  const base = measureWavLoudness(wavPath);
  if (!base.durationSec || base.durationSec <= windowSec + 2) {
    return [{ offsetSec: 0, durSec: base.durationSec, lufs: base.integratedLufs, truePeakDbfs: base.truePeakDbfs }];
  }
  const windows = [];
  for (let start = 0; start < base.durationSec - 0.5; start += windowSec) {
    const dur = Math.min(windowSec, base.durationSec - start);
    const ffRes = spawnSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-ss',
        start.toFixed(3),
        '-t',
        dur.toFixed(3),
        '-i',
        wavPath,
        '-filter_complex',
        'ebur128=peak=true[e];[e]volumedetect',
        '-f',
        'null',
        '-',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );
    const txt = `${ffRes.stdout || ''}\n${ffRes.stderr || ''}`;
    const iMatches = [...txt.matchAll(/^\s*I:\s*([-\d.]+)\s*LUFS/gm)];
    const tpMatches = [...txt.matchAll(/^\s*Peak:\s*([-\d.]+)\s*dBFS/gm)];
    const meanMatch = txt.match(/mean_volume:\s*([-\d.]+)\s*dB/i);
    const rawLufs = iMatches.length > 0 ? parseFloat(iMatches[iMatches.length - 1][1]) : null;
    const meanDb = meanMatch ? parseFloat(meanMatch[1]) : null;
    const lufs = Number.isFinite(rawLufs) && rawLufs > -68.0 ? rawLufs : meanDb;
    const tp = tpMatches.length > 0 ? parseFloat(tpMatches[tpMatches.length - 1][1]) : base.truePeakDbfs;
    windows.push({
      offsetSec: Number(start.toFixed(1)),
      durSec: Number(dur.toFixed(1)),
      lufs: Number.isFinite(lufs) ? Number(lufs.toFixed(2)) : null,
      truePeakDbfs: Number.isFinite(tp) ? Number(tp.toFixed(2)) : null,
    });
  }
  return windows;
}

/**
 * Aggregate per-asset loudness measurements into a piece-wide calibration profile:
 *   - Per-voice summary (`byVoice[vi]`): True Peak (-1.0 dBTP), average/min/max LUFS, crest factor (dB)
 *   - 30-second windowed LUFS timeline (`windows30s`): active voices and energy-averaged LUFS per 30s bucket
 *
 * @param {Object} params
 * @param {Array<{vi:number, t0:number, dur:number, lufs:number|null, truePeakDbfs:number|null, linearScale?:number, slug?:string}>} params.events
 * @param {number} [params.windowSec=30]
 * @param {number} [params.targetTruePeakDbfs=-1.0]
 */
export function buildAssetLoudnessProfile({
  events = [],
  windowSec = DEFAULT_LUFS_WINDOW_SEC,
  targetTruePeakDbfs = DEFAULT_TARGET_TRUE_PEAK_DBFS,
}) {
  const valid = (events || []).filter(
    (e) => Number.isInteger(e.vi) && Number.isFinite(e.lufs) && e.lufs > -68.0
  );

  // Energy-weighted average in dB (LUFS)
  const avgLufsEnergy = (items) => {
    let wSum = 0;
    let eSum = 0;
    for (const it of items) {
      const w = Math.max(0.1, Number(it.dur) || 1.0);
      wSum += w;
      eSum += w * 10 ** (it.effLufs / 10);
    }
    if (wSum <= 0 || eSum <= 0) return null;
    return Number((10 * Math.log10(eSum / wSum)).toFixed(1));
  };

  const normalized = valid.map((e) => {
    const scale = Number.isFinite(e.linearScale) && e.linearScale > 0 ? e.linearScale : 1.0;
    const scaleDb = 20 * Math.log10(scale);
    const effLufs = Number((e.lufs + scaleDb).toFixed(2));
    const effTp = Number.isFinite(e.truePeakDbfs)
      ? Number((e.truePeakDbfs + scaleDb).toFixed(2))
      : targetTruePeakDbfs;
    return {
      vi: e.vi,
      t0: Math.max(0, Number(e.t0) || 0),
      dur: Math.max(0.1, Number(e.dur) || 1.0),
      rawLufs: e.lufs,
      effLufs,
      effTp,
      slug: e.slug || '',
    };
  });

  const byVoiceMap = new Map();
  for (const item of normalized) {
    if (!byVoiceMap.has(item.vi)) byVoiceMap.set(item.vi, []);
    byVoiceMap.get(item.vi).push(item);
  }

  const byVoice = {};
  for (const [vi, items] of [...byVoiceMap.entries()].sort((a, b) => a[0] - b[0])) {
    const avgLufs = avgLufsEnergy(items);
    const minLufs = Number(Math.min(...items.map((x) => x.effLufs)).toFixed(1));
    const maxLufs = Number(Math.max(...items.map((x) => x.effLufs)).toFixed(1));
    const maxTp = Number(Math.max(...items.map((x) => x.effTp)).toFixed(1));
    const activeSec = Number(items.reduce((acc, x) => acc + x.dur, 0).toFixed(1));
    byVoice[vi] = {
      vi,
      triggerCount: items.length,
      activeSec,
      truePeakDbfs: maxTp,
      avgLufs,
      minLufs,
      maxLufs,
      crestFactorDb: Number.isFinite(avgLufs) ? Number((maxTp - avgLufs).toFixed(1)) : null,
    };
  }

  // Bucket into 30-second windows across the timeline
  const buckets = new Map();
  for (const item of normalized) {
    const tStart = item.t0;
    const tEnd = item.t0 + item.dur;
    const b0 = Math.floor(tStart / windowSec);
    const b1 = Math.floor(Math.max(tStart, tEnd - 0.001) / windowSec);
    for (let b = b0; b <= b1; b++) {
      const wStart = b * windowSec;
      const wEnd = (b + 1) * windowSec;
      const overlap = Math.max(0.05, Math.min(tEnd, wEnd) - Math.max(tStart, wStart));
      if (!buckets.has(b)) buckets.set(b, new Map());
      const vMap = buckets.get(b);
      if (!vMap.has(item.vi)) vMap.set(item.vi, []);
      vMap.get(item.vi).push({ effLufs: item.effLufs, dur: overlap });
    }
  }

  const windows30s = [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([b, vMap]) => {
      const t0 = b * windowSec;
      const t1 = (b + 1) * windowSec;
      const voices = {};
      for (const [vi, items] of [...vMap.entries()].sort((x, y) => x[0] - y[0])) {
        voices[vi] = avgLufsEnergy(items);
      }
      return {
        windowIndex: b,
        t0,
        t1,
        label: `${formatMmSs(t0)}–${formatMmSs(t1)}`,
        voices,
      };
    });

  return {
    schemaVersion: 1,
    targetTruePeakDbfs,
    windowSec,
    totalEventsMeasured: normalized.length,
    byVoice,
    windows30s,
  };
}

/**
 * Format factual True-Peak calibration & 30-second LUFS telemetry for the SC3 Mix Architect & Conductor prompts.
 */
export function formatAssetLoudnessTelemetryForPrompt(profile, voices = []) {
  const voiceNameByVi = new Map((voices || []).map((v) => [v.vi, v.name || v.id || `vi=${v.vi}`]));
  const lines = [
    `## INCOMING AUDIO ASSET CALIBRATION & 30s LUFS TELEMETRY (FACTUAL MEASUREMENTS)`,
    `- Calibration invariant: EVERY incoming ElevenLabs/imported audio WAV is purely linearly True-Peak normalized to ${DEFAULT_TARGET_TRUE_PEAK_DBFS.toFixed(1)} dBTP (ZERO baked-in compression, limiting, or EQ).`,
    `- Headroom consequence: Because every incoming WAV already peaks at ${DEFAULT_TARGET_TRUE_PEAK_DBFS.toFixed(1)} dBTP, you cannot simply crank linear trim far above unity without clipping 24-bit output. When a vocal/stem has low integrated LUFS / high crest factor and needs to sit prominently over heavy drums/sub, design a bespoke voice-bus dynamics/compression/leveling FX chain (\`customFxChains\`) on that voice bus and/or pull backing trims down; to make a stem quieter, simply lower \`trim\`.`,
  ];

  const vKeys = Object.keys(profile?.byVoice || {}).map(Number).sort((a, b) => a - b);
  if (vKeys.length > 0) {
    lines.push(`- Per-voice measured loudness at unity fader (accounting for manifest trigger amp/gain):`);
    for (const vi of vKeys) {
      const s = profile.byVoice[vi];
      const nm = voiceNameByVi.get(vi) || `vi=${vi}`;
      lines.push(
        `  * vi=${vi} "${nm}": ${s.triggerCount} cues (${s.activeSec}s active) | True Peak=${s.truePeakDbfs} dBTP | avg=${s.avgLufs} LUFS (range ${s.minLufs}..${s.maxLufs} LUFS, crest ~${s.crestFactorDb} dB)`
      );
    }
  }

  const wins = profile?.windows30s || [];
  if (wins.length > 0) {
    lines.push(`- ${profile.windowSec || 30}-second vocal/asset LUFS timeline:`);
    for (const w of wins.slice(0, 40)) {
      const vStr = Object.entries(w.voices || {})
        .map(([vi, lufs]) => `vi=${vi}: ${lufs} LUFS`)
        .join(', ');
      lines.push(`  * ${w.label}: ${vStr}`);
    }
  }

  return lines.join('\n');
}
