/**
 * SuperCollider LLM-Native Score Conductor Agent (`sc3-v1.1`).
 *
 * Reads EVERY inline score annotation (`"^..."`) and `%` comment across the entire
 * movement (chunked in bar windows with ZERO hard cap and ZERO rigid syntax forced
 * on the composer LLM!), distinguishes genuine sonic/playing cues from pure editorial
 * harmonic labels (e.g. "Ger.6", "V7", "N6", "I6/4"), and compiles them into exact
 * bar-locked SC3 `timeCues` & `automationRamps`:
 *   - `detune`     -> per-voice `vDetune[vi]` (summed onto `vPb[vi]` via `mcPbSum`)
 *   - `bankSwitch` -> live `activeBank[vi]` swap (validated against studio catalog, auto-preloaded!)
 *   - `gateScale`  -> live `curGateScale[vi]` sustain multiplier ("choked", "secco", "tenuto")
 *   - `lpf` / `hpf` / `trim` / `fxSend` / `dynEq` / `hardGate` -> voice strip & master drops/filters
 *   - `ramps`      -> smooth `mcCtrlRamp` sweeps across bars (detune sags, filter sweeps, custom FX/macros)
 */

import { generateText, Output } from 'ai';
import { z } from 'zod';
import { getAnthropic, getModel } from '../../utils/llm-client.js';
import { formatAssetLoudnessTelemetryForPrompt } from '../../sc3/wav-loudness-calibration.js';

const CONDUCTOR_CUE_SCHEMA = z.object({
  vi: z.number().int().min(-1).describe('0-based voice index, or -1 ONLY for global hardGate'),
  barStart: z.number().int().min(1).describe('1-based global bar number where cue starts'),
  barEnd: z.number().int().min(1).describe('1-based global bar number where cue ends (inclusive)'),
  action: z.enum([
    'detune',
    'bankSwitch',
    'gateScale',
    'lpf',
    'hpf',
    'trim',
    'fxSend',
    'dynEq',
    'hardGate',
  ]),
  value: z
    .number()
    .nullable()
    .describe(
      'Numeric target value for detune (semitones, e.g. -0.30 for -30c sag), gateScale (0.15..2.0), lpf (180..18500 Hz), hpf (24..4200 Hz), trim (0.0..2.2; 0.0=true mute/drop), fxSend (0.0..1.0; 0.0=bone dry), dynEq (0..1), hardGate (0=silence). Null for bankSwitch.'
    ),
  bank: z
    .string()
    .nullable()
    .describe('For bankSwitch ONLY: verbatim studio WAV bank name from the provided catalog (NEVER harmonium). Null otherwise.'),
  holdUntilChanged: z
    .boolean()
    .describe('If true, do NOT reset at barEnd (state persists until a later cue changes it); if false, reset cleanly after barEnd.'),
  reason: z.string().describe('Short quote of the exact score directive(s) this cue realizes'),
});

const CONDUCTOR_RAMP_SCHEMA = z.object({
  targetKind: z.enum(['strip', 'fx', 'voiceMacro', 'global']),
  targetId: z.string().describe('For strip/voiceMacro: 0-based voice index string e.g. "2"; for fx: exact chain id; for global: "global"'),
  param: z
    .string()
    .describe('For strip: detune|lpf|hpf|trim|pan|fxSend|dynEq; for fx: amt|paramA|paramB; for voiceMacro: macroA|macroB; for global: fxAmt|fxDecay|glueAmt|mbSubDepth|hardGate'),
  barStart: z.number().int().min(1),
  barEnd: z.number().int().min(1),
  startVal: z.number(),
  endVal: z.number(),
  resetVal: z.number().nullable().describe('Value to restore right after barEnd, or null to hold endVal'),
  curve: z.enum(['lin', 'exp']),
  reason: z.string().describe('Short quote of the exact score directive(s) this ramp realizes'),
});

const CONDUCTOR_CHUNK_SCHEMA = z.object({
  cues: z.array(CONDUCTOR_CUE_SCHEMA).max(160),
  ramps: z.array(CONDUCTOR_RAMP_SCHEMA).max(80),
  ignoredEditorialCount: z.number().int().min(0).describe('Count of pure harmonic/formal labels (e.g. Ger.6, V7, N6, A/B markers) intentionally ignored'),
  summary: z.string().describe('1-2 sentence summary of the musical/sonic performance cues compiled in this window'),
});

const BANK_SWITCH_CAPABLE_ARCHETYPES = new Set([
  'acousticSus',
  'pluckedMallet',
  'contrabassReed',
  'growlBass',
  'pitchSnare',
  'tunedKick',
  'anvil',
]);

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function sanitizeSym(raw) {
  return String(raw || '')
    .replace(/^\\/, '')
    .replace(/[^A-Za-z0-9_]/g, '');
}

/**
 * Losslessly deduplicate identical `(approxBar, vi, normalizedText)` directives
 * and split all directives into chronological windows of `chunkSize`.
 */
export function chunkScoreDirectives(allDirectives = [], chunkSize = 140) {
  if (!Array.isArray(allDirectives) || allDirectives.length === 0) return [];
  const seen = new Set();
  const clean = [];
  for (const d of allDirectives) {
    const txt = String(d?.text || '').trim();
    if (txt.length < 2) continue;
    const key = `${d.approxBar ?? 1}|${d.vi ?? -1}|${txt.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    clean.push(d);
  }
  clean.sort((a, b) => (a.approxBar || 1) - (b.approxBar || 1) || (a.lineNum || 0) - (b.lineNum || 0));
  if (clean.length === 0) return [];

  const chunks = [];
  for (let i = 0; i < clean.length; i += chunkSize) {
    const slice = clean.slice(i, i + chunkSize);
    const barMin = slice[0].approxBar || 1;
    const barMax = slice[slice.length - 1].approxBar || barMin;
    chunks.push({ index: chunks.length + 1, barMin, barMax, directives: slice });
  }
  return chunks;
}

/**
 * Pure deterministic validator & wall-clock compiler for Conductor LLM output.
 * Validates all voice indices, banks, FX IDs, parameter ranges, and bar timings,
 * returning SC3-ready `{ timeCues, automationRamps, switchedBanks }`.
 */
export function validateAndCompileConductorOutput({
  rawCues = [],
  rawRamps = [],
  parsedData,
  voices = [],
  customFxChains = [],
  customVoiceDefs = [],
  validBanks = new Set(),
}) {
  const nV = voices.length;
  const barTimes = parsedData?.barTimes || [];
  const byBar = new Map(barTimes.map((bt) => [bt.bar, bt]));
  const firstBar = barTimes[0] || { bar: 1, t0: 0, t1: parsedData?.durationSec || 1 };
  const lastBar = barTimes[barTimes.length - 1] || firstBar;
  const resolveBar = (b) => byBar.get(b) || (b <= 1 ? firstBar : lastBar);

  const validFxIds = new Set((customFxChains || []).map((x) => sanitizeSym(x.id)));
  const customVoiceVis = new Set((customVoiceDefs || []).map((x) => x.vi));
  const switchedBanks = new Set();
  const timeCues = [];
  const automationRamps = [];

  for (const c of rawCues || []) {
    if (!c || typeof c !== 'object') continue;
    const vi = Number(c.vi);
    if (!Number.isInteger(vi)) continue;
    if (c.action === 'hardGate') {
      if (vi !== -1) continue;
    } else if (vi < 0 || vi >= nV) {
      continue;
    }

    const bStart = Math.max(1, Math.round(Number(c.barStart) || 1));
    const bEnd = Math.max(bStart, Math.round(Number(c.barEnd) || bStart));
    const startBt = resolveBar(bStart);
    const endBt = resolveBar(bEnd) || startBt;
    if (!startBt || !endBt) continue;

    const t0 = Number(Math.max(0, startBt.t0 - 0.025).toFixed(3));
    const t1 = c.holdUntilChanged ? null : Number((endBt.t1 + 0.015).toFixed(3));
    const vObj = vi >= 0 ? voices[vi] : null;
    const reason = String(c.reason || `conductor:${c.action}`).slice(0, 140);

    if (c.action === 'bankSwitch') {
      if (!vObj || vObj.archetype === 'drums') continue;
      // Only switch voices that actually read `activeBank` (sampled stock archetypes OR hybrid sample+DSP custom voices)
      const supportsBank =
        vObj.customDef
          ? Boolean(vObj.customUsesBank)
          : BANK_SWITCH_CAPABLE_ARCHETYPES.has(vObj.archetype);
      if (!supportsBank) continue;

      const rawBk = typeof c.bank === 'string' ? c.bank.replace(/\s*\[MIDI[^\]]*\]\s*$/i, '').trim() : '';
      const bk = sanitizeSym(rawBk);
      if (!bk || bk === 'harmonium') continue;
      if (validBanks.size > 0 && !validBanks.has(bk)) continue;

      switchedBanks.add(bk);
      timeCues.push({
        t0,
        t1,
        vi,
        action: 'bankSwitch',
        bank: bk,
        resetBank: vObj.customUsesBank || vObj.bank || null,
        source: 'conductor',
        reason,
      });
      continue;
    }

    if (c.action === 'hardGate') {
      timeCues.push({
        t0,
        t1: Number((endBt.t1 + 0.01).toFixed(3)),
        vi: -1,
        action: 'hardGate',
        value: 0.0,
        resetValue: 1.0,
        source: 'conductor',
        reason,
      });
      continue;
    }

    const numVal = Number(c.value);
    if (!Number.isFinite(numVal)) continue;

    if (c.action === 'detune') {
      const val = Number(clamp(numVal, -24.0, 24.0).toFixed(4));
      if (Math.abs(val) < 0.01 && !c.holdUntilChanged) continue;
      timeCues.push({
        t0,
        t1,
        vi,
        action: 'detune',
        value: val,
        resetValue: 0.0,
        source: 'conductor',
        reason,
      });
    } else if (c.action === 'gateScale') {
      const val = Number(clamp(numVal, 0.15, 2.0).toFixed(3));
      if (Math.abs(val - 1.0) < 0.03 && !c.holdUntilChanged) continue;
      timeCues.push({
        t0,
        t1,
        vi,
        action: 'gateScale',
        value: val,
        resetValue: 1.0,
        source: 'conductor',
        reason,
      });
    } else if (c.action === 'lpf') {
      const val = Number(clamp(numVal, 180.0, 18500.0).toFixed(1));
      timeCues.push({
        t0,
        t1,
        vi,
        action: 'lpf',
        value: val,
        resetValue: 18500.0,
        source: 'conductor',
        reason,
      });
    } else if (c.action === 'hpf') {
      const val = Number(clamp(numVal, 24.0, 4200.0).toFixed(1));
      timeCues.push({
        t0,
        t1,
        vi,
        action: 'hpf',
        value: val,
        resetValue: vObj?.hpf ?? 60.0,
        source: 'conductor',
        reason,
      });
    } else if (c.action === 'trim') {
      const val = Number(clamp(numVal, 0.0, 2.4).toFixed(3));
      timeCues.push({
        t0,
        t1,
        vi,
        action: 'trim',
        value: val,
        resetValue: vObj?.trim ?? 1.0,
        source: 'conductor',
        reason,
      });
    } else if (c.action === 'fxSend') {
      const val = Number(clamp(numVal, 0.0, 1.0).toFixed(3));
      timeCues.push({
        t0,
        t1,
        vi,
        action: 'fxSend',
        value: val,
        resetValue: 0.45,
        source: 'conductor',
        reason,
      });
    } else if (c.action === 'dynEq') {
      const val = Number(clamp(numVal, 0.0, 1.0).toFixed(3));
      timeCues.push({
        t0,
        t1,
        vi,
        action: 'dynEq',
        value: val,
        resetValue: 0.0,
        source: 'conductor',
        reason,
      });
    }
  }

  for (const r of rawRamps || []) {
    if (!r || typeof r !== 'object') continue;
    const bStart = Math.max(1, Math.round(Number(r.barStart) || 1));
    const bEnd = Math.max(bStart, Math.round(Number(r.barEnd) || bStart));
    const startBt = resolveBar(bStart);
    const endBt = resolveBar(bEnd) || startBt;
    if (!startBt || !endBt) continue;

    const t0 = Number(Math.max(0, startBt.t0 - 0.02).toFixed(3));
    const t1 = Number(Math.max(t0 + 0.05, endBt.t1).toFixed(3));
    const startVal = Number(r.startVal);
    const endVal = Number(r.endVal);
    if (!Number.isFinite(startVal) || !Number.isFinite(endVal)) continue;
    const resetVal =
      r.resetVal !== null && r.resetVal !== undefined && Number.isFinite(Number(r.resetVal))
        ? Number(r.resetVal)
        : null;
    const curve = r.curve === 'exp' ? 'exp' : 'lin';
    const reason = String(r.reason || `conductor:${r.targetKind}.${r.param}`).slice(0, 140);

    if (r.targetKind === 'fx') {
      const cleanId = sanitizeSym(r.targetId);
      if (!validFxIds.has(cleanId)) continue;
      if (!['amt', 'paramA', 'paramB'].includes(r.param)) continue;
      automationRamps.push({
        targetKind: 'fx',
        targetId: cleanId,
        param: r.param,
        barStart: bStart,
        barEnd: bEnd,
        t0,
        t1,
        startVal: clamp(startVal, 0.0, 1.0),
        endVal: clamp(endVal, 0.0, 1.0),
        resetVal: resetVal === null ? null : clamp(resetVal, 0.0, 1.0),
        curve,
        source: 'conductor',
        reason,
      });
    } else if (r.targetKind === 'voiceMacro') {
      const vi = parseInt(r.targetId, 10);
      if (!Number.isInteger(vi) || !customVoiceVis.has(vi)) continue;
      if (!['macroA', 'macroB'].includes(r.param)) continue;
      automationRamps.push({
        targetKind: 'voiceMacro',
        targetId: String(vi),
        vi,
        param: r.param,
        barStart: bStart,
        barEnd: bEnd,
        t0,
        t1,
        startVal: clamp(startVal, 0.0, 1.0),
        endVal: clamp(endVal, 0.0, 1.0),
        resetVal: resetVal === null ? null : clamp(resetVal, 0.0, 1.0),
        curve,
        source: 'conductor',
        reason,
      });
    } else if (r.targetKind === 'strip') {
      const vi = parseInt(r.targetId, 10);
      if (!Number.isInteger(vi) || vi < 0 || vi >= nV) continue;
      const bounds = {
        hpf: [24, 4200],
        lpf: [180, 18500],
        trim: [0.0, 2.4],
        pan: [-0.88, 0.88],
        fxSend: [0.0, 1.0],
        dynEq: [0.0, 1.0],
        detune: [-24.0, 24.0],
      }[r.param];
      if (!bounds) continue;
      // Never pan drums or sub-bass off-center
      if (r.param === 'pan' && (voices[vi]?.isSub || voices[vi]?.archetype === 'drums')) continue;
      automationRamps.push({
        targetKind: 'strip',
        targetId: String(vi),
        vi,
        param: r.param,
        barStart: bStart,
        barEnd: bEnd,
        t0,
        t1,
        startVal: clamp(startVal, bounds[0], bounds[1]),
        endVal: clamp(endVal, bounds[0], bounds[1]),
        resetVal: resetVal === null ? null : clamp(resetVal, bounds[0], bounds[1]),
        curve,
        source: 'conductor',
        reason,
      });
    } else if (r.targetKind === 'global') {
      const bounds = {
        fxAmt: [0.0, 1.2],
        fxDecay: [0.35, 0.94],
        glueAmt: [0.0, 0.6],
        mbSubDepth: [0.0, 1.0],
        hardGate: [0.0, 1.0],
      }[r.param];
      if (!bounds) continue;
      automationRamps.push({
        targetKind: 'global',
        targetId: 'global',
        param: r.param,
        barStart: bStart,
        barEnd: bEnd,
        t0,
        t1,
        startVal: clamp(startVal, bounds[0], bounds[1]),
        endVal: clamp(endVal, bounds[0], bounds[1]),
        resetVal: resetVal === null ? null : clamp(resetVal, bounds[0], bounds[1]),
        curve,
        source: 'conductor',
        reason,
      });
    }
  }

  return {
    timeCues,
    automationRamps,
    switchedBanks: [...switchedBanks],
  };
}

/**
 * Merge Conductor cues & ramps cleanly onto Mix Architect cues & ramps,
 * deduplicating identical `(action/param, target, t0)` collisions while preserving
 * Mix Architect's bespoke FX/global structural design.
 */
export function mergeConductorIntoMixPlan({
  existingCues = [],
  existingRamps = [],
  conductorCues = [],
  conductorRamps = [],
}) {
  const cueKeys = new Set(
    existingCues.map((c) => `${c.action}|${c.vi}|${Math.round((c.t0 || 0) * 10)}`)
  );
  const mergedCues = [...existingCues];
  for (const c of conductorCues) {
    const k = `${c.action}|${c.vi}|${Math.round((c.t0 || 0) * 10)}`;
    if (cueKeys.has(k)) continue;
    cueKeys.add(k);
    mergedCues.push(c);
  }
  mergedCues.sort((a, b) => (a.t0 || 0) - (b.t0 || 0));

  const rampKeys = new Set(
    existingRamps.map((r) => `${r.targetKind}|${r.targetId}|${r.param}|${Math.round((r.t0 || 0) * 10)}`)
  );
  const mergedRamps = [...existingRamps];
  for (const r of conductorRamps) {
    const k = `${r.targetKind}|${r.targetId}|${r.param}|${Math.round((r.t0 || 0) * 10)}`;
    if (rampKeys.has(k)) continue;
    rampKeys.add(k);
    mergedRamps.push(r);
  }
  mergedRamps.sort((a, b) => (a.t0 || 0) - (b.t0 || 0));

  return { timeCues: mergedCues, automationRamps: mergedRamps };
}

/**
 * Run the LLM-Native Conductor pass across ALL extracted score directives in `parsedData.allDirectives`.
 * Never imposes rigid syntax on composer scores; interprets natural musical/production markings
 * into concrete bar-locked SC3 performance cues and smooth automation ramps.
 */
export async function conductScoreDirectivesWithAgent({
  parsedData,
  companionCtx,
  voices = [],
  customVoiceDefs = [],
  customFxChains = [],
  validBanks = new Set(),
  catalogBanks = {},
  chunkSize = 140,
  assetLoudnessProfile = null,
}) {
  const allDirectives = parsedData?.allDirectives || parsedData?.performanceDirectives || [];
  const chunks = chunkScoreDirectives(allDirectives, chunkSize);
  if (chunks.length === 0) {
    return {
      timeCues: [],
      automationRamps: [],
      switchedBanks: [],
      directivesRead: 0,
      ignoredEditorialCount: 0,
      summaries: [],
    };
  }

  const anthropic = getAnthropic();
  const model = anthropic(getModel('claude-opus-5-6'), { cacheControl: { type: 'ephemeral' } });

  const customDefByVi = new Map((customVoiceDefs || []).map((d) => [d.vi, d]));
  const voiceInventory = voices
    .map((v) => {
      const bankCapable =
        v.archetype !== 'drums' && (v.customDef ? Boolean(v.customUsesBank) : BANK_SWITCH_CAPABLE_ARCHETYPES.has(v.archetype));
      const cd = customDefByVi.get(v.vi);
      const customNote = v.customDef
        ? ` | customDef=${v.customDef} (macroA: ${cd?.macroADesc || 'intensity'}; macroB: ${cd?.macroBDesc || 'tone'})`
        : '';
      return `vi=${v.vi} | id=${v.id} | name="${v.name}" | arch=${v.archetype} | bank=${v.customUsesBank || v.bank || 'none'} | bankSwitchOK=${bankCapable}${customNote}`;
    })
    .join('\n');

  const fxInventory =
    customFxChains.length > 0
      ? customFxChains
          .map(
            (fx) =>
              `id="${fx.id}" (\\${fx.defName}) | targets=[${(fx.targetVis || []).join(',')}] | defaultAmt=${fx.defaultAmt} | paramA: ${fx.paramADesc || 'depth'} | paramB: ${fx.paramBDesc || 'tone'}`
          )
          .join('\n')
      : '(No bespoke customFxChains in this movement — use strip detune/lpf/hpf/trim/fxSend/gateScale/bankSwitch/global cues.)';

  const segSummary = (parsedData.segments || [])
    .slice(0, 32)
    .map((s) => `Seg ${s.seg}: bars ${s.barStart}-${s.barEnd} (${s.t0}s..${s.t1}s, ${s.bpm} BPM) — ${s.title}`)
    .join('\n');

  // Highlight articulation-relevant banks clearly alongside the full catalog with real MIDI ranges
  const bankList = [...validBanks]
    .filter((b) => b !== 'harmonium')
    .sort()
    .map((b) => {
      const info = catalogBanks?.[b];
      if (info && Number.isFinite(info.min_midi) && Number.isFinite(info.max_midi) && info.max_midi > info.min_midi) {
        return `${b} [MIDI ${Math.round(info.min_midi)}..${Math.round(info.max_midi)}]`;
      }
      return b;
    })
    .join(', ');
  const genreContext = `${companionCtx?.genre || 'Hybrid'} (${companionCtx?.classicalGenre || ''} × ${companionCtx?.modernGenre || ''})`;
  const telemetryNote = assetLoudnessProfile?.totalEventsMeasured > 0
    ? `\n\n${formatAssetLoudnessTelemetryForPrompt(assetLoudnessProfile, voices)}`
    : '';

  const systemPrompt = `You are an elite orchestral & electronic studio CONDUCTOR translating freeform score markings into exact bar-locked SuperCollider 3 performance automation.

PHILOSOPHY:
Composers write natural, poetic, or technical markings in ANY phrasing ("-30c sag", "smear -20c", "all 8 arrays dark", "stopped, bray", "choked", "no kick, no reverb", "drowned sigh", "CUT DEAD", "pizz.", "sul pont.", "muffled underwater", "heavy stamp"). You read EVERY marking in the window and realize every genuine sonic/playing instruction musically, while cleanly IGNORING pure harmonic/formal analysis labels!

STRICT RULES:
1. IGNORE editorial harmonic/theory/form labels (e.g. "Ger.6", "N6", "V7", "I6/4", "ii°7", "IV", "tritone", "Pedal C", "A", "B", "Theme 1", "Exposition", bar-count notes). Count them in \`ignoredEditorialCount\` and emit ZERO cues for them.
2. REALIZE genuine sonic, timbral, pitch, articulation, filter, mute/drop, space, and FX instructions using our live SC3 primitives:
   - PITCH SAGS / TAPE DETUNING (\`detune\` cue or \`strip.detune\` smooth ramp, in SEMITONES!):
     * 100 cents = 1.0 semitone! So "-30c" / "-30c sag" / "sag 30c" = \`-0.30\`; "-20c" = \`-0.20\`; "+15c" = \`+0.15\`; "-50c" = \`-0.50\`.
     * For sustained tape sags or smears across a bar/phrase, emit a \`detune\` cue (or \`strip.detune\` ramp e.g. \`0.0 -> -0.30\` with \`resetVal: 0.0\`)!
     * \`vDetune\` sums cleanly with MIDI pitchbends without overwriting microtones or glissandos.
   - ARTICULATION / TIMBRE SWAPS (\`bankSwitch\` cue, ONLY on voices with \`bankSwitchOK=true\`!):
     * Use ONLY verbatim bank names from the Studio WAV Catalog below (NEVER invent names, NEVER use \`harmonium\`).
     * Examples: "stopped"/"muted"/"con sord." horn -> \`fhorn_mute\`; muted trumpet -> \`trumpet_straight\`; pizzicato strings -> \`violin_pizz\`/\`viola_pizz\`/\`cello_pizz\`/\`contrabass_pizz\`; tremolo violin -> \`violin_trem\`; spic -> \`solo_violin_spic\`; bowed vibes/brake -> \`vibe_bowed\`/\`brake_bowed\`; arco bass -> \`ebass_arco\`; slap bass -> \`slap_bass\`; breath/sigh -> \`breath_inhale\`; shout -> \`shout_mob\`.
     * If no alternate bank fits a playing cue (e.g. "sul pont." on cello or "bray" on horn), realize it via filter/trim/custom FX instead!
   - GATE / ARTICULATION LENGTH (\`gateScale\` cue, \`0.15..2.0\`):
     * "choked", "secco", "dead", "clipped", "stab" -> \`0.22..0.38\`.
     * "short", "crisp", "dry staccato" -> \`0.45..0.60\`.
     * "broad", "pesante", "heavy", "legato", "held" -> \`1.20..1.45\`.
   - DUB DROPS / MUTES / DARKNESS / FILTERS / REVERB:
     * "CUT DEAD", "digital silence", "all sound off", "vacuum" (affecting whole ensemble) -> \`hardGate\` (\`vi=-1\`).
     * "no kick", "sub cut", "bass out", "arrays dark", "drop out" on specific voice(s) -> \`trim: 0.0\` (true silence!) on the named voice(s), resetting cleanly when they re-enter!
     * "dark", "submerged", "muffled", "drowned", "underwater", "closed" -> \`lpf\` cue or \`strip.lpf\` ramp down to \`350..1400 Hz\` (and optionally raise \`fxSend\` to \`0.75..0.95\` for "drowned"/"cavern").
     * "no reverb", "bone dry", "close", "dry" -> \`fxSend: 0.0\` (true dry!).
     * "distant", "radio", "thin", "megaphone", "hollow" -> \`hpf\` \`450..1600 Hz\` + \`lpf\` \`2200..3800 Hz\`.
     * "heavy stamp", "bray", "snarl", "furious", "eruption" -> \`trim: 1.25..1.50\` (+ drive matching \`fx\` chain / \`voiceMacro\` if available!).
   - CUSTOM FX & MACROS (\`ramps\`):
     * If a cue matches one of the movement's bespoke \`customFxChains\` (e.g. tape sag, crush, dub throw, distortion) or a custom voice's \`macroA\`/\`macroB\`, animate it with a \`ramps\` entry in addition to or instead of strip cues!
3. GLOBAL DIRECTIVES (\`vi=-1\` in input):
   - When a directive is marked \`global\` (e.g. "all 8 arrays dark", "no kick, no reverb", "sub cut", "tape sag -30c across strings"), fan it out cleanly to the exact matching voice index(es) from the Voice Inventory (or \`global\` ramp / \`hardGate\` where appropriate)!
4. BAR SPANS & COALESCING:
   - Combine identical consecutive markings on the same voice into one clean bar span (\`barStart..barEnd\`) rather than spamming redundant identical cues.
   - Always keep cues musical and non-destructive: never permanently silence a voice past its drop window!`;

  console.log(
    `  🎼 Conductor scanning ${chunks.reduce((n, c) => n + c.directives.length, 0)} unique score directives across ${chunks.length} window(s)...`
  );

  const chunkResults = await runPool(chunks, 3, async (ch) => {
    const lines = ch.directives
      .map(
        (d) =>
          `[b${d.approxBar} t=${d.t0}s ${d.vi >= 0 ? `vi=${d.vi} "${d.voiceName}"` : 'global'} ${d.kind || 'quoted'}] ${d.text}`
      )
      .join('\n');

    const { output } = await generateText({
      model,
      output: Output.object({ schema: CONDUCTOR_CHUNK_SCHEMA }),
      system: systemPrompt,
      prompt: `Piece: "${parsedData.title}" | Genre: ${genreContext} | Total Bars: ${parsedData.totalBars}
Window ${ch.index}/${chunks.length}: Bars ${ch.barMin}..${ch.barMax} (${ch.directives.length} directives)

Voice Inventory:
${voiceInventory}

Movement's Verified Bespoke FX Chains:
${fxInventory}

Segments:
${segSummary || 'Single continuous movement'}${telemetryNote}

Available Studio WAV Banks (for bankSwitch ONLY, verbatim names):
${bankList}

ALL Score Directives in Window ${ch.index}/${chunks.length}:
${lines}`,
    });
    return output;
  });

  const rawCues = [];
  const rawRamps = [];
  let ignoredEditorialCount = 0;
  const summaries = [];

  for (const res of chunkResults) {
    if (!res) continue;
    rawCues.push(...(res.cues || []));
    rawRamps.push(...(res.ramps || []));
    ignoredEditorialCount += Number(res.ignoredEditorialCount || 0);
    if (res.summary) summaries.push(res.summary);
  }

  const compiled = validateAndCompileConductorOutput({
    rawCues,
    rawRamps,
    parsedData,
    voices,
    customFxChains,
    customVoiceDefs,
    validBanks,
  });

  return {
    ...compiled,
    directivesRead: chunks.reduce((n, c) => n + c.directives.length, 0),
    ignoredEditorialCount,
    summaries,
  };
}
