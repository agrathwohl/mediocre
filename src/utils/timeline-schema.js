/**
 * Generic Timeline Schema & Spotting-Sheet Compiler
 *
 * Consumes time/cue-driven visual & narrative timelines directly as control
 * schemas for musical composition:
 *   1. Video / read-along `timeline.json` (`pages[]` / `scenes[]` with `live`,
 *      `narr`, `end`, `words[]`, `acts[]`, `cues[]`, `turn`, plus optional
 *      `intro`, `outro`, `bonus`)
 *   2. `choreography.v1.1.json` (`timeline[]` + optional companion `.ghostty.json`)
 *   3. Previously exported canonical `spotting-sheet.json` (round-trip editing)
 *
 * Solves exact bar counts & tempos deterministically so every musical cue locks
 * to wall-clock picture boundaries, and maps hit points (`cues[]`, impact
 * actions) and speech pockets (`words[]`) into exact `Bar X, Beat Y` notation
 * coordinates for the composition agent.
 *
 * @module utils/timeline-schema
 */

import fs from 'fs';
import path from 'path';
import { z } from 'zod';

export const SPOTTING_SHEET_VERSION = '1.0';

export const HitPointSchema = z.object({
  timeSec: z.number(),
  offsetSec: z.number(),
  bar: z.number().int().min(1),
  beat: z.number().min(1),
  name: z.string(),
  kind: z.enum(['cue', 'actor', 'visual-impact', 'turn', 'section']).default('cue'),
  musical: z.boolean().optional(),
  note: z.string().optional(),
});

export const SpeechWindowSchema = z.object({
  startSec: z.number(),
  endSec: z.number(),
  startOffsetSec: z.number(),
  endOffsetSec: z.number(),
  startBar: z.number().int().min(1),
  endBar: z.number().int().min(1),
  text: z.string().optional(),
});

export const ActorActivitySchema = z.object({
  who: z.string(),
  startSec: z.number(),
  endSec: z.number(),
  offsetStartSec: z.number(),
  offsetEndSec: z.number(),
  startBar: z.number().int().min(1),
  startBeat: z.number().min(1).optional(),
  endBar: z.number().int().min(1),
  endBeat: z.number().min(1).optional(),
  peakEnergy: z.number().min(0).max(1),
  musical: z.boolean().optional(),
  sound: z.string().optional(),
});

export const CueSegmentSchema = z.object({
  name: z.string(),
  startSec: z.number(),
  endSec: z.number(),
  targetDurSec: z.number().positive(),
  meter: z.string(),
  tempo: z.string(),
  bpm: z.number().positive(),
  bars: z.number().int().min(1),
  actualDurSec: z.number().positive(),
  driftSec: z.number(),
  brief: z.string(),
});

export const CueEntrySchema = z.object({
  id: z.string(),
  index: z.number().int().min(1),
  name: z.string(),
  kind: z.enum(['music', 'tacet']).default('music'),
  startSec: z.number().min(0),
  endSec: z.number().min(0),
  targetDurSec: z.number().positive(),
  fadeInSec: z.number().min(0).default(0.35),
  fadeOutSec: z.number().min(0).default(1.0),
  gain: z.number().positive().default(0.8),
  meter: z.string().default('4/4'),
  tempo: z.string().default('1/4=96'),
  bpm: z.number().positive().default(96),
  lockedBpm: z.number().positive().optional(),
  bars: z.number().int().min(0).default(0),
  actualDurSec: z.number().min(0).default(0),
  driftSec: z.number().default(0),
  key: z.string().default('C'),
  mood: z.string().default('narrative'),
  energy: z.number().min(0).max(1).default(0.5),
  speechRatio: z.number().min(0).max(1).default(0),
  sceneIds: z.array(z.union([z.number(), z.string()])).default([]),
  textSummary: z.string().default(''),
  brief: z.string().default(''),
  hitPoints: z.array(HitPointSchema).default([]),
  speechWindows: z.array(SpeechWindowSchema).default([]),
  actors: z.array(ActorActivitySchema).default([]),
  segments: z.array(CueSegmentSchema).default([]),
});

export const SpottingSheetSchema = z.object({
  version: z.literal(SPOTTING_SHEET_VERSION).default(SPOTTING_SHEET_VERSION),
  title: z.string(),
  sourcePath: z.string().optional(),
  sourceFormat: z.enum(['timeline', 'choreography-v1.1', 'spotting-sheet']),
  profile: z.enum(['underscore', 'concert']),
  mode: z.enum(['per-cue', 'continuous']),
  fps: z.number().positive().optional(),
  totalDurationSec: z.number().positive(),
  hasSpeech: z.boolean(),
  musicalBrief: z.string().default(''),
  cues: z.array(CueEntrySchema),
});

/**
 * Parse beats-per-bar (in quarter-note units) from a meter string like "4/4", "3/4", "6/8".
 * @param {string} meter
 * @returns {number} Quarter-note beats per bar
 */
export function quarterBeatsPerBar(meter = '4/4') {
  const m = String(meter).trim().match(/^(\d+)\s*\/\s*(\d+)$/);
  if (!m) return 4;
  const num = Number(m[1]);
  const den = Number(m[2]);
  if (!num || !den) return 4;
  return (num * 4) / den;
}

/**
 * Deterministically solve an exact musical bar count and quarter-note BPM
 * matching `targetDurSec` within tight tolerance while staying musically natural.
 *
 * @param {number} targetDurSec - Desired cue duration in seconds
 * @param {Object} [options={}]
 * @param {string} [options.meter='4/4']
 * @param {number} [options.preferredBpm=96]
 * @param {number} [options.minBpm=56]
 * @param {number} [options.maxBpm=176]
 * @returns {{ bars: number, meter: string, bpm: number, tempo: string, actualDurSec: number, driftSec: number }}
 */
export function solveBarGrid(targetDurSec, options = {}) {
  const meter = options.meter || '4/4';
  const preferredBpm = Number.isFinite(options.preferredBpm) ? options.preferredBpm : 96;
  const minBpm = options.minBpm ?? Math.max(48, Math.round(preferredBpm * 0.72));
  const maxBpm = options.maxBpm ?? Math.min(200, Math.round(preferredBpm * 1.32));
  const target = Math.max(1.5, Number(targetDurSec) || 4);
  const qPerBar = quarterBeatsPerBar(meter);

  const idealBars = (target * preferredBpm) / (60 * qPerBar);
  const minBars = Math.max(1, Math.floor((target * minBpm) / (60 * qPerBar)));
  const maxBars = Math.max(minBars, Math.ceil((target * maxBpm) / (60 * qPerBar)));

  let best = null;
  for (let bars = minBars; bars <= maxBars; bars++) {
    // Exact BPM that hits targetDurSec to 0s, rounded to nearest integer BPM (abc2midi Q:1/4=N)
    const exactBpm = (bars * qPerBar * 60) / target;
    const clampedBpm = Math.max(minBpm, Math.min(maxBpm, Math.round(exactBpm)));
    const actualDurSec = (bars * qPerBar * 60) / clampedBpm;
    const driftSec = actualDurSec - target;

    // Score balances timing accuracy, staying close to preferredBpm, and slight bonus for 2/4-bar phrasing
    const bpmPenalty = Math.abs(clampedBpm - preferredBpm) / Math.max(20, preferredBpm);
    const phraseBonus = (bars >= 4 && bars % 4 === 0) ? -0.06 : (bars >= 2 && bars % 2 === 0 ? -0.025 : 0);
    const score = Math.abs(driftSec) * 3.0 + bpmPenalty * 0.65 + phraseBonus;

    if (!best || score < best.score) {
      best = {
        bars,
        meter,
        bpm: clampedBpm,
        tempo: `1/4=${clampedBpm}`,
        actualDurSec: Number(actualDurSec.toFixed(3)),
        driftSec: Number(driftSec.toFixed(3)),
        score,
      };
    }
  }

  if (!best) {
    const bars = Math.max(1, Math.round(idealBars));
    const bpm = Math.max(48, Math.min(200, Math.round((bars * qPerBar * 60) / target)));
    const actualDurSec = (bars * qPerBar * 60) / bpm;
    best = {
      bars,
      meter,
      bpm,
      tempo: `1/4=${bpm}`,
      actualDurSec: Number(actualDurSec.toFixed(3)),
      driftSec: Number((actualDurSec - target).toFixed(3)),
    };
  }

  delete best.score;
  return best;
}

/**
 * Convert a wall-clock offset (seconds from cue start) to 1-based `{ bar, beat }`.
 *
 * @param {number} offsetSec
 * @param {string} meter
 * @param {number} bpm
 * @param {number} [maxBars]
 * @returns {{ bar: number, beat: number }}
 */
export function mapTimeToBarBeat(offsetSec, meter = '4/4', bpm = 96, maxBars = null) {
  const qPerBar = quarterBeatsPerBar(meter);
  const clampedOffset = Math.max(0, Number(offsetSec) || 0);
  const totalBeats = (clampedOffset * bpm) / 60;
  let bar = Math.floor(totalBeats / qPerBar) + 1;
  let beat = Number(((totalBeats % qPerBar) + 1).toFixed(2));
  if (beat >= qPerBar + 1) {
    bar += 1;
    beat = 1;
  }
  if (maxBars && bar > maxBars) {
    bar = maxBars;
    beat = Number(qPerBar.toFixed(2));
  }
  return { bar, beat };
}

/**
 * Detect which supported timeline format a parsed JSON object conforms to.
 * @param {Object} data
 * @returns {'spotting-sheet'|'timeline'|'choreography-v1.1'}
 */
export function detectTimelineFormat(data) {
  if (!data || typeof data !== 'object') {
    throw new Error('Timeline JSON must be an object');
  }
  if (Array.isArray(data.cues) && typeof data.totalDurationSec === 'number') {
    return 'spotting-sheet';
  }
  if (Array.isArray(data.pages) || Array.isArray(data.scenes)) {
    return 'timeline';
  }
  if (Array.isArray(data.timeline) && data.templates) {
    return 'choreography-v1.1';
  }
  throw new Error(
    'Unrecognized timeline schema: expected timeline.json (pages[]/scenes[]), choreography.v1.1.json (timeline[] + templates), or spotting-sheet.json (cues[])'
  );
}

/**
 * Merge dense word-level timestamps `{ w, s, e }` into continuous speech windows.
 * Gaps shorter than `mergeGapSec` stay in the same phrase window.
 *
 * @param {Array<{w?: string, word?: string, s: number, e: number}>} words
 * @param {number} [mergeGapSec=0.75]
 * @returns {Array<{startSec: number, endSec: number, text: string}>}
 */
export function mergeWordWindows(words = [], mergeGapSec = 0.75) {
  const sorted = [...words]
    .filter((w) => typeof w?.s === 'number' && typeof w?.e === 'number' && w.e >= w.s)
    .sort((a, b) => a.s - b.s);
  if (sorted.length === 0) return [];

  const windows = [];
  let cur = { startSec: sorted[0].s, endSec: sorted[0].e, tokens: [sorted[0].w ?? sorted[0].word ?? ''] };

  for (let i = 1; i < sorted.length; i++) {
    const w = sorted[i];
    const tok = w.w ?? w.word ?? '';
    if (w.s - cur.endSec <= mergeGapSec) {
      cur.endSec = Math.max(cur.endSec, w.e);
      if (tok) cur.tokens.push(tok);
    } else {
      windows.push({
        startSec: Number(cur.startSec.toFixed(3)),
        endSec: Number(cur.endSec.toFixed(3)),
        text: cur.tokens.join(' ').trim(),
      });
      cur = { startSec: w.s, endSec: w.e, tokens: tok ? [tok] : [] };
    }
  }
  windows.push({
    startSec: Number(cur.startSec.toFixed(3)),
    endSec: Number(cur.endSec.toFixed(3)),
    text: cur.tokens.join(' ').trim(),
  });
  return windows;
}

/**
 * Normalize a generic `timeline.json` (pages/scenes + intro/outro/bonus) into
 * an ordered list of raw scene descriptors with extracted words, speech windows,
 * actor activity envelopes, and hit-point cues.
 */
export function extractTimelineScenes(data, options = {}) {
  const { includeBonus = false } = options;
  const rawPages = Array.isArray(data.pages) ? data.pages : (data.scenes || []);
  const sortedPages = [...rawPages].sort((a, b) => (a.live ?? a.start ?? 0) - (b.live ?? b.start ?? 0));
  const totalDur = Number(data.duration ?? data.total) ||
    Math.max(
      0,
      ...sortedPages.map((p) => Number(p.end ?? (typeof p.dur === 'number' ? Number(p.live ?? p.start ?? 0) + p.dur : 0)) || 0),
      Number(data.outro?.fade_out?.[0] || 0) + Number(data.outro?.fade_out?.[1] || 0)
    );

  const scenes = [];

  // Optional Intro span before first page
  if (data.intro && sortedPages.length > 0) {
    const firstNarr = sortedPages[0].narr ?? sortedPages[0].live ?? 0;
    const introStart = Array.isArray(data.intro.fade_in) ? Number(data.intro.fade_in[0] || 0) : 0;
    const introEnd = Math.max(introStart + 2, sortedPages[0].live ?? firstNarr);
    const introHits = [];
    if (typeof data.intro.title_narr === 'number') {
      introHits.push({ timeSec: data.intro.title_narr, name: 'title_narr', kind: 'section' });
    }
    if (Array.isArray(data.intro.open)) {
      introHits.push({ timeSec: data.intro.open[0], name: 'book_open', kind: 'turn' });
    }
    if (Array.isArray(data.intro.zoom)) {
      introHits.push({ timeSec: data.intro.zoom[0], name: 'zoom_in', kind: 'section' });
    }
    scenes.push({
      id: 'intro',
      name: 'Intro / Title',
      startSec: Number(introStart.toFixed(3)),
      endSec: Number(introEnd.toFixed(3)),
      words: [],
      speechWindows: typeof data.intro.title_narr === 'number'
        ? [{ startSec: data.intro.title_narr, endSec: Math.min(introEnd, data.intro.title_narr + 2.2), text: 'Title narration' }]
        : [],
      text: 'Opening title card and entry transition',
      actors: [],
      hitPoints: introHits,
      turn: null,
    });
  }

  for (const p of sortedPages) {
    const startSec = Number(p.live ?? p.start ?? 0);
    const endSec = Number(p.end ?? (typeof p.dur === 'number' ? startSec + p.dur : startSec + 10));
    const rawWords = Array.isArray(p.words) ? p.words : [];
    // Normalize relative `{ w, t0, t1, sound? }` words to absolute `{ w, s, e, sound? }`
    const words = rawWords.map((w) => {
      if (typeof w?.s === 'number') return w;
      const t0 = Number(w?.t0 ?? 0);
      const t1 = Number(w?.t1 ?? t0);
      return {
        ...w,
        s: Number((startSec + t0).toFixed(3)),
        e: Number((startSec + t1).toFixed(3)),
      };
    });
    const actors = [
      ...(p.acts || []).map((a) => {
        const env = Array.isArray(a.env) ? a.env : [];
        const peakEnergy = env.length ? Math.min(1, Math.max(0, Math.max(...env))) : 0.7;
        return {
          who: String(a.who || 'actor'),
          startSec: Number(a.s ?? startSec),
          endSec: Number(a.e ?? endSec),
          peakEnergy: Number(peakEnergy.toFixed(3)),
          ...(a.musical ? { musical: true } : {}),
          ...(a.sound ? { sound: String(a.sound) } : {}),
        };
      }),
      ...(p.sounds || []).map((s) => ({
        who: String(s.name || 'sound'),
        startSec: Number((startSec + Number(s.t0 ?? 0)).toFixed(3)),
        endSec: Number((startSec + Number(s.t1 ?? s.t0 ?? 0)).toFixed(3)),
        peakEnergy: 0.9,
        ...(s.musical ? { musical: true } : {}),
        sound: String(s.name || 'sound'),
      })),
    ];
    // For interactive rhythmic tap pages (`p.tap`), expose count-in & child's-turn foreground musical windows + exact beat BPM
    if (p.tap && typeof p.tap.beat === 'number' && p.tap.beat > 0) {
      const beat = Number(p.tap.beat);
      const count = Number(p.tap.count ?? 4);
      const countEnd = startSec + count * beat;
      const pass1End = countEnd + 4 * beat;
      const pass2End = Math.min(endSec, pass1End + 4 * beat);
      actors.push({
        who: 'tap_count_in',
        startSec: Number(startSec.toFixed(3)),
        endSec: Number(countEnd.toFixed(3)),
        peakEnergy: 0.85,
        musical: true,
        sound: `tap_count_in_${p.tap.place || 'band'}`,
      });
      if (pass2End > pass1End) {
        actors.push({
          who: 'tap_child_turn',
          startSec: Number(pass1End.toFixed(3)),
          endSec: Number(pass2End.toFixed(3)),
          peakEnergy: 0.95,
          musical: true,
          sound: `tap_child_turn_${p.tap.place || 'band'}`,
        });
      }
    }
    // Exclude non-spoken sound words (`w.sound === true`) and words inside a `musical: true` slot
    const musicalSpans = actors.filter((a) => a.musical);
    const spokenWords = words.filter((w) => {
      if (w.sound === true && !(p.tap)) return false;
      if (musicalSpans.length === 0) return true;
      const mid = ((Number(w.s) || 0) + (Number(w.e ?? w.s) || 0)) / 2;
      return !musicalSpans.some((m) => mid >= m.startSec - 0.05 && mid <= m.endSec + 0.05);
    });
    const speechWindows = mergeWordWindows(spokenWords);
    const text = words.map((w) => w.w ?? w.word ?? '').filter(Boolean).join(' ').trim() || (p.text || p.label || '');
    const hitPoints = [
      ...(p.cues || []).map((c) => ({
        timeSec: Number(c.t ?? c.at ?? startSec),
        name: String(c.name || 'hit'),
        kind: 'cue',
        ...(c.musical ? { musical: true } : {}),
      })),
      ...(p.sounds || []).map((s) => ({
        timeSec: Number((startSec + Number(s.t0 ?? 0)).toFixed(3)),
        name: String(s.name || 'sound'),
        kind: 'cue',
        ...(s.musical ? { musical: true } : {}),
      })),
    ];
    if (Array.isArray(p.turn) && typeof p.turn[0] === 'number') {
      hitPoints.push({ timeSec: p.turn[0], name: 'page_turn', kind: 'turn' });
    }

    scenes.push({
      id: p.id ?? scenes.length + 1,
      name: p.label || p.name || `Scene ${p.id ?? scenes.length + 1}`,
      startSec: Number(startSec.toFixed(3)),
      endSec: Number(endSec.toFixed(3)),
      narrSec: typeof p.narr === 'number' ? Number(p.narr.toFixed(3)) : null,
      lockedBpm: p.tap && typeof p.tap.beat === 'number' && p.tap.beat > 0 ? Math.round(60 / p.tap.beat) : undefined,
      words,
      speechWindows,
      text,
      actors,
      hitPoints,
      turn: Array.isArray(p.turn) ? p.turn : null,
    });
  }

  // Optional Outro / Back Cover before bonus
  if (data.outro) {
    const lastPageEnd = sortedPages.length ? Number(sortedPages[sortedPages.length - 1].end) : 0;
    const outroStart = Number(data.outro.back_live ?? lastPageEnd);
    const outroEnd = Array.isArray(data.outro.bonus_turn)
      ? Number(data.outro.bonus_turn[0]) + Number(data.outro.bonus_turn[1] || 0)
      : totalDur;
    if (outroEnd - outroStart >= 1.5) {
      scenes.push({
        id: 'outro',
        name: 'Outro / Closing',
        startSec: Number(outroStart.toFixed(3)),
        endSec: Number(outroEnd.toFixed(3)),
        words: [],
        speechWindows: [],
        text: 'Closing scene / back cover hold',
        actors: [],
        hitPoints: Array.isArray(data.outro.bonus_turn)
          ? [{ timeSec: data.outro.bonus_turn[0], name: 'outro_turn', kind: 'turn' }]
          : [],
        turn: null,
      });
    }

    if (includeBonus && data.bonus && typeof data.outro.bonus_song === 'number') {
      const bStart = Number(data.outro.bonus_song);
      const bEnd = Number(data.bonus.song_end ?? totalDur);
      if (bEnd - bStart >= 2) {
        let bonusActors;
        if (Array.isArray(data.bonus.solos) && data.bonus.solos.length > 0) {
          bonusActors = data.bonus.solos.map((sl) => ({
            who: String(sl.who || 'solo'),
            startSec: Number(sl.s ?? bStart),
            endSec: Number(sl.e ?? bEnd),
            peakEnergy: 0.95,
            musical: true,
            sound: String(sl.sound || `solo_${sl.who}`),
          }));
          if (typeof data.bonus.tutti === 'number' && data.bonus.tutti < bEnd) {
            bonusActors.push({
              who: 'tutti',
              startSec: Number(data.bonus.tutti),
              endSec: bEnd,
              peakEnergy: 1.0,
              musical: true,
              sound: 'bonus_tutti',
            });
          }
        } else {
          bonusActors = (data.bonus.acts || []).map((a) => {
            const env = Array.isArray(a.env) ? a.env : [];
            const peakEnergy = env.length ? Math.min(1, Math.max(0, Math.max(...env))) : 0.7;
            return {
              who: String(a.who || 'actor'),
              startSec: Number(a.s ?? bStart),
              endSec: Number(a.e ?? bEnd),
              peakEnergy: Number(peakEnergy.toFixed(3)),
              ...(a.musical ? { musical: true } : {}),
              ...(a.sound ? { sound: String(a.sound) } : {}),
            };
          });
        }
        const bonusHits = [];
        if (typeof data.bonus.tutti === 'number') {
          bonusHits.push({ timeSec: data.bonus.tutti, name: 'tutti', kind: 'section', musical: true });
        }
        if (typeof data.bonus.final_chord === 'number') {
          bonusHits.push({ timeSec: data.bonus.final_chord, name: 'final_chord', kind: 'section', musical: true });
        }
        if (Array.isArray(data.bonus.applause)) {
          bonusHits.push({ timeSec: data.bonus.applause[0], name: 'applause', kind: 'section' });
        }
        scenes.push({
          id: 'bonus',
          name: 'Bonus Finale',
          startSec: Number(bStart.toFixed(3)),
          endSec: Number(bEnd.toFixed(3)),
          words: [],
          speechWindows: [],
          text: 'Full ensemble finale / bonus piece (0% speech — foreground concert showcase)',
          actors: bonusActors,
          hitPoints: bonusHits,
          turn: null,
        });
      }
    }
  }

  return { scenes, totalDurationSec: totalDur, fps: data.fps || 30 };
}

/**
 * Normalize a `choreography.v1.1.json` (+ optional companion `.ghostty.json`)
 * into chronological scenes with visual-impact hit points and object-activity energy.
 */
export function extractChoreographyScenes(data, ghosttyPlan = null) {
  const duration = Number(data.metadata?.duration) || 60;
  const bpm = Number(data.metadata?.bpm) || 120;
  const timeline = Array.isArray(data.timeline) ? data.timeline : [];

  const resolveAt = (trigger) => {
    if (!trigger) return 0;
    if ((trigger.type === 'time' || trigger.type === 'onset') && typeof trigger.at === 'number') return trigger.at;
    if (trigger.type === 'beat') {
      const m = Math.max(1, trigger.measure || 1);
      const b = Math.max(1, trigger.beat || 1);
      return (((m - 1) * 4 + (b - 1)) * 60) / bpm;
    }
    return 0;
  };

  // Determine section boundaries from Ghostty shader switches if present, else uniform visual chapters
  let boundaries = [];
  if (ghosttyPlan && Array.isArray(ghosttyPlan.timeline) && ghosttyPlan.timeline.length > 0) {
    boundaries = ghosttyPlan.timeline
      .filter((e) => typeof e.at === 'number' && e.at >= 0 && e.at < duration - 1)
      .sort((a, b) => a.at - b.at)
      .map((e, i) => ({
        at: e.at,
        name: e.label || `Visual Scene ${i + 1}`,
        shader: e.backgroundShader || e.shader || '',
      }));
  }

  // Merge boundaries closer than 8s so we don't create microscopic 1-second cues
  const mergedBounds = [];
  for (const b of boundaries) {
    if (mergedBounds.length === 0 || b.at - mergedBounds[mergedBounds.length - 1].at >= 8) {
      mergedBounds.push(b);
    }
  }
  if (mergedBounds.length === 0) {
    const chunkSec = duration <= 60 ? duration : Math.min(45, Math.max(20, Math.round(duration / 6)));
    for (let t = 0, idx = 1; t < duration - 1; t += chunkSec, idx++) {
      mergedBounds.push({ at: t, name: `Visual Section ${idx}`, shader: '' });
    }
  }
  if (mergedBounds[0].at > 0.5) {
    mergedBounds.unshift({ at: 0, name: 'Opening', shader: '' });
  }

  const IMPACT_EFFECTS = new Set(['explode', 'shatter', 'singularity', 'wormhole', 'electric', 'glitch']);
  const scenes = mergedBounds.map((b, i) => {
    const startSec = Number(b.at.toFixed(3));
    const endSec = Number((i + 1 < mergedBounds.length ? mergedBounds[i + 1].at : duration).toFixed(3));
    const hits = [];
    const labels = [];
    const cast = new Set();

    for (const ev of timeline) {
      const t = resolveAt(ev.trigger);
      if (t < startSec || t >= endSec) continue;
      if (ev.label) labels.push(ev.label);
      for (const act of ev.actions || []) {
        if (act.objectId) cast.add(act.objectId);
        if (act.type === 'formation' && ['burst', 'circle', 'grid', 'spiral'].includes(act.pattern)) {
          hits.push({ timeSec: t, name: `formation:${act.pattern}`, kind: 'visual-impact' });
        } else if (act.type === 'transform' && IMPACT_EFFECTS.has(act.effect)) {
          hits.push({ timeSec: t, name: `fx:${act.effect}`, kind: 'visual-impact' });
        } else if (act.type === 'move' && act.mode === 'teleport') {
          hits.push({ timeSec: t, name: 'teleport', kind: 'visual-impact' });
        } else if (act.type === 'despawn' && IMPACT_EFFECTS.has(act.effect)) {
          hits.push({ timeSec: t, name: `exit:${act.effect}`, kind: 'visual-impact' });
        }
      }
    }

    return {
      id: i + 1,
      name: b.name,
      startSec,
      endSec,
      words: [],
      speechWindows: [],
      text: labels.slice(0, 6).join('; ') || b.name,
      actors: Array.from(cast).slice(0, 12).map((who) => ({
        who,
        startSec,
        endSec,
        peakEnergy: 0.7,
      })),
      hitPoints: hits.slice(0, 16),
      turn: null,
    };
  });

  return { scenes, totalDurationSec: duration, fps: data.metadata?.fps || 60, defaultBpm: bpm };
}

/**
 * Assemble one canonical CueEntry from a slice of normalized scenes with exact
 * bar/BPM math and Bar/Beat coordinates for all hit points, speech windows, and actors.
 */
export function compileCueFromScenes(cueSpec, scenes, index) {
  const startSec = Number(cueSpec.startSec.toFixed(3));
  const endSec = Number(cueSpec.endSec.toFixed(3));
  const targetDurSec = Number(Math.max(1.5, endSec - startSec).toFixed(3));

  const overlapping = scenes.filter((s) => s.endSec > startSec + 0.05 && s.startSec < endSec - 0.05);
  const allSpeech = [];
  const allHits = [];
  const allActors = [];
  const textParts = [];
  const sceneIds = [];

  for (const s of overlapping) {
    sceneIds.push(s.id);
    if (s.text) textParts.push(`[${s.name}] ${s.text}`);
    for (const sw of s.speechWindows || []) {
      const a = Math.max(startSec, sw.startSec);
      const b = Math.min(endSec, sw.endSec);
      if (b > a) allSpeech.push({ startSec: a, endSec: b, text: sw.text });
    }
    for (const h of s.hitPoints || []) {
      if (h.timeSec >= startSec - 0.05 && h.timeSec <= endSec + 0.05) {
        allHits.push(h);
      }
    }
    for (const a of s.actors || []) {
      const s0 = Math.max(startSec, a.startSec);
      const e0 = Math.min(endSec, a.endSec);
      if (e0 > s0) allActors.push({ ...a, startSec: s0, endSec: e0 });
    }
  }

  const totalSpeechSec = allSpeech.reduce((acc, w) => acc + (w.endSec - w.startSec), 0);
  const speechRatio = Number(Math.min(1, totalSpeechSec / targetDurSec).toFixed(3));

  if (cueSpec.kind === 'tacet') {
    return CueEntrySchema.parse({
      id: cueSpec.id || `cue_${String(index).padStart(2, '0')}_tacet`,
      index,
      name: cueSpec.name || `Tacet ${index}`,
      kind: 'tacet',
      startSec,
      endSec,
      targetDurSec,
      fadeInSec: 0,
      fadeOutSec: 0,
      gain: 1,
      meter: '4/4',
      tempo: '1/4=60',
      bpm: 60,
      bars: 0,
      actualDurSec: 0,
      driftSec: 0,
      key: cueSpec.key || 'C',
      mood: 'silence / tacet',
      energy: 0,
      speechRatio,
      sceneIds,
      textSummary: textParts.join(' | '),
      brief: cueSpec.brief || 'Intentional musical silence (tacet). Leave this span completely un-scored.',
      hitPoints: [],
      speechWindows: [],
      actors: [],
      segments: [],
    });
  }

  const meter = cueSpec.meter || '4/4';
  const grid = solveBarGrid(targetDurSec, {
    meter,
    preferredBpm: cueSpec.preferredBpm || 96,
  });

  // Sub-segment cues > 32 bars cleanly along internal scene boundaries (or even halves) so CompositionAgent stays razor-sharp
  const segments = [];
  if (grid.bars <= 32) {
    segments.push({
      name: cueSpec.name || `Cue ${index}`,
      startSec,
      endSec,
      targetDurSec,
      meter: grid.meter,
      tempo: grid.tempo,
      bpm: grid.bpm,
      bars: grid.bars,
      actualDurSec: grid.actualDurSec,
      driftSec: grid.driftSec,
      brief: cueSpec.brief || textParts.join(' | ') || `Score ${cueSpec.name}`,
    });
  } else {
    const numSegs = Math.ceil(grid.bars / 24);
    const baseBars = Math.floor(grid.bars / numSegs);
    const remBars = grid.bars % numSegs;
    const secPerBar = (quarterBeatsPerBar(grid.meter) * 60) / grid.bpm;
    let curT = startSec;
    for (let k = 0; k < numSegs; k++) {
      const segBars = baseBars + (k < remBars ? 1 : 0);
      const segDur = Number((segBars * secPerBar).toFixed(3));
      const segEnd = Number(Math.min(endSec, curT + segDur).toFixed(3));
      const segTexts = overlapping
        .filter((s) => s.endSec > curT && s.startSec < segEnd)
        .map((s) => `[${s.name}] ${s.text}`)
        .join(' | ');
      segments.push({
        name: `${cueSpec.name || `Cue ${index}`} (Part ${k + 1}/${numSegs})`,
        startSec: Number(curT.toFixed(3)),
        endSec: segEnd,
        targetDurSec: segDur,
        meter: grid.meter,
        tempo: grid.tempo,
        bpm: grid.bpm,
        bars: segBars,
        actualDurSec: segDur,
        driftSec: 0,
        brief: segTexts || cueSpec.brief || `Part ${k + 1} of ${cueSpec.name}`,
      });
      curT += segDur;
    }
  }

  const mappedHits = allHits
    .sort((a, b) => a.timeSec - b.timeSec)
    .map((h) => {
      const offsetSec = Number(Math.max(0, h.timeSec - startSec).toFixed(3));
      const { bar, beat } = mapTimeToBarBeat(offsetSec, grid.meter, grid.bpm, grid.bars);
      return {
        timeSec: Number(h.timeSec.toFixed(3)),
        offsetSec,
        bar,
        beat,
        name: h.name,
        kind: h.kind || 'cue',
        ...(h.musical ? { musical: true } : {}),
        note: h.note,
      };
    });

  const mappedSpeech = allSpeech.map((sw) => {
    const startOffsetSec = Number(Math.max(0, sw.startSec - startSec).toFixed(3));
    const endOffsetSec = Number(Math.max(startOffsetSec, sw.endSec - startSec).toFixed(3));
    const st = mapTimeToBarBeat(startOffsetSec, grid.meter, grid.bpm, grid.bars);
    const en = mapTimeToBarBeat(endOffsetSec, grid.meter, grid.bpm, grid.bars);
    return {
      startSec: Number(sw.startSec.toFixed(3)),
      endSec: Number(sw.endSec.toFixed(3)),
      startOffsetSec,
      endOffsetSec,
      startBar: st.bar,
      endBar: en.bar,
      text: sw.text,
    };
  });

  const mappedActors = allActors.map((a) => {
    const offsetStartSec = Number(Math.max(0, a.startSec - startSec).toFixed(3));
    const offsetEndSec = Number(Math.max(offsetStartSec, a.endSec - startSec).toFixed(3));
    const st = mapTimeToBarBeat(offsetStartSec, grid.meter, grid.bpm, grid.bars);
    const en = mapTimeToBarBeat(offsetEndSec, grid.meter, grid.bpm, grid.bars);
    return {
      who: a.who,
      startSec: Number(a.startSec.toFixed(3)),
      endSec: Number(a.endSec.toFixed(3)),
      offsetStartSec,
      offsetEndSec,
      startBar: st.bar,
      startBeat: st.beat,
      endBar: en.bar,
      endBeat: en.beat,
      peakEnergy: a.peakEnergy,
      ...(a.musical ? { musical: true } : {}),
      ...(a.sound ? { sound: a.sound } : {}),
    };
  });

  // Compute average energy from actors / hits if not explicitly provided
  const defaultEnergy = mappedActors.length
    ? Math.min(1, Number((mappedActors.reduce((s, a) => s + a.peakEnergy, 0) / mappedActors.length).toFixed(2)))
    : (mappedHits.length > 0 ? 0.6 : 0.4);

  return CueEntrySchema.parse({
    id: cueSpec.id || `cue_${String(index).padStart(2, '0')}`,
    index,
    name: cueSpec.name || `Cue ${index}`,
    kind: 'music',
    startSec,
    endSec,
    targetDurSec,
    fadeInSec: cueSpec.fadeInSec ?? 0.35,
    fadeOutSec: cueSpec.fadeOutSec ?? 1.0,
    gain: cueSpec.gain ?? 0.8,
    meter: grid.meter,
    tempo: grid.tempo,
    bpm: grid.bpm,
    bars: grid.bars,
    actualDurSec: grid.actualDurSec,
    driftSec: grid.driftSec,
    key: cueSpec.key || 'C',
    mood: cueSpec.mood || (speechRatio > 0.45 ? 'underscore / conversational' : 'expressive'),
    energy: cueSpec.energy ?? defaultEnergy,
    speechRatio,
    sceneIds,
    textSummary: textParts.join(' | '),
    brief: cueSpec.brief || textParts.join(' | ') || `Score ${cueSpec.name}`,
    hitPoints: mappedHits,
    speechWindows: mappedSpeech,
    actors: mappedActors,
    segments,
  });
}

/**
 * Load a timeline file (timeline.json, choreography.v1.1.json, or spotting-sheet.json)
 * and compile a deterministic canonical SpottingSheet.
 *
 * @param {string} sourcePath - Path to JSON file
 * @param {Object} [options={}]
 * @param {'underscore'|'concert'} [options.profile] - Override auto-detected profile
 * @param {'per-cue'|'continuous'} [options.mode] - Override auto-detected mode
 * @param {string} [options.title] - Override title
 * @param {string} [options.musicalBrief] - Extra user brief/motifs/instructions
 * @param {boolean} [options.includeBonus=false] - Include optional bonus scene
 * @param {number} [options.defaultBpm] - Preferred base tempo for bar-grid solving
 * @param {Array<Object>} [options.cueSpecs] - Optional explicit cue definitions (e.g. from AI spotter)
 * @returns {{ sheet: Object, rawScenes: Array<Object>, sourceFormat: string }}
 */
export function buildSpottingSheetFromFile(sourcePath, options = {}) {
  const absPath = path.resolve(sourcePath);
  const raw = JSON.parse(fs.readFileSync(absPath, 'utf8'));
  const format = detectTimelineFormat(raw);

  if (format === 'spotting-sheet') {
    const parsed = SpottingSheetSchema.parse({
      ...raw,
      sourcePath: absPath,
      profile: options.profile || raw.profile,
      mode: options.mode || raw.mode,
      musicalBrief: options.musicalBrief || raw.musicalBrief || '',
    });
    return { sheet: parsed, rawScenes: [], sourceFormat: format };
  }

  let extracted;
  let title = options.title || path.basename(absPath, path.extname(absPath));

  if (format === 'timeline') {
    extracted = extractTimelineScenes(raw, { includeBonus: Boolean(options.includeBonus) });
    if (!options.title && raw.title) title = raw.title;
  } else {
    // choreography.v1.1.json — auto-discover companion .ghostty.json if present
    let ghosttyPlan = null;
    const ghosttyPath = absPath.replace(/\.json$/, '.ghostty.json');
    if (fs.existsSync(ghosttyPath)) {
      try { ghosttyPlan = JSON.parse(fs.readFileSync(ghosttyPath, 'utf8')); } catch {}
    }
    extracted = extractChoreographyScenes(raw, ghosttyPlan);
    if (!options.title && (raw.metadata?.title || raw.metadata?.name)) {
      title = raw.metadata.title || raw.metadata.name;
    }
  }

  const { scenes, totalDurationSec, fps, defaultBpm: extractedBpm } = extracted;
  const hasSpeech = scenes.some((s) => (s.speechWindows?.length || 0) > 0 || (s.words?.length || 0) > 0);
  const profile = options.profile || (hasSpeech ? 'underscore' : 'concert');
  // Always default to continuous segmented composition so every scene continues
  // directly from all prior scenes' actual ABC via segmentedPrompt + one orchestrator pass.
  const mode = options.mode || 'continuous';
  const baseBpm = options.defaultBpm || extractedBpm || (profile === 'underscore' ? 96 : 120);

  let cueSpecs = options.cueSpecs;
  if (!cueSpecs || cueSpecs.length === 0) {
    // Default deterministic 1-cue-per-scene mapping (clean, exact, zero hardcoding)
    cueSpecs = scenes.map((s, idx) => ({
      id: `cue_${String(idx + 1).padStart(2, '0')}_${String(s.id).replace(/[^a-zA-Z0-9_-]/g, '')}`,
      name: s.name,
      kind: 'music',
      startSec: s.startSec,
      endSec: s.endSec,
      meter: '4/4',
      preferredBpm: baseBpm,
      key: 'C',
    }));
  }

  const cues = cueSpecs.map((spec, idx) => compileCueFromScenes(spec, scenes, idx + 1));

  const sheet = SpottingSheetSchema.parse({
    version: SPOTTING_SHEET_VERSION,
    title,
    sourcePath: absPath,
    sourceFormat: format,
    profile,
    mode,
    fps,
    totalDurationSec: Number(totalDurationSec.toFixed(3)),
    hasSpeech,
    musicalBrief: options.musicalBrief || '',
    cues,
  });

  return { sheet, rawScenes: scenes, sourceFormat: format };
}

/**
 * Format a SpottingSheet into a crisp human-readable markdown document for inspection.
 * @param {Object} sheet
 * @returns {string}
 */
export function formatSpottingSheetMarkdown(sheet) {
  const lines = [
    `# Spotting Sheet: ${sheet.title}`,
    '',
    `- **Source:** \`${sheet.sourcePath || 'inline'}\` (\`${sheet.sourceFormat}\`)`,
    `- **Total Duration:** ${sheet.totalDurationSec.toFixed(2)}s (${Math.floor(sheet.totalDurationSec / 60)}:${String(Math.round(sheet.totalDurationSec % 60)).padStart(2, '0')})`,
    `- **Profile:** \`${sheet.profile}\` | **Mode:** \`${sheet.mode}\` | **Speech Detected:** ${sheet.hasSpeech ? 'yes' : 'no'}`,
    `- **Cues:** ${sheet.cues.filter((c) => c.kind === 'music').length} musical + ${sheet.cues.filter((c) => c.kind === 'tacet').length} tacet`,
    '',
  ];

  if (sheet.musicalBrief) {
    lines.push('## Musical Brief', '', sheet.musicalBrief, '');
  }

  lines.push(
    '## Cue Table',
    '',
    '| # | Cue ID | Kind | Start → End | Target | Grid (Bars @ BPM) | Drift | Speech% | Hits | Actors |',
    '|---|--------|------|-------------|--------|-------------------|-------|---------|------|--------|'
  );

  for (const c of sheet.cues) {
    const gridStr = c.kind === 'tacet' ? 'TACET' : `${c.bars}b ${c.meter} @ ${c.bpm}`;
    const driftStr = c.kind === 'tacet' ? '—' : `${c.driftSec >= 0 ? '+' : ''}${c.driftSec.toFixed(2)}s`;
    const actorList = [...new Set(c.actors.map((a) => a.who))].join(', ') || '—';
    const hitList = c.hitPoints.map((h) => `${h.name}@b${h.bar}`).slice(0, 4).join(', ') || '—';
    lines.push(
      `| ${c.index} | \`${c.id}\` | ${c.kind} | ${c.startSec.toFixed(2)}s → ${c.endSec.toFixed(2)}s | ${c.targetDurSec.toFixed(2)}s | ${gridStr} | ${driftStr} | ${Math.round(c.speechRatio * 100)}% | ${hitList} | ${actorList} |`
    );
  }

  lines.push('', '## Detailed Cue Breakdown', '');
  for (const c of sheet.cues) {
    lines.push(`### ${c.index}. ${c.name} (\`${c.id}\`) — ${c.startSec.toFixed(2)}s → ${c.endSec.toFixed(2)}s (${c.targetDurSec.toFixed(2)}s)`);
    if (c.kind === 'tacet') {
      lines.push(`- **TACET (Silence):** ${c.brief}`, '');
      continue;
    }
    lines.push(`- **Grid:** ${c.bars} bars in \`${c.meter}\` @ \`${c.tempo}\` (compiled ${c.actualDurSec.toFixed(2)}s, drift ${c.driftSec >= 0 ? '+' : ''}${c.driftSec.toFixed(2)}s) | Key: \`${c.key}\` | Mood: ${c.mood} | Energy: ${c.energy}`);
    if (c.textSummary) lines.push(`- **Scene Text:** ${c.textSummary}`);
    if (c.brief && c.brief !== c.textSummary) lines.push(`- **Scoring Brief:** ${c.brief}`);
    if (c.hitPoints.length) {
      lines.push(`- **Hit Points:** ${c.hitPoints.map((h) => `Bar ${h.bar} Beat ${h.beat} (+${h.offsetSec.toFixed(2)}s): ${h.name} [${h.kind}]`).join('; ')}`);
    }
    if (c.speechWindows.length) {
      lines.push(`- **Dialogue Pockets (${Math.round(c.speechRatio * 100)}%):** ${c.speechWindows.map((w) => `Bars ${w.startBar}–${w.endBar} (+${w.startOffsetSec.toFixed(1)}s..+${w.endOffsetSec.toFixed(1)}s)`).join(', ')}`);
    }
    if (c.actors.length) {
      lines.push(`- **Active Voices/Actors:** ${c.actors.map((a) => `${a.who} (Bars ${a.startBar}–${a.endBar}, peak ${a.peakEnergy})`).join(', ')}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * Format one cue's locked timing, hit-point coordinates, dialogue pockets, and
 * actor activity into a prompt block for CompositionAgent / QA / Orchestrator.
 *
 * @param {Object} cue
 * @param {Object} [sheet]
 * @returns {string}
 */
export function formatCuePromptConstraints(cue, sheet = null) {
  const lines = [
    `## TIMELINE CUE LOCK: "${cue.name}" (${cue.id})`,
    `- Picture span: ${cue.startSec.toFixed(2)}s → ${cue.endSec.toFixed(2)}s (target duration: ${cue.targetDurSec.toFixed(2)}s)`,
    `- Locked musical grid: EXACTLY ${cue.bars} bars in M:${cue.meter} at Q:${cue.tempo} (compiled target: ${cue.actualDurSec.toFixed(2)}s)`,
    `- Key: K:${cue.key} | Mood: ${cue.mood} | Energy: ${cue.energy}/1.0`,
    `- ANTI-DRIFT MANDATE (CRITICAL): Do NOT use %%ENSEMBLE voice >0, %%PNEUMA humanize/drift/rubato, or any tempo-altering directive that shifts track durations. Every voice MUST remain strictly bar-locked (%%ENSEMBLE voice 0 if used) so compiled MIDI duration matches ${cue.targetDurSec.toFixed(2)}s with trackAlignmentRatio >= 0.98.`,
  ];

  const foregroundMusical = (cue.actors || []).filter((a) => a.musical);
  const nonMusicalActors = (cue.actors || []).filter((a) => !a.musical);
  const musicalHits = (cue.hitPoints || []).filter((h) => h.musical);

  if (sheet?.profile === 'underscore') {
    if ((cue.speechRatio ?? 0) < 0.05 && (cue.speechWindows?.length || 0) === 0) {
      lines.push(
        `- INSTRUMENTAL / CONCERT SPOTLIGHT (0% spoken dialogue): There is NO voice narration in this span! Own the entire soundstage with full dynamic range (!mp!–!ff!), expressive foreground solos, crisp rhythm, and decisive cadences.`
      );
    } else if (foregroundMusical.length > 0 || musicalHits.length > 0) {
      lines.push(
        `- HYBRID UNDERSCORE + FOREGROUND OWNERSHIP: Stay transparent (!pp!–!mp!, clear vocal midrange) ONLY inside the Spoken Dialogue Windows below. The instant a FOREGROUND MUSICAL PERFORMANCE SLOT or musical hit point begins, there is ZERO spoken voice and ZERO pre-recorded music in the audio stems — YOUR SCORE IS THE ENTIRE SOUND! Step boldly forward (!mf!–!ff!) and actually PERFORM the on-screen instrument/melody/drums cleanly on those exact bars and beats.`
      );
    } else {
      lines.push(
        `- UNDERSCORE DISCIPLINE: This cue underscores spoken narration / picture (${Math.round(cue.speechRatio * 100)}% active dialogue). Keep textures transparent (chamber voicing, clear midrange 300Hz–3kHz under dialogue, !pp!–!mp! during speech windows, blooming gently into !mp!–!mf! during open holds/transitions). Never brickwall all voices at !ff!/!fff! over narration.`
      );
    }
  }

  if (cue.textSummary) {
    lines.push(`- Scene text / narration: ${cue.textSummary}`);
  }
  if (cue.brief && cue.brief !== cue.textSummary) {
    lines.push(`- Dramatic direction: ${cue.brief}`);
  }
  if (foregroundMusical.length) {
    lines.push('- FOREGROUND MUSICAL PERFORMANCE SLOTS (NO VOICE / NO STEM MUSIC — YOU OWN THE PERFORMANCE HERE!):');
    for (const a of foregroundMusical) {
      const sb = a.startBeat != null ? ` Beat ${a.startBeat}` : '';
      const eb = a.endBeat != null ? ` Beat ${a.endBeat}` : '';
      const label = a.sound ? `${a.sound} [${a.who}]` : a.who;
      lines.push(`  • ${label}: Bar ${a.startBar}${sb} → Bar ${a.endBar}${eb} (+${a.offsetStartSec.toFixed(2)}s..+${a.offsetEndSec.toFixed(2)}s, dur ${(a.endSec - a.startSec).toFixed(2)}s)`);
    }
  }
  if (cue.hitPoints?.length) {
    lines.push('- Exact Hit Points (land rhythmic/harmonic accents precisely on these bars/beats):');
    for (const h of cue.hitPoints) {
      const mTag = h.musical ? ' [FOREGROUND MUSICAL HIT — PLAY IT!]' : '';
      lines.push(`  • Bar ${h.bar}, Beat ${h.beat} (+${h.offsetSec.toFixed(2)}s): "${h.name}" (${h.kind})${mTag}${h.note ? ` — ${h.note}` : ''}`);
    }
  }
  if (cue.speechWindows?.length) {
    lines.push('- Active Spoken Dialogue Windows (duck accompaniment density & stay out of vocal midrange):');
    for (const sw of cue.speechWindows) {
      lines.push(`  • Bars ${sw.startBar}–${sw.endBar} (+${sw.startOffsetSec.toFixed(2)}s to +${sw.endOffsetSec.toFixed(2)}s)${sw.text ? `: "${sw.text.slice(0, 120)}"` : ''}`);
    }
  }
  if (nonMusicalActors.length) {
    lines.push('- Active On-Screen Spoken/SFX Characters:');
    for (const a of nonMusicalActors) {
      lines.push(`  • ${a.who}: Bars ${a.startBar}–${a.endBar} (+${a.offsetStartSec.toFixed(2)}s..+${a.offsetEndSec.toFixed(2)}s, peak ${a.peakEnergy})`);
    }
  }

  return lines.join('\n');
}

/**
 * Compile a SpottingSheet + unified ensemble into ONE continuous, drift-compensated
 * multi-segment `segmentPlan` for `generateMusicWithAgent()`.
 *
 * Key guarantees:
 * 1. Accounts for inter-scene gaps (e.g. page turns) and tracks cumulative compiled
 *    wall-clock time (`cursorSec`) so rounding error on cue `i` is compensated in
 *    cue `i+1` — zero cumulative drift over long multi-scene timelines.
 * 2. Marks `kind === 'tacet'` cues with `isTacet: true` so `generateMusicWithAgent()`
 *    synthesizes exact deterministic silence with zero LLM calls while keeping them
 *    in the segment sequence for downstream context.
 * 3. Splits long cues (> 24 bars) cleanly into sub-segments so every call fits easily
 *    inside `SEGMENT_VOICE_BARS`, and annotates every segment with incoming/outgoing
 *    scene handoffs (previous key/mood, next key/meter/tempo/mood).
 *
 * @param {Object} sheet - Validated SpottingSheet
 * @param {Object} ensemble - Unified ensemble plan `{ title, key, styleNotes, voices }`
 * @param {Object} [options={}]
 * @param {number} [options.maxBarsPerSegment=24]
 * @returns {{ segmentPlan: Object, totalTargetSec: number, totalCompiledSec: number, segmentTimings: Array<Object> }}
 */
export function buildContinuousSegmentPlan(sheet, ensemble, options = {}) {
  const { maxBarsPerSegment = 24 } = options;
  const cues = sheet.cues || [];
  if (cues.length === 0) {
    throw new Error('Cannot build continuous segment plan from an empty spotting sheet');
  }

  const firstStartSec = cues[0].startSec;
  const finalEndSec = cues[cues.length - 1].endSec;
  const totalTargetSec = Number((finalEndSec - firstStartSec).toFixed(3));

  let cursorSec = firstStartSec;
  const allSegments = [];
  const segmentTimings = [];

  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    const prevCue = i > 0 ? cues[i - 1] : null;
    const nextCue = i < cues.length - 1 ? cues[i + 1] : null;

    // Span runs cleanly to nextCue.startSec so page-turn / transition pauses never
    // accumulate clock skew across a continuous score.
    const spanEndSec = nextCue ? Math.max(cue.endSec, nextCue.startSec) : cue.endSec;
    const trailingGapSec = Number(Math.max(0, spanEndSec - cue.endSec).toFixed(3));
    const compensatedDurSec = Math.max(2, spanEndSec - cursorSec);

    const meter = cue.kind === 'tacet' ? '4/4' : (cue.meter || '4/4');
    const preferredBpm = cue.kind === 'tacet' ? 60 : (cue.lockedBpm || cue.bpm || 96);
    const grid = cue.lockedBpm
      ? solveBarGrid(compensatedDurSec, { meter, preferredBpm: cue.lockedBpm, minBpm: cue.lockedBpm, maxBpm: cue.lockedBpm })
      : solveBarGrid(compensatedDurSec, { meter, preferredBpm });
    const secPerBar = (quarterBeatsPerBar(grid.meter) * 60) / grid.bpm;
    const cueKey = cue.kind === 'tacet' ? (prevCue?.key || ensemble.key || 'C') : (cue.key || ensemble.key || 'C');

    const segStartSec = Number(cursorSec.toFixed(3));
    const segActualEndSec = Number((cursorSec + grid.actualDurSec).toFixed(3));

    if (cue.kind === 'tacet') {
      const segEntry = {
        cueId: cue.id,
        name: `${cue.name} [TACET — SILENCE]`,
        bars: grid.bars,
        meter: grid.meter,
        key: cueKey,
        tempo: grid.tempo,
        bpm: grid.bpm,
        isTacet: true,
        startSec: segStartSec,
        endSec: segActualEndSec,
        targetEndSec: spanEndSec,
        brief: `TACET / COMPLETE SILENCE (${compensatedDurSec.toFixed(2)}s, ${cue.startSec.toFixed(2)}s → ${spanEndSec.toFixed(2)}s): ${cue.brief}`,
      };
      allSegments.push(segEntry);
      segmentTimings.push({
        segmentIndex: allSegments.length,
        cueId: cue.id,
        name: segEntry.name,
        kind: 'tacet',
        startSec: segStartSec,
        endSec: segActualEndSec,
        targetEndSec: spanEndSec,
        driftSec: Number((segActualEndSec - spanEndSec).toFixed(3)),
        bars: grid.bars,
        meter: grid.meter,
        key: cueKey,
        tempo: grid.tempo,
      });
      cursorSec += grid.actualDurSec;
      continue;
    }

    // Re-map cue hit points, speech windows, and actors onto the drift-compensated bar grid
    const recomputedCue = {
      ...cue,
      startSec: segStartSec,
      endSec: spanEndSec,
      targetDurSec: Number(compensatedDurSec.toFixed(3)),
      meter: grid.meter,
      tempo: grid.tempo,
      bpm: grid.bpm,
      bars: grid.bars,
      actualDurSec: grid.actualDurSec,
      driftSec: Number((segActualEndSec - spanEndSec).toFixed(3)),
      hitPoints: (cue.hitPoints || []).map((h) => {
        const offsetSec = Number(Math.max(0, h.timeSec - segStartSec).toFixed(3));
        const { bar, beat } = mapTimeToBarBeat(offsetSec, grid.meter, grid.bpm, grid.bars);
        return { ...h, offsetSec, bar, beat };
      }),
      speechWindows: (cue.speechWindows || []).map((sw) => {
        const sOff = Number(Math.max(0, sw.startSec - segStartSec).toFixed(3));
        const eOff = Number(Math.max(sOff, sw.endSec - segStartSec).toFixed(3));
        const st = mapTimeToBarBeat(sOff, grid.meter, grid.bpm, grid.bars);
        const en = mapTimeToBarBeat(eOff, grid.meter, grid.bpm, grid.bars);
        return { ...sw, startOffsetSec: sOff, endOffsetSec: eOff, startBar: st.bar, endBar: en.bar };
      }),
      actors: (cue.actors || []).map((a) => {
        const sOff = Number(Math.max(0, a.startSec - segStartSec).toFixed(3));
        const eOff = Number(Math.max(sOff, a.endSec - segStartSec).toFixed(3));
        const st = mapTimeToBarBeat(sOff, grid.meter, grid.bpm, grid.bars);
        const en = mapTimeToBarBeat(eOff, grid.meter, grid.bpm, grid.bars);
        return { ...a, offsetStartSec: sOff, offsetEndSec: eOff, startBar: st.bar, startBeat: st.beat, endBar: en.bar, endBeat: en.beat };
      }),
    };

    const handoffLines = [];
    if (prevCue) {
      handoffLines.push(
        prevCue.kind === 'tacet'
          ? `- INCOMING TRANSITION: Emerging directly out of SILENCE / TACET ("${prevCue.name}") — enter cleanly with intentional dynamic contour.`
          : `- INCOMING TRANSITION: Continues directly from "${prevCue.name}" (K:${prevCue.key}, M:${prevCue.meter}, Q:${prevCue.tempo}) — connect voice-leading, register, and motif continuity seamlessly from the preceding bars in THE SCORE SO FAR.`
      );
    }
    if (nextCue) {
      handoffLines.push(
        nextCue.kind === 'tacet'
          ? `- OUTGOING TRANSITION: Leads directly into SILENCE / TACET ("${nextCue.name}") — shape the final bar to land cleanly into complete stillness.`
          : `- OUTGOING TRANSITION: Leads directly into "${nextCue.name}" (K:${nextCue.key}, M:${nextCue.meter}, Q:${nextCue.tempo}, mood: ${nextCue.mood})${trailingGapSec > 0.25 ? ` across a ${trailingGapSec.toFixed(2)}s scene breath/turn in the final beat(s)` : ''} — set up a musical bridge/pivot on the final bar.`
      );
    }

    const numParts = grid.bars > maxBarsPerSegment ? Math.ceil(grid.bars / maxBarsPerSegment) : 1;
    const baseBars = Math.floor(grid.bars / numParts);
    const remBars = grid.bars % numParts;
    let partBarOffset = 0;

    for (let p = 0; p < numParts; p++) {
      const partBars = baseBars + (p < remBars ? 1 : 0);
      const partStartBar = partBarOffset + 1;
      const partEndBar = partBarOffset + partBars;
      const partStartSec = Number((cursorSec + partBarOffset * secPerBar).toFixed(3));
      const partEndSec = Number((cursorSec + partEndBar * secPerBar).toFixed(3));
      const partLabel = numParts > 1 ? `${cue.name} (Part ${p + 1}/${numParts})` : cue.name;

      // Filter cue constraints to this part's local bar window (1..partBars)
      const partCue = {
        ...recomputedCue,
        name: partLabel,
        startSec: partStartSec,
        endSec: partEndSec,
        targetDurSec: Number((partBars * secPerBar).toFixed(3)),
        bars: partBars,
        actualDurSec: Number((partBars * secPerBar).toFixed(3)),
        hitPoints: recomputedCue.hitPoints
          .filter((h) => h.bar >= partStartBar && h.bar <= partEndBar)
          .map((h) => ({ ...h, bar: h.bar - partBarOffset, offsetSec: Number(Math.max(0, h.timeSec - partStartSec).toFixed(3)) })),
        speechWindows: recomputedCue.speechWindows
          .filter((sw) => sw.endBar >= partStartBar && sw.startBar <= partEndBar)
          .map((sw) => ({
            ...sw,
            startBar: Math.max(1, sw.startBar - partBarOffset),
            endBar: Math.min(partBars, sw.endBar - partBarOffset),
          })),
        actors: recomputedCue.actors
          .filter((a) => a.endBar >= partStartBar && a.startBar <= partEndBar)
          .map((a) => ({
            ...a,
            offsetStartSec: Number(Math.max(0, a.startSec - partStartSec).toFixed(3)),
            offsetEndSec: Number(Math.max(0, a.endSec - partStartSec).toFixed(3)),
            startBar: Math.max(1, a.startBar - partBarOffset),
            startBeat: a.startBar < partStartBar ? 1 : a.startBeat,
            endBar: Math.min(partBars, a.endBar - partBarOffset),
            endBeat: a.endBar > partEndBar ? quarterBeatsPerBar(grid.meter) : a.endBeat,
          })),
      };

      const partBrief = [
        formatCuePromptConstraints(partCue, sheet),
        ...(p === 0 && handoffLines.length ? [handoffLines[0]] : []),
        ...(p === numParts - 1 && handoffLines.length > (prevCue ? 1 : 0) ? [handoffLines[handoffLines.length - 1]] : []),
      ].join('\n');

      allSegments.push({
        cueId: cue.id,
        name: partLabel,
        bars: partBars,
        meter: grid.meter,
        key: cueKey,
        tempo: grid.tempo,
        bpm: grid.bpm,
        isTacet: false,
        startSec: partStartSec,
        endSec: partEndSec,
        targetEndSec: p === numParts - 1 ? spanEndSec : partEndSec,
        brief: partBrief,
      });

      segmentTimings.push({
        segmentIndex: allSegments.length,
        cueId: cue.id,
        name: partLabel,
        kind: 'music',
        startSec: partStartSec,
        endSec: partEndSec,
        targetEndSec: p === numParts - 1 ? spanEndSec : partEndSec,
        driftSec: Number((partEndSec - (p === numParts - 1 ? spanEndSec : partEndSec)).toFixed(3)),
        bars: partBars,
        meter: grid.meter,
        key: cueKey,
        tempo: grid.tempo,
      });

      partBarOffset += partBars;
    }

    cursorSec += grid.actualDurSec;
  }

  const firstMusicSeg = allSegments.find((s) => !s.isTacet) || allSegments[0];
  const segmentPlan = {
    title: ensemble.title || sheet.title,
    meter: firstMusicSeg.meter || '4/4',
    unitNoteLength: '1/8',
    key: firstMusicSeg.key || ensemble.key || 'C',
    voices: ensemble.voices,
    segments: allSegments,
  };

  return {
    segmentPlan,
    totalTargetSec,
    totalCompiledSec: Number((cursorSec - firstStartSec).toFixed(3)),
    segmentTimings,
  };
}

/**
 * Extract the last `numBars` bars of each voice from an ABC composition so a
 * subsequent explicit per-cue call sees the exact musical ending of the prior cue.
 *
 * @param {string} abcText
 * @param {number} [numBars=4]
 * @returns {string}
 */
export function extractLastBarsAbc(abcText, numBars = 4) {
  if (!abcText || typeof abcText !== 'string') return '';
  const blocks = abcText.split(/(?=^\[V:)/m);
  const voiceTails = new Map();
  for (const blk of blocks) {
    const hdr = blk.match(/^\[V:([^\s\]]+)/);
    if (!hdr) continue;
    const id = hdr[1];
    const musicLines = blk
      .split('\n')
      .slice(1)
      .filter((l) => {
        const t = l.trim();
        return t && !t.startsWith('%') && !/^[A-Za-z]:/.test(t);
      });
    const raw = musicLines.join(' ');
    const bars = raw
      .split('|')
      .map((b) => b.trim())
      .filter(Boolean);
    if (bars.length > 0) {
      voiceTails.set(id, bars.slice(-numBars).join(' | ') + ' |');
    }
  }
  return [...voiceTails.entries()].map(([id, tail]) => `[V:${id}] ${tail}`).join('\n');
}

export default {
  SPOTTING_SHEET_VERSION,
  SpottingSheetSchema,
  CueEntrySchema,
  quarterBeatsPerBar,
  solveBarGrid,
  mapTimeToBarBeat,
  detectTimelineFormat,
  mergeWordWindows,
  extractTimelineScenes,
  extractChoreographyScenes,
  compileCueFromScenes,
  buildSpottingSheetFromFile,
  buildContinuousSegmentPlan,
  extractLastBarsAbc,
  formatSpottingSheetMarkdown,
  formatCuePromptConstraints,
};
