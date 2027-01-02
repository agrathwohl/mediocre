/**
 * Unified 3-Endpoint ElevenLabs Studio Asset Engine for SuperCollider (.scd) Realization.
 *
 * Supports all three ElevenLabs studio endpoints behind one reliability-first fallback ladder:
 *   1. `music` : POST /v1/music?output_format=mp3_44100_192 (dry a cappella sung sections)
 *                └─ on 400/timeout/bleed (<10 dB) ──▶ auto-falls back to `tts`
 *   2. `tts`   : POST /v1/text-to-speech/{voice_id}?output_format=wav_48000 (model_id: eleven_v4)
 *                + bidirectional trim, peak norm, optional 4-voice Haas stereo mob stack,
 *                  optional literal areverse retrogrades, and pure-Node 24-bit PCM onset extraction
 *                └─ on error/missing key ──────────▶ local studio WAV bank (never crashes SC3!)
 *   3. `sfx`   : POST /v1/sound-generation?output_format=wav_48000 (bespoke diegetic foley)
 *                └─ on error/empty clip ───────────▶ nearest local CATALOG.json bank
 *
 * Default mode is `auto`: if ELEVEN_LABS_API_KEY / ELEVENLABS_API_KEY is present, ElevenLabs runs
 * automatically whenever the score has w: lyrics or uncatalogued diegetic foley; if no key exists,
 * warns once and completes cleanly with free local studio WAV banks.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { execa } from 'execa';
import {
  DEFAULT_TARGET_TRUE_PEAK_DBFS,
  buildAssetLoudnessProfile,
  measureWavLoudness,
  normalizeWavTruePeakLinear,
} from './wav-loudness-calibration.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_VOICE_CAST_PATH = path.join(__dirname, 'voice-cast-registry.json');

const POSTPROC_VERSION = 'v1';

export const NEG_MUSIC_GLOBAL = [
  'instruments', 'drums', 'percussion', 'piano', 'guitar', 'bass',
  'strings', 'synth', 'chords', 'backing track', 'music', 'beat',
  'handclaps', 'snaps', 'orchestra', 'reverb', 'echo', 'delay', 'drone',
  'pad', 'organ', 'backing music', 'instrumental', 'metronome', 'clicks',
];

export const NEG_MUSIC_LOCAL = [
  'instruments', 'drums', 'piano', 'bass', 'synth', 'guitar',
  'backing music', 'beat', 'snaps', 'claps', 'orchestra', 'reverb', 'echo',
];

/**
 * Resolve ELEVEN_LABS_API_KEY / ELEVENLABS_API_KEY from process.env or nearby .env.local / .env files.
 * @param {string} [searchDir]
 * @returns {string}
 */
export function resolveElevenLabsApiKey(searchDir = process.cwd()) {
  const fromEnv = (process.env.ELEVEN_LABS_API_KEY || process.env.ELEVENLABS_API_KEY || '').trim();
  if (fromEnv) return fromEnv;

  const dirs = new Set([
    path.resolve(searchDir || process.cwd()),
    process.cwd(),
    path.resolve(__dirname, '..', '..'),
  ]);
  for (const d of dirs) {
    for (const fn of ['.env.local', '.env']) {
      const p = path.join(d, fn);
      if (!fs.existsSync(p)) continue;
      try {
        const lines = fs.readFileSync(p, 'utf8').split('\n');
        for (const raw of lines) {
          const s = raw.trim();
          if (s.startsWith('ELEVEN_LABS_API_KEY=') || s.startsWith('ELEVENLABS_API_KEY=')) {
            const val = s.split('=', 2)[1].trim().replace(/^["']|["']$/g, '');
            if (val) return val;
          }
        }
      } catch { /* ignore */ }
    }
  }
  return '';
}

/**
 * Load curated ElevenLabs voice cast registry JSON.
 * @param {string} [castPath]
 */
export function loadVoiceCastRegistry(castPath) {
  const target = castPath && fs.existsSync(castPath) ? castPath : DEFAULT_VOICE_CAST_PATH;
  try {
    return JSON.parse(fs.readFileSync(target, 'utf8'));
  } catch {
    return {
      defaultFallbackVoiceId: 'pNInz6obpgDQGcFmaJgB',
      defaultRole: 'narrator',
      roles: {
        narrator: { voiceId: 'pNInz6obpgDQGcFmaJgB', label: 'Default Premade Voice', defaultStability: 0.46, tags: [] },
      },
      defaultMobRoles: ['narrator'],
    };
  }
}

/**
 * Strip known artist/composer/band names from ElevenLabs /v1/music style descriptors
 * to avoid HTTP 400 copyrighted_material_detected rejections.
 * @param {string} text
 * @param {string[]} [extraNames]
 */
export function sanitizeMusicStyleString(text, extraNames = []) {
  let out = String(text || '');
  const banned = [
    ...extraNames,
    'Boredoms', 'Harry Partch', 'Partch', 'Xenakis', 'Iannis Xenakis',
    'Beyonce', 'Beyoncé', 'Mahler', 'Gustav Mahler', 'Venetian Snares',
    'The Bug', 'Jam City', 'Andy Stott', 'Goth-Trad', 'Autechre',
    'Ornette Coleman', 'Count Basie', 'Duke Ellington', 'Stockhausen',
    'Varèse', 'Varese', 'Quad City DJs', 'Steve Reich', 'Sunn O)))',
    'Zach Hill', 'Charles Mingus', 'Eric Dolphy', 'Beethoven', 'Sibelius',
    'Miles Davis', 'King Midas Sound', 'Roger Robinson', 'Kevin Martin', 'Kiki Hitomi',
  ].filter((x) => x && x.trim().length >= 3);

  for (const name of banned) {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`\\b${esc}\\b`, 'gi'), 'avant-garde');
  }
  return out.replace(/\b(avant-garde)(\s+avant-garde)+\b/gi, '$1').replace(/\s{2,}/g, ' ').trim();
}

function sha256Json(obj) {
  return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0, 24);
}

function scEscape(s) {
  return String(s || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function sanitizeSlug(s, fallback = 'clip') {
  const c = String(s || '').toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  return c || fallback;
}

/**
 * Pure-Node 24-bit PCM WAV RMS onset detector (hop=512, matches Partch x The Bug BBCut2 onsets).
 * Works on 1ch or 2ch uncompressed 24-bit PCM WAVs with zero Python dependencies.
 * @param {string} wavPath
 * @returns {{ onsetFrames: number[], durationSec: number, channels: number, sampleRate: number }}
 */
export function extractWavOnsets24Bit(wavPath) {
  const buf = fs.readFileSync(wavPath);
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') {
    return { onsetFrames: [0], durationSec: 0, channels: 1, sampleRate: 48000 };
  }
  let pos = 12;
  let channels = 1;
  let sampleRate = 48000;
  let bitsPerSample = 24;
  let dataStart = -1;
  let dataLen = 0;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4);
    const sz = buf.readUInt32LE(pos + 4);
    if (id === 'fmt ' && sz >= 16) {
      channels = buf.readUInt16LE(pos + 10);
      sampleRate = buf.readUInt32LE(pos + 12);
      bitsPerSample = buf.readUInt16LE(pos + 22);
    } else if (id === 'data') {
      dataStart = pos + 8;
      dataLen = Math.min(sz, buf.length - dataStart);
      break;
    }
    pos += 8 + sz + (sz & 1);
  }
  if (dataStart < 0 || dataLen <= 0) {
    return { onsetFrames: [0], durationSec: 0, channels, sampleRate };
  }
  const bytesPerSample = Math.max(1, bitsPerSample >> 3);
  const frameStride = bytesPerSample * channels;
  const totalFrames = Math.floor(dataLen / frameStride);
  const durationSec = Number((totalFrames / Math.max(sampleRate, 1)).toFixed(3));
  const hop = 512;
  const energies = [];

  for (let f = 0; f + hop <= totalFrames; f += hop) {
    let sq = 0;
    let cnt = 0;
    for (let i = f; i < f + hop; i += 4) {
      const o = dataStart + i * frameStride;
      let fv = 0;
      if (bytesPerSample === 3) {
        let v = buf[o] | (buf[o + 1] << 8) | (buf[o + 2] << 16);
        if (v & 0x800000) v -= 0x1000000;
        fv = v / 8388608.0;
      } else if (bytesPerSample === 2) {
        fv = buf.readInt16LE(o) / 32768.0;
      }
      sq += fv * fv;
      cnt++;
    }
    energies.push(Math.sqrt(sq / Math.max(cnt, 1)));
  }

  if (energies.length === 0) {
    return { onsetFrames: [0], durationSec, channels, sampleRate };
  }
  const mx = Math.max(...energies) || 1.0;
  const onsets = [0];
  let lastI = -12;
  for (let i = 2; i < energies.length; i++) {
    if (i - lastI >= 12 && energies[i] > mx * 0.14 && energies[i] > energies[i - 1] * 1.35) {
      onsets.push(i * hop);
      lastI = i;
      if (onsets.length >= 16) break;
    }
  }
  return { onsetFrames: onsets, durationSec, channels, sampleRate };
}

/**
 * Build a deterministic, zero-LLM fallback assetPlan from extracted parsedData + companionCtx.
 * Follows per-voice routing (NEVER disables singing just because vocalVoices.length > 1!):
 *   - `music` : ALL lyrical voices routed to per-voice dry a cappella `/v1/music` singing sessions
 *   - `tts`   : ALL lyrical voices routed to `eleven_v4` TTS
 *   - `auto` / `all` : Per-voice classification:
 *       * Polyphonic pitched choir (>=2 SATB/choral voices): keep pitched choral parts on 48kHz studio
 *         choir banks; only layer explicit whisper roles (`muteMidi: false`) or explicit spoken roles (`muteMidi: true`)
 *       * Unambiguously spoken-only role (MC, Narrator, Clerk, Kiosk, PA, Radio — and NOT named singer/vocal/choir):
 *         routed to `eleven_v4` TTS (`muteMidi: true`)
 *       * Every other lyrical voice (soloists, duets, trios, operatic casts, throat singers, Low/High voices):
 *         routed to its OWN per-voice `/v1/music` singing session (`plan.musicSessions[]`)!
 *     Both `musicSessions` and `ttsClips` can coexist in the same movement for mixed sung + spoken casts.
 *
 * @param {Object} args
 */
export function buildDeterministicAssetPlan({
  parsedData,
  companionCtx = {},
  mode = 'auto',
  registry = loadVoiceCastRegistry(),
  enableMobStacks = false,
  sfxVariants = 1,
  agentVocalPrompt = null,
}) {
  const plan = { musicSession: null, musicSessions: [], ttsClips: [], sfxBanks: [] };
  if (mode === 'off') return plan;

  const allowMusic = mode === 'music' || mode === 'all' || mode === 'auto';
  const allowTts = mode === 'tts' || mode === 'all' || mode === 'auto';
  const allowSfx = mode === 'sfx' || mode === 'all' || mode === 'auto';

  const sections = parsedData?.vocals?.vocalSections || [];
  const phrases = parsedData?.vocals?.vocalPhraseEvents || [];
  const foleyHints = parsedData?.foleyHints || [];
  const genreText = `${companionCtx?.genre || ''} ${companionCtx?.classicalGenre || ''} ${companionCtx?.modernGenre || ''}`.toLowerCase();

  const vocalVoices = (parsedData?.voices || []).filter((v) => v.hasLyrics);
  const spokenNameRe = /\b(mc|rap|narrat|spoken|speech|hobo|kiosk|radio|pa|mob|crowd|toast|declam|clerk|official|announc|forecast|news|reporter)\b/i;
  const sungExplicitRe = /\b(sing|singer|sung|vocal|voice|voix|soprano|alto|tenor|baritone|mezzo|choir|chorus|scream|shriek|khoomei|sygyt|kargyraa|throat|cantor|diva|aria|lead)\b/i;
  const whisperNameRe = /\bwhisper/i;
  const choralNameRe = /\b(soprano|sopranos|alto|altos|tenor|tenors|bass|basses|basso|baritone|mezzo|choir|chorus|satb|cantor)\b/i;

  const pitchedChoralVoices = vocalVoices.filter((v) => {
    const nm = `${v.id || ''} ${v.name || ''}`;
    return choralNameRe.test(nm) && !spokenNameRe.test(nm);
  });
  const isPolyphonicChoir = pitchedChoralVoices.length >= 2;

  // Classify EACH vocal voice individually — NEVER kill singing for the whole piece because another voice speaks or because >1 voice sings!
  const voiceRouteByVi = new Map();
  const resolveVoiceRoute = (vi, fallbackName = '') => {
    if (voiceRouteByVi.has(vi)) return voiceRouteByVi.get(vi);
    const vObj = (parsedData?.voices || []).find((v) => v.vi === vi) || parsedData?.voices?.[vi];
    const nm = `${vObj?.id || ''} ${vObj?.name || fallbackName || ''}`.trim();
    let route = 'music';
    if (mode === 'music') {
      route = 'music';
    } else if (mode === 'tts') {
      route = 'tts';
    } else if (isPolyphonicChoir && choralNameRe.test(nm) && !spokenNameRe.test(nm)) {
      route = whisperNameRe.test(nm) ? 'whisper_tts' : 'studio_choir';
    } else if (spokenNameRe.test(nm) && !sungExplicitRe.test(nm)) {
      route = 'tts';
    } else {
      route = 'music';
    }
    voiceRouteByVi.set(vi, route);
    return route;
  };
  for (const v of vocalVoices) {
    resolveVoiceRoute(v.vi, v.name);
  }

  const pickRole = (voiceName, text) => {
    const vLow = String(voiceName || '').toLowerCase();
    const combo = `${vLow} ${text} ${genreText}`.toLowerCase();
    // Character-name priority first so distinct vocal roles in a multi-character cast NEVER collapse onto the same actor!
    if (/\b(survivor|witness|victim|courier|breathy|female|soprano|woman)\b/.test(vLow)) return 'courier';
    if (/\b(clerk|official|judge|bureaucrat|attorney|lawyer|doj|prosecutor)\b/.test(vLow)) return 'radio';
    if (/\b(jamaican|patois|dancehall|selecta|selector|toaster|riddim|dub)\b/.test(vLow)) return /\b(female|woman|ghost|whisper|kiki)\b/.test(vLow) ? 'dub_female' : /\b(deep|bass|low|booming)\b/.test(vLow) ? 'deep_mc' : 'jamaican_mc';
    if (/\b(shaman|conductor|mc|shouter|screamer|punk|riot)\b/.test(vLow)) return 'grime_mc';
    if (/\b(kiosk|checkout|pa|announcer)\b/.test(vLow)) return 'kiosk';
    if (/\b(narrator|prophet|chorus|baritone)\b/.test(vLow)) return 'narrator';
    if (/\b(hobo|outlaw|drifter)\b/.test(vLow)) return 'outlaw';
    if (/kiosk|checkout|receipt|pa\b|security/.test(combo)) return 'kiosk';
    if (/patois|jamaican|dub|dancehall|selecta|selector|bwoy|king\s*midas|south\s*london|brixton|riddim|sound\s*system|the\s*bug/.test(combo)) {
      if (/\b(female|woman|ghost|whisper|soprano)\b/.test(vLow)) return 'dub_female';
      if (/\b(deep|bass|low|baritone)\b/.test(vLow)) return 'deep_mc';
      return 'jamaican_mc';
    }
    if (/grime|london|punk|noise|boredoms|riot|uprising/.test(combo)) return 'grime_mc';
    if (/hobo|barstow|freight|outlaw|train/.test(combo)) return 'outlaw';
    if (/radio|fm\b|signal|carrier/.test(combo)) return 'radio';
    if (/whisper|ghost|breathy|courier|ethereal|female|soprano/.test(combo)) return 'courier';
    if (/birthday|gil|party|joy/.test(combo)) return 'caller_m';
    return registry.defaultRole || 'narrator';
  };

  // ── 1. PER-VOICE SUNG `/v1/music` SESSIONS ──
  const musicSectionsAll = allowMusic
    ? sections.filter((s) => resolveVoiceRoute(s.vi, s.voiceName) === 'music')
    : [];

  if (musicSectionsAll.length > 0) {
    const extraNames = [
      companionCtx?.classicalGenre,
      companionCtx?.modernGenre,
      ...(String(companionCtx?.genre || '').split(/[_x,-]+/)),
    ].filter(Boolean);

    const agentGlobals = Array.isArray(agentVocalPrompt?.globalStyles)
      ? agentVocalPrompt.globalStyles.map((g) => sanitizeMusicStyleString(g, extraNames)).filter(Boolean)
      : [];
    const agentNegGlobals = Array.isArray(agentVocalPrompt?.negativeGlobalStyles)
      ? agentVocalPrompt.negativeGlobalStyles.map((g) => sanitizeMusicStyleString(g, extraNames)).filter(Boolean)
      : [];
    const agentSecMap = new Map(
      (Array.isArray(agentVocalPrompt?.sectionStyles) ? agentVocalPrompt.sectionStyles : []).map((st) => [
        Number(st.seg),
        (st.localStyles || []).map((l) => sanitizeMusicStyleString(l, extraNames)).filter(Boolean),
      ])
    );

    const isolationGuards = [
      'unaccompanied solo dry a cappella vocal stem only',
      'zero instruments zero drums zero reverb zero backing track',
    ];
    const negativeGlobalStyles = [...new Set([...NEG_MUSIC_GLOBAL, ...agentNegGlobals])];
    const negativeLocalStyles = [...new Set([...NEG_MUSIC_LOCAL, ...agentNegGlobals])];

    // Group sung sections by voice index `vi` so multi-singer casts (duets, trios, operatic leads)
    // each get their own isolated dry a cappella vocal stem with their own register/timbre and non-colliding slugs!
    const musicByVi = new Map();
    for (const s of musicSectionsAll) {
      if (!musicByVi.has(s.vi)) musicByVi.set(s.vi, []);
      musicByVi.get(s.vi).push(s);
    }
    const multiSungVoices = musicByVi.size > 1;

    for (const [vi, vSections] of musicByVi.entries()) {
      const vObj = (parsedData?.voices || []).find((v) => v.vi === vi) || parsedData?.voices?.[vi];
      const vName = sanitizeMusicStyleString(vObj?.name || vSections[0]?.voiceName || 'solo vocalist', extraNames);
      const isLowVoice = /\b(low|bass|baritone|kargyraa|contrabass|deep)\b/i.test(`${vObj?.name || ''} ${vObj?.clef || ''}`);
      const isHighVoice = /\b(high|soprano|falsetto|sygyt|whistle|treble)\b/i.test(`${vObj?.name || ''}`);
      const registerHint = isLowVoice
        ? 'deep low vocal register'
        : isHighVoice
          ? 'high vocal register'
          : '';
      const voiceStyleTag = sanitizeMusicStyleString(
        [vName, registerHint].filter(Boolean).join(', '),
        extraNames
      );

      const fallbackGlobals = [
        ...isolationGuards,
        sanitizeMusicStyleString(`${vName || 'solo vocalist'} ${registerHint} ${companionCtx?.style || ''}`, extraNames),
        `around ${Math.round(parsedData.baseBpm || 120)} BPM`,
      ].filter(Boolean);

      const globalStyles =
        agentGlobals.length > 0
          ? [...new Set([
              ...(multiSungVoices && voiceStyleTag ? [voiceStyleTag] : []),
              ...agentGlobals,
              ...isolationGuards,
            ])]
          : fallbackGlobals;

      const sessionObj = {
        vi,
        voiceName: vObj?.name || vSections[0]?.voiceName || `Voice ${vi}`,
        isLowVoice,
        voiceIndices: [vi],
        globalStyles,
        negativeGlobalStyles,
        negativeLocalStyles,
        sections: vSections.map((s) => {
          const agentLocals = agentSecMap.get(Number(s.seg));
          const localStyles =
            agentLocals && agentLocals.length > 0
              ? [...new Set([
                  ...(multiSungVoices && voiceStyleTag ? [voiceStyleTag] : []),
                  ...agentLocals,
                  'unaccompanied dry solo vocal stem only',
                  `${Math.round(s.bpm || parsedData.baseBpm || 120)} BPM`,
                ])]
              : [
                  'unaccompanied dry solo a cappella vocal stem only',
                  ...(multiSungVoices && voiceStyleTag ? [voiceStyleTag] : []),
                  ...(agentGlobals.slice(0, 2)),
                  `${Math.round(s.bpm || parsedData.baseBpm || 120)} BPM`,
                ].filter(Boolean);
          const slugBase = multiSungVoices ? `seg${s.seg}_v${s.vi}_${s.title}` : `seg${s.seg}_${s.title}`;
          const slugFallback = multiSungVoices ? `seg${s.seg}_v${s.vi}` : `seg${s.seg}`;
          return {
            seg: s.seg,
            slug: sanitizeSlug(slugBase, slugFallback),
            title: sanitizeMusicStyleString(s.title, extraNames) || `Section ${s.seg}`,
            vi: s.vi,
            isLowVoice,
            t0: s.activeT0,
            durSec: Math.max(3.0, Number(s.durSec.toFixed(3))),
            lines: s.lines.slice(0, 14),
            localStyles,
            dspMode: 'dry',
            reverbSend: 0.06,
            dynAmp: 1.0,
          };
        }),
      };
      plan.musicSessions.push(sessionObj);
    }

    // Backwards-compatible primary `musicSession` alias (single-voice callers / tests)
    plan.musicSession = plan.musicSessions[0] || null;
  }

  // ── 2. PER-VOICE SPOKEN / WHISPER TTS CLIPS (coexists cleanly with sung `musicSessions`!) ──
  const musicCoveredVis = new Set(plan.musicSessions.map((ms) => ms.vi));
  if (allowTts && (phrases.length > 0 || sections.length > 0)) {
    const rawSourceItems =
      phrases.length > 0
        ? phrases
        : sections.map((s) => ({
            bar: s.barStart,
            t0: s.activeT0,
            durSec: s.durSec,
            vi: s.vi,
            voiceName: parsedData.voices?.[s.vi]?.name || 'Vocals',
            text: s.lines.join('. '),
            isAllCaps: false,
            isSpokenHint: true,
          }));

    // Only emit TTS for voices explicitly routed to 'tts' or 'whisper_tts' (never clobber sung `/v1/music` or SATB choir voices!).
    // If a voice was routed to 'music' but had no vocalSections (phrases-only fallback), allow TTS only when phrases exist without sections.
    const sourceItems = rawSourceItems.filter((it) => {
      if (musicCoveredVis.has(it.vi)) return false;
      const route = resolveVoiceRoute(it.vi, it.voiceName);
      if (route === 'tts' || route === 'whisper_tts') return true;
      if (route === 'studio_choir') return false;
      // route === 'music' with zero vocalSections available to synthesize
      return sections.length === 0;
    });

    // Group nearby phrases PER VOICE (never merge two different characters into one clip!)
    const byVi = new Map();
    for (const it of sourceItems) {
      if (!byVi.has(it.vi)) byVi.set(it.vi, []);
      byVi.get(it.vi).push(it);
    }
    const maxPerVoice = isPolyphonicChoir && mode === 'auto'
      ? 6
      : Math.max(8, Math.floor(32 / Math.max(byVi.size, 1)));
    const grouped = [];
    for (const [, vItems] of byVi.entries()) {
      if (vItems.length <= maxPerVoice) {
        for (const it of vItems) grouped.push(it);
      } else {
        const bucketSize = Math.ceil(vItems.length / maxPerVoice);
        for (let i = 0; i < vItems.length; i += bucketSize) {
          const chunk = vItems.slice(i, i + bucketSize);
          grouped.push({
            ...chunk[0],
            durSec: chunk.reduce((a, b) => a + (b.durSec || 1.5), 0),
            text: chunk.map((c) => c.text).join('. '),
          });
        }
      }
    }
    grouped.sort((a, b) => a.t0 - b.t0);

    plan.ttsClips = grouped.map((g, idx) => {
      const route = resolveVoiceRoute(g.vi, g.voiceName);
      const isWhisperLayer = route === 'whisper_tts';
      const role = pickRole(g.voiceName, g.text);
      const tag = isWhisperLayer
        ? '[whispering, close to mic]'
        : g.isAllCaps
          ? '[shouts, intense]'
          : role === 'kiosk'
            ? '[deadpan, neutral]'
            : '[urgent, rhythmic]';
      const wantMob = Boolean(enableMobStacks && (g.isAllCaps || /crowd|mob|riot|all/i.test(g.voiceName)));
      return {
        slug: sanitizeSlug(`tts_${idx + 1}_b${g.bar || idx + 1}`, `tts_${idx + 1}`),
        vi: g.vi,
        muteMidi: !isWhisperLayer,
        role,
        text: `${tag} ${g.text}`.trim(),
        stability: registry.roles?.[role]?.defaultStability ?? 0.40,
        similarityBoost: 0.80,
        triggers: [
          {
            t0: Number(g.t0.toFixed(4)),
            bar: g.bar || 1,
            rate: 1.0,
            pan: 0.0,
            amp: isWhisperLayer ? 0.48 : 1.0,
            dspMode: 'dry',
            cutMode: 'oneshot',
          },
        ],
        stackMob: wantMob
          ? {
              roles: registry.defaultMobRoles || ['grime_mc', 'mob_a', 'outlaw', 'mob_b'],
              delaysMs: [0, 12, 21, 30],
              pans: [-0.14, 0.46, -0.52, 0.58],
              vols: [0.96, 0.92, 0.90, 0.88],
            }
          : null,
        makeReversed: false,
        extractOnsets: true,
      };
    });
  }

  // Bespoke diegetic foley hints (only when explicitly found in score & mode allows sfx)
  if (allowSfx && foleyHints.length > 0) {
    const drumVi = Math.max(0, (parsedData?.voices || []).findIndex((v) => v.isDrum));
    const nVar = Math.max(1, Math.min(3, Number(sfxVariants) || 1));
    plan.sfxBanks = foleyHints.slice(0, 8).map((h, i) => {
      const bankName = sanitizeSlug(`foley_${h.slug || i + 1}`, `foley_${i + 1}`);
      const variants = [];
      for (let v = 0; v < nVar; v++) {
        variants.push({
          slug: `${bankName}_${String(v + 1).padStart(2, '0')}`,
          prompt: `${h.prompt}, dry close studio microphone, no background music`,
          durationSec: Math.max(0.5, Math.min(4.0, Number(h.durationSec) || 1.0)),
          promptInfluence: 0.78,
        });
      }
      return {
        bankName,
        vi: h.vi ?? drumVi,
        variants,
        triggers: (h.triggers || []).map((tr) => ({
          t0: Number(tr.t0.toFixed(4)),
          bar: tr.bar || 1,
          variantIdx: tr.variantIdx ?? 0,
          amp: tr.amp ?? 0.82,
          pan: tr.pan ?? 0.0,
          rate: tr.rate ?? 1.0,
          hpf: tr.hpf ?? 80,
          lpf: tr.lpf ?? 14500,
        })),
      };
    });
  }

  return plan;
}

/**
 * Helper to execute an HTTP POST with exponential retry on transient 429/5xx codes.
 */
async function postElevenLabs({ url, apiKey, payload, timeoutMs = 60000, retryDelayMs = 1500, fetchImpl = fetch }) {
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'xi-api-key': apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: ac.signal,
      });
      clearTimeout(timer);
      if (res.ok) {
        return { ok: true, status: res.status, buffer: Buffer.from(await res.arrayBuffer()) };
      }
      const errText = await res.text().catch(() => '');
      if ([429, 500, 502, 503].includes(res.status) && attempt < 3) {
        await new Promise((r) => setTimeout(r, retryDelayMs * (attempt + 1)));
        continue;
      }
      return { ok: false, status: res.status, errorText: errText };
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, retryDelayMs * (attempt + 1)));
        continue;
      }
    }
  }
  return { ok: false, status: 0, errorText: lastErr?.message || 'Network failure' };
}

async function probeAudioStats(wavPath, execImpl = execa) {
  const [durRes, fullRes, subRes] = await Promise.all([
    execImpl('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', wavPath], { reject: false }),
    execImpl('ffmpeg', ['-hide_banner', '-i', wavPath, '-af', 'volumedetect', '-f', 'null', '-'], { reject: false }),
    execImpl('ffmpeg', ['-hide_banner', '-i', wavPath, '-af', 'lowpass=f=70,volumedetect', '-f', 'null', '-'], { reject: false }),
  ]);
  const grab = (txt, key) => {
    const m = String(txt || '').match(new RegExp(`${key}:\\s*([-\\d.]+)`));
    return m ? parseFloat(m[1]) : -99.0;
  };
  const durationSec = parseFloat(String(durRes.stdout || '0').trim()) || 0;
  const meanDb = grab(fullRes.stderr, 'mean_volume');
  const peakDb = grab(fullRes.stderr, 'max_volume');
  const subDb = grab(subRes.stderr, 'mean_volume');
  return {
    durationSec: Number(durationSec.toFixed(3)),
    meanDb: Number(meanDb.toFixed(1)),
    peakDb: Number(peakDb.toFixed(1)),
    subDb: Number(subDb.toFixed(1)),
    bleedMarginDb: Number((meanDb - subDb).toFixed(1)),
  };
}

async function trimAndNormalizeWav(rawPath, outPath, { stereo = false, hpfHz = 75, targetPeakDb = DEFAULT_TARGET_TRUE_PEAK_DBFS, execImpl = execa }) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tmpPath = `${rawPath}.trim.wav`;
  const chArgs = stereo ? ['-ac', '2'] : ['-ac', '1'];
  const afTrim = [
    `highpass=f=${hpfHz}`,
    'silenceremove=start_periods=1:start_duration=0.004:start_threshold=-44dB:detection=peak',
    'areverse',
    'silenceremove=start_periods=1:start_duration=0.008:start_threshold=-46dB:detection=peak',
    'areverse',
    'afade=t=in:st=0:d=0.003',
  ].join(',');

  await execImpl('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', rawPath, '-af', afTrim, ...chArgs, '-ar', '48000', '-c:a', 'pcm_s24le', tmpPath]);
  const stats = await probeAudioStats(tmpPath, execImpl);
  const fadeSt = Math.max(0, stats.durationSec - 0.012);
  if (execImpl === execa && fs.existsSync(tmpPath)) {
    // Pure linear True-Peak normalization to -1.0 dBTP (ZERO compression/limiting) + clean tail fade
    const tpMeas = measureWavLoudness(tmpPath);
    const refPeak = Number.isFinite(tpMeas.truePeakDbfs) ? tpMeas.truePeakDbfs : stats.peakDb;
    const gainDb = refPeak > -70 ? Math.max(-24, Math.min(24, targetPeakDb - refPeak)) : 0;
    const afNorm = `volume=${gainDb.toFixed(2)}dB,afade=t=out:st=${fadeSt.toFixed(4)}:d=0.012`;
    await execImpl('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', tmpPath, '-af', afNorm, ...chArgs, '-ar', '48000', '-c:a', 'pcm_s24le', outPath]);
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    const after = measureWavLoudness(outPath);
    return {
      ...stats,
      peakDb: after.truePeakDbfs ?? stats.peakDb,
      truePeakDbfs: after.truePeakDbfs,
      integratedLufs: after.integratedLufs,
      meanDb: after.meanDb ?? stats.meanDb,
    };
  }
  const gainDb = stats.peakDb > -80 ? Math.max(-24, Math.min(24, targetPeakDb - stats.peakDb)) : 0;
  const afNorm = `volume=${gainDb.toFixed(2)}dB,afade=t=out:st=${fadeSt.toFixed(4)}:d=0.012`;
  await execImpl('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', tmpPath, '-af', afNorm, ...chArgs, '-ar', '48000', '-c:a', 'pcm_s24le', outPath]);
  try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
  return stats;
}

async function buildStereoMobStack(voiceWavPaths, cfg, outPath, execImpl = execa) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const args = ['-y', '-hide_banner', '-loglevel', 'error'];
  const fc = [];
  const labels = [];
  voiceWavPaths.forEach((p, idx) => {
    args.push('-i', p);
    const dMs = cfg.delaysMs?.[idx] ?? idx * 11;
    const pan = cfg.pans?.[idx] ?? (idx % 2 === 0 ? -0.35 : 0.35);
    const vol = cfg.vols?.[idx] ?? 0.90;
    const lg = (vol * Math.sqrt(0.5 * (1 - pan))).toFixed(3);
    const rg = (vol * Math.sqrt(0.5 * (1 + pan))).toFixed(3);
    fc.push(`[${idx}:a]adelay=${dMs}|${dMs},pan=stereo|c0=${lg}*c0|c1=${rg}*c0[v${idx}]`);
    labels.push(`[v${idx}]`);
  });
  fc.push(`${labels.join('')}amix=inputs=${labels.length}:duration=longest:normalize=0,highpass=f=90,equalizer=f=2300:t=q:w=1.0:g=2.5,alimiter=limit=0.89:attack=2:release=40[out]`);
  args.push('-filter_complex', fc.join(';'), '-map', '[out]', '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s24le', outPath);
  await execImpl('ffmpeg', args);
  return probeAudioStats(outPath, execImpl);
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (nextIdx < items.length) {
      const i = nextIdx++;
      results[i] = await worker(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Execute the unified 3-endpoint ElevenLabs asset plan with SHA-256 caching and non-fatal fallbacks.
 * Never throws unless `strict === true` — always returns a clean result object + optional manifestPath.
 *
 * @param {Object} options
 */
/**
 * Wrap any lyric line exceeding ElevenLabs `/v1/music` 200-char line limit cleanly at punctuation/word boundaries
 * so long choral/operatic verses NEVER trigger HTTP 422 schema rejections or silently fall back to spoken TTS.
 * @param {string[]} lines
 * @param {number} [maxChars=175]
 * @returns {string[]}
 */
export function wrapMusicLyricLines(lines, maxChars = 175) {
  const out = [];
  for (const raw of lines || []) {
    const clean = String(raw ?? '').replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    if (clean.length <= maxChars) {
      out.push(clean);
      continue;
    }
    let rem = clean;
    while (rem.length > maxChars) {
      let cut = -1;
      // Prefer splitting after punctuation (, . ! ? ;) near the limit
      for (let i = maxChars; i >= Math.floor(maxChars * 0.45); i--) {
        if (/[,!?;.]/.test(rem[i - 1]) && rem[i] === ' ') {
          cut = i;
          break;
        }
      }
      if (cut < 0) {
        cut = rem.lastIndexOf(' ', maxChars);
      }
      if (cut <= 0) cut = maxChars;
      out.push(rem.slice(0, cut).trim());
      rem = rem.slice(cut).trim();
    }
    if (rem) out.push(rem);
  }
  return out.length > 0 ? out : ['ah'];
}

/**
 * Snap interior concatenated `/v1/music` section cut boundaries to the lowest-energy silence/breath
 * valley near each nominal cut point so words are never chopped mid-syllable across two sections.
 * Pure-Node RMS scan over a single lightweight 4 kHz mono PCM decode; falls back cleanly to exact
 * nominal cut times if decoding is unavailable (e.g. unit-test mocks).
 *
 * @param {string} audioPath
 * @param {number[]} nominalCutsSec Interior cut times (strictly ascending, length = sections - 1)
 * @param {number} totalDurSec
 * @param {Function} execImpl
 * @returns {Promise<number[]>}
 */
export async function snapMusicSliceBoundaries(audioPath, nominalCutsSec, totalDurSec, execImpl = execa) {
  if (!Array.isArray(nominalCutsSec) || nominalCutsSec.length === 0) return [];
  try {
    const sr = 4000;
    const res = await execImpl(
      'ffmpeg',
      ['-v', 'error', '-i', audioPath, '-ac', '1', '-ar', String(sr), '-f', 's16le', 'pipe:1'],
      { encoding: 'buffer', reject: false, maxBuffer: 64 * 1024 * 1024 }
    );
    const buf = res?.stdout;
    if (!Buffer.isBuffer(buf) || buf.length < sr * 2) return nominalCutsSec;
    const totalSamples = Math.floor(buf.length / 2);
    const winSamples = Math.round(sr * 0.06); // 60 ms RMS window
    const stepSamples = Math.round(sr * 0.01); // 10 ms hop

    const snapped = [];
    let prevCut = 0.25;
    for (let i = 0; i < nominalCutsSec.length; i++) {
      const nom = nominalCutsSec[i];
      const nextFloor = i + 1 < nominalCutsSec.length ? nominalCutsSec[i + 1] - 0.5 : totalDurSec - 0.25;
      const loSec = Math.max(prevCut + 0.4, nom - 0.55);
      const hiSec = Math.min(nextFloor, nom + 0.95);
      if (hiSec <= loSec + 0.05) {
        snapped.push(nom);
        prevCut = nom;
        continue;
      }
      const loIdx = Math.max(0, Math.floor(loSec * sr));
      const hiIdx = Math.min(totalSamples - winSamples, Math.floor(hiSec * sr));
      let bestSec = nom;
      let bestScore = Infinity;
      for (let s = loIdx; s <= hiIdx; s += stepSamples) {
        let sumSq = 0;
        for (let k = 0; k < winSamples; k += 2) {
          const v = buf.readInt16LE((s + k) * 2) / 32768.0;
          sumSq += v * v;
        }
        const rms = Math.sqrt(sumSq / (winSamples / 2));
        const candSec = (s + winSamples * 0.5) / sr;
        // Slight preference for staying close to nominal cut when silence levels tie
        const distPenalty = Math.abs(candSec - nom) * 0.004;
        const score = rms + distPenalty;
        if (score < bestScore) {
          bestScore = score;
          bestSec = candSec;
        }
      }
      snapped.push(Number(bestSec.toFixed(4)));
      prevCut = bestSec;
    }
    return snapped;
  } catch {
    return nominalCutsSec;
  }
}

export async function generateElevenLabsAssets({
  outDir,
  stem,
  assetPlan,
  mode = 'auto',
  apiKey = undefined,
  voiceCastPath,
  concurrency = 3,
  strict = false,
  retryDelayMs = 1500,
  fetchImpl = fetch,
  execImpl = execa,
}) {
  const emptyResult = {
    enabled: false,
    manifestPath: null,
    vocalSections: [],
    vocalClips: [],
    foleyBanks: {},
    foleyTriggers: [],
    ownedVoiceIndices: [],
    warnings: [],
    stats: { musicGenerated: 0, musicCached: 0, musicFallbacksToTts: 0, ttsGenerated: 0, ttsCached: 0, sfxGenerated: 0, sfxCached: 0 },
  };

  if (mode === 'off' || !assetPlan) return emptyResult;
  const musicSessions =
    Array.isArray(assetPlan.musicSessions) && assetPlan.musicSessions.length > 0
      ? assetPlan.musicSessions.filter((ms) => ms?.sections?.length)
      : assetPlan.musicSession?.sections?.length
        ? [assetPlan.musicSession]
        : [];
  const hasAnyWork =
    musicSessions.length > 0 ||
    Boolean(assetPlan.ttsClips?.length) ||
    Boolean(assetPlan.sfxBanks?.length);
  if (!hasAnyWork) return emptyResult;

  const resolvedKey = (apiKey === null ? '' : (apiKey || resolveElevenLabsApiKey(outDir))).trim();
  if (!resolvedKey) {
    const msg = 'ElevenLabs API key not found (ELEVEN_LABS_API_KEY / ELEVENLABS_API_KEY) — falling back cleanly to local studio WAV banks.';
    if (strict) throw new Error(msg);
    emptyResult.warnings.push(msg);
    return emptyResult;
  }

  const registry = loadVoiceCastRegistry(voiceCastPath);
  const assetRoot = path.join(outDir, 'assets_el', stem);
  const rawDir = path.join(assetRoot, '_raw');
  const cachePath = path.join(assetRoot, 'cache.json');
  fs.mkdirSync(rawDir, { recursive: true });

  let cache = {};
  if (fs.existsSync(cachePath)) {
    try { cache = JSON.parse(fs.readFileSync(cachePath, 'utf8')); } catch { cache = {}; }
  }
  const saveCache = () => fs.writeFileSync(cachePath, JSON.stringify(cache, null, 2));

  const warnings = [];
  const stats = emptyResult.stats;
  const vocalSections = [];
  const vocalClips = [];
  const foleyBanks = {};
  const foleyTriggers = [];
  const fallbackTtsFromMusic = [];

  // Helper: run one eleven_v4 TTS synthesis with automatic 404 fallback to premade voice + cache
  const synthSingleTts = async ({ cacheKey, voiceId, text, stability, similarityBoost = 0.80, outWav }) => {
    if (cache[cacheKey] && fs.existsSync(outWav) && fs.statSync(outWav).size > 2000) {
      stats.ttsCached++;
      return { ok: true, cached: true, meta: cache[cacheKey] };
    }
    const rawWav = path.join(rawDir, `${cacheKey}.raw.wav`);
    const doCall = async (vid) =>
      postElevenLabs({
        url: `https://api.elevenlabs.io/v1/text-to-speech/${vid}?output_format=wav_48000`,
        apiKey: resolvedKey,
        payload: {
          text,
          model_id: 'eleven_v4',
          voice_settings: { stability, similarity_boost: similarityBoost, use_speaker_boost: true },
        },
        timeoutMs: 55000,
        retryDelayMs,
        fetchImpl,
      });

    let res = await doCall(voiceId);
    if (!res.ok && res.status === 404 && registry.defaultFallbackVoiceId && voiceId !== registry.defaultFallbackVoiceId) {
      warnings.push(`Voice ID ${voiceId} returned 404 — retrying with premade fallback voice.`);
      res = await doCall(registry.defaultFallbackVoiceId);
    }
    if (!res.ok) {
      return { ok: false, error: `TTS HTTP ${res.status}: ${String(res.errorText || '').slice(0, 200)}` };
    }
    fs.writeFileSync(rawWav, res.buffer);
    let audioStats = await trimAndNormalizeWav(rawWav, outWav, { stereo: false, hpfHz: 75, targetPeakDb: -1.5, execImpl });
    // Retry once if abnormally short or silent
    if (audioStats.durationSec < 0.08 || audioStats.peakDb < -45) {
      const retryRes = await doCall(voiceId);
      if (retryRes.ok) {
        fs.writeFileSync(rawWav, retryRes.buffer);
        audioStats = await trimAndNormalizeWav(rawWav, outWav, { stereo: false, hpfHz: 75, targetPeakDb: -1.5, execImpl });
      }
    }
    try { fs.unlinkSync(rawWav); } catch { /* ignore */ }
    if (audioStats.durationSec < 0.06 || audioStats.peakDb < -48) {
      return { ok: false, error: `TTS clip silent/too short (${audioStats.durationSec}s, ${audioStats.peakDb} dB)` };
    }
    const onsetInfo = extractWavOnsets24Bit(outWav);
    const meta = { ...audioStats, channels: 1, onsetFrames: onsetInfo.onsetFrames };
    cache[cacheKey] = meta;
    stats.ttsGenerated++;
    return { ok: true, cached: false, meta };
  };

  // ==========================================================================
  // 1. ENDPOINT A: SUNG DRY A CAPPELLA (/v1/music) PER VOICE WITH AUTO-FALLBACK
  // ==========================================================================
  if (musicSessions.length > 0) {
    const slicesDir = path.join(assetRoot, 'music_slices');
    fs.mkdirSync(slicesDir, { recursive: true });

    // Derive a stable piece-level base (stripping _mvtN) so multi-movement works reuse the exact same character seed per voice!
    const pieceSeedBase = String(stem || 'piece').replace(/_mvt\d+/gi, '').replace(/-\d+(?:_\d+)?$/, '');

    for (let si = 0; si < musicSessions.length; si++) {
      const ms = musicSessions[si];
      const sessionViTag = ms.vi != null ? `v${ms.vi}` : `s${si}`;
      const voiceSeedHex = crypto
        .createHash('sha256')
        .update(`${pieceSeedBase}::${String(ms.voiceName || sessionViTag).toLowerCase().trim()}`)
        .digest('hex')
        .slice(0, 8);
      const voiceSeed = (parseInt(voiceSeedHex, 16) % 2147483646) + 1;

      // Keep the entire singing voice for a movement inside ONE single <=590s (9m50s) / <=28-section
      // /v1/music composition_plan call so the same singer holds from bar 1 to the end without mid-piece voice swaps!
      const chunks = [];
      let curChunk = [];
      let curDur = 0;
      for (const s of ms.sections) {
        const reqMs = Math.min(120000, Math.max(3000, Math.round(s.durSec * 1000)));
        if (curChunk.length > 0 && (curDur + reqMs > 590000 || curChunk.length >= 28)) {
          chunks.push(curChunk);
          curChunk = [];
          curDur = 0;
        }
        curChunk.push({ ...s, reqMs });
        curDur += reqMs;
      }
      if (curChunk.length > 0) chunks.push(curChunk);

      for (let ci = 0; ci < chunks.length; ci++) {
        const chunk = chunks[ci];
        const negGlobal = ms.negativeGlobalStyles || NEG_MUSIC_GLOBAL;
        const negLocal = ms.negativeLocalStyles || NEG_MUSIC_LOCAL;
        const planBody = {
          composition_plan: {
            positive_global_styles: (ms.globalStyles || []).map((g) => sanitizeMusicStyleString(g)),
            negative_global_styles: negGlobal,
            sections: chunk.map((s) => ({
              section_name: sanitizeMusicStyleString(s.title || s.slug).slice(0, 80) || 'Section',
              positive_local_styles: (s.localStyles || ['solo dry unaccompanied a cappella vocalist only']).map((l) => sanitizeMusicStyleString(l)),
              negative_local_styles: negLocal,
              duration_ms: s.reqMs,
              lines: wrapMusicLyricLines(s.lines, 175),
            })),
          },
          seed: voiceSeed,
          respect_sections_durations: true,
        };
        const sessionKey = `music_${sessionViTag}_${ci}_${sha256Json({ planBody, v: POSTPROC_VERSION })}`;
        const rawMp3 = path.join(rawDir, `${sessionKey}.mp3`);

        let sessionOk = false;
        if (cache[sessionKey] && fs.existsSync(rawMp3) && fs.statSync(rawMp3).size > 16000) {
          sessionOk = true;
          stats.musicCached++;
        } else {
          let res = await postElevenLabs({
            url: 'https://api.elevenlabs.io/v1/music?output_format=mp3_44100_192',
            apiKey: resolvedKey,
            payload: planBody,
            timeoutMs: 480000,
            retryDelayMs,
            fetchImpl,
          });
          // Auto-retry once with ElevenLabs' own composition_plan_suggestion on HTTP 400 copyright/plan block
          if (!res.ok && res.status === 400 && res.errorText) {
            try {
              const parsedErr = JSON.parse(res.errorText);
              const sugg = parsedErr?.detail?.data?.composition_plan_suggestion;
              if (sugg && Array.isArray(sugg.sections)) {
                const patched = {
                  composition_plan: {
                    positive_global_styles: sugg.positive_global_styles || planBody.composition_plan.positive_global_styles,
                    negative_global_styles: negGlobal,
                    sections: chunk.map((s, idx) => ({
                      section_name: String(sugg.sections[idx]?.section_name || s.slug).slice(0, 80),
                      positive_local_styles: sugg.sections[idx]?.positive_local_styles || planBody.composition_plan.sections[idx].positive_local_styles,
                      negative_local_styles: negLocal,
                      duration_ms: s.reqMs,
                      lines: wrapMusicLyricLines(s.lines, 175),
                    })),
                  },
                  seed: voiceSeed,
                  respect_sections_durations: true,
                };
                warnings.push(`ElevenLabs /v1/music (${sessionViTag}) returned 400 — retrying once with sanitized composition_plan_suggestion.`);
                res = await postElevenLabs({
                  url: 'https://api.elevenlabs.io/v1/music?output_format=mp3_44100_192',
                  apiKey: resolvedKey,
                  payload: patched,
                  timeoutMs: 480000,
                  retryDelayMs,
                  fetchImpl,
                });
              }
            } catch { /* ignore JSON parse err */ }
          }
          if (res.ok && res.buffer.length > 8000) {
            fs.writeFileSync(rawMp3, res.buffer);
            cache[sessionKey] = { bytes: res.buffer.length };
            stats.musicGenerated++;
            sessionOk = true;
          } else {
            const errDetail = res.errorText ? ` [${String(res.errorText).replace(/\s+/g, ' ').slice(0, 220)}]` : '';
            const msg = `/v1/music (${sessionViTag}) chunk ${ci} failed (HTTP ${res.status})${errDetail} — falling back to eleven_v4 TTS for ${chunk.length} section(s).`;
            if (strict) throw new Error(msg);
            warnings.push(msg);
          }
        }

        if (!sessionOk) {
          for (const s of chunk) {
            stats.musicFallbacksToTts++;
            fallbackTtsFromMusic.push({
              slug: `fb_${s.slug}`,
              vi: s.vi,
              role: registry.defaultRole || 'narrator',
              text: s.lines.join('. '),
              stability: 0.35,
              similarityBoost: 0.80,
              triggers: [{ t0: s.t0, bar: 1, rate: 1.0, pan: 0.0, amp: s.dynAmp ?? 1.0, dspMode: 'dry', cutMode: 'oneshot' }],
              stackMob: null,
              makeReversed: false,
              extractOnsets: true,
            });
          }
          continue;
        }

        // Slice proportionally & snap interior section boundaries to local silence/breath valleys
        // (preventing mid-word syllable chops across concatenated /v1/music sections!), then run sub-70 Hz bleed audit
        const mp3Stats = await probeAudioStats(rawMp3, execImpl);
        const expDur = chunk.reduce((a, s) => a + s.reqMs / 1000.0, 0);
        const totalDur = mp3Stats.durationSec > 0 ? mp3Stats.durationSec : expDur;
        const scale = mp3Stats.durationSec > 0 ? mp3Stats.durationSec / Math.max(expDur, 0.1) : 1.0;

        const nominalCuts = [];
        let accT = 0;
        for (let k = 0; k < chunk.length - 1; k++) {
          accT += (chunk[k].reqMs / 1000.0) * scale;
          nominalCuts.push(accT);
        }
        const snappedCuts =
          chunk.length > 1
            ? await snapMusicSliceBoundaries(rawMp3, nominalCuts, totalDur, execImpl)
            : [];
        const sliceBounds = [0, ...snappedCuts, totalDur];

        for (let k = 0; k < chunk.length; k++) {
          const s = chunk[k];
          const curT = sliceBounds[k];
          const reqS = Math.max(0.25, sliceBounds[k + 1] - curT);
          const targetS = s.durSec;
          const outWav = path.join(slicesDir, `${s.slug}.wav`);
          const ratio = reqS / Math.max(targetS, 0.1);
          const tempoFilter = Math.abs(ratio - 1.0) > 0.03 ? `atempo=${Math.min(1.35, Math.max(0.75, ratio)).toFixed(4)},` : '';
          const fadeSt = Math.max(0.08, Math.min(reqS, targetS) - 0.05);

          const sliceWithHpf = async (hpfHz) => {
            const af = `${tempoFilter}highpass=f=${hpfHz},afade=t=in:st=0:d=0.012,afade=t=out:st=${fadeSt.toFixed(4)}:d=0.050`;
            await execImpl('ffmpeg', [
              '-y', '-v', 'error', '-ss', curT.toFixed(4), '-t', reqS.toFixed(4), '-i', rawMp3,
              '-af', af, '-t', targetS.toFixed(4), '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s24le', outWav,
            ]);
            return probeAudioStats(outWav, execImpl);
          };

          const baseHpf = (s.isLowVoice || ms.isLowVoice) ? 65 : 95;
          const retryHpf = (s.isLowVoice || ms.isLowVoice) ? 100 : 135;
          let st = await sliceWithHpf(baseHpf);
          if (st.bleedMarginDb < 12.0 && st.bleedMarginDb >= 8.0) {
            st = await sliceWithHpf(retryHpf);
          }

          if (st.bleedMarginDb < 8.0 || st.peakDb < -48) {
            warnings.push(`/v1/music slice ${s.slug} failed bleed/level audit (margin=${st.bleedMarginDb}dB, peak=${st.peakDb}dB) — falling back to eleven_v4 TTS.`);
            stats.musicFallbacksToTts++;
            fallbackTtsFromMusic.push({
              slug: `fb_${s.slug}`,
              vi: s.vi,
              role: registry.defaultRole || 'narrator',
              text: s.lines.join('. '),
              stability: 0.35,
              similarityBoost: 0.80,
              triggers: [{ t0: s.t0, bar: 1, rate: 1.0, pan: 0.0, amp: s.dynAmp ?? 1.0, dspMode: 'dry', cutMode: 'oneshot' }],
              stackMob: null,
              makeReversed: false,
              extractOnsets: true,
            });
            continue;
          }

          let gain = 1.0;
          if (execImpl === execa && fs.existsSync(outWav)) {
            // Pure linear True-Peak normalize every /v1/music slice to -1.0 dBTP (zero compression/limiting)
            const norm = normalizeWavTruePeakLinear(outWav, outWav, {
              targetTruePeakDbfs: DEFAULT_TARGET_TRUE_PEAK_DBFS,
              allowOverwrite: true,
            });
            st = {
              ...st,
              peakDb: norm.after?.truePeakDbfs ?? st.peakDb,
              truePeakDbfs: norm.after?.truePeakDbfs ?? null,
              integratedLufs: norm.after?.integratedLufs ?? null,
              meanDb: norm.after?.meanDb ?? st.meanDb,
            };
          } else {
            gain = st.peakDb > -60 ? Number(Math.min(2.6, Math.max(0.45, 10 ** ((-2.5 - st.peakDb) / 20))).toFixed(3)) : 1.0;
          }
          vocalSections.push({
            slug: s.slug,
            vi: s.vi,
            t0: Number(s.t0.toFixed(4)),
            dur: Number(targetS.toFixed(4)),
            mode: s.dspMode || 'dry',
            reverbSend: s.reverbSend ?? 0.25,
            gain,
            dynAmp: s.dynAmp ?? 1.0,
            ch: 2,
            path: outWav,
            audit: st,
          });
        }
      }
    }
  }

  // ==========================================================================
  // 2. ENDPOINT B: MULTI-CHARACTER / SPOKEN / MC / CROWD (eleven_v4 TTS)
  // ==========================================================================
  const allTtsClips = [...(assetPlan.ttsClips || []), ...fallbackTtsFromMusic];
  if (allTtsClips.length > 0) {
    const ttsDir = path.join(assetRoot, 'tts');
    const mobDir = path.join(assetRoot, 'mob_stacked');
    const revDir = path.join(assetRoot, 'reversed');
    fs.mkdirSync(ttsDir, { recursive: true });

    await runPool(allTtsClips, concurrency, async (clip) => {
      const roleCfg = registry.roles?.[clip.role] || registry.roles?.[registry.defaultRole] || {};
      const voiceId = roleCfg.voiceId || registry.defaultFallbackVoiceId;
      const stab = clip.stability ?? roleCfg.defaultStability ?? 0.40;
      const sim = clip.similarityBoost ?? 0.80;

      let finalPath = path.join(ttsDir, `${clip.slug}.wav`);
      let finalCh = 1;
      let finalMeta = null;

      if (clip.stackMob?.roles?.length >= 2) {
        const mobPaths = [];
        for (const rName of clip.stackMob.roles) {
          const rCfg = registry.roles?.[rName] || roleCfg;
          const rVid = rCfg.voiceId || registry.defaultFallbackVoiceId;
          const subOut = path.join(ttsDir, `${clip.slug}_${sanitizeSlug(rName)}.wav`);
          const cKey = `tts_${sha256Json({ rVid, text: clip.text, stab: 0.26, sim, v: POSTPROC_VERSION })}`;
          const r = await synthSingleTts({ cacheKey: cKey, voiceId: rVid, text: clip.text, stability: 0.26, similarityBoost: sim, outWav: subOut });
          if (r.ok) mobPaths.push(subOut);
        }
        if (mobPaths.length >= 2) {
          finalPath = path.join(mobDir, `MOB_${clip.slug}.wav`);
          const mobStats = await buildStereoMobStack(mobPaths, clip.stackMob, finalPath, execImpl);
          finalCh = 2;
          finalMeta = { ...mobStats, channels: 2, onsetFrames: extractWavOnsets24Bit(finalPath).onsetFrames };
        }
      }

      if (!finalMeta) {
        const cKey = `tts_${sha256Json({ voiceId, text: clip.text, stab, sim, v: POSTPROC_VERSION })}`;
        const r = await synthSingleTts({ cacheKey: cKey, voiceId, text: clip.text, stability: stab, similarityBoost: sim, outWav: finalPath });
        if (!r.ok) {
          warnings.push(`TTS clip ${clip.slug} failed (${r.error}) — skipped cleanly.`);
          return;
        }
        finalMeta = r.meta;
        finalCh = 1;
      }

      let revPath = null;
      if (clip.makeReversed && fs.existsSync(finalPath)) {
        fs.mkdirSync(revDir, { recursive: true });
        revPath = path.join(revDir, `rev_${clip.slug}.wav`);
        await execImpl('ffmpeg', ['-y', '-v', 'error', '-i', finalPath, '-af', 'areverse,afade=t=in:st=0:d=0.005', '-ar', '48000', '-c:a', 'pcm_s24le', revPath]);
      }

      vocalClips.push({
        slug: clip.slug,
        vi: clip.vi,
        muteMidi: clip.muteMidi !== false,
        ch: finalCh,
        dur: finalMeta.durationSec || 1.0,
        onsets: finalMeta.onsetFrames || [0],
        path: finalPath,
        revPath,
        triggers: clip.triggers || [],
      });
    });
  }

  // ==========================================================================
  // 3. ENDPOINT C: BESPOKE STUDIO FOLEY & DIEGETIC SFX (/v1/sound-generation)
  // ==========================================================================
  if (assetPlan.sfxBanks?.length) {
    const foleyDir = path.join(assetRoot, 'foley');
    fs.mkdirSync(foleyDir, { recursive: true });

    const flatJobs = [];
    for (const bank of assetPlan.sfxBanks) {
      for (const v of bank.variants || []) {
        flatJobs.push({ bankName: bank.bankName, vi: bank.vi, variant: v });
      }
      for (const tr of bank.triggers || []) {
        foleyTriggers.push({ bank: bank.bankName, vi: bank.vi, ...tr });
      }
    }

    await runPool(flatJobs, concurrency, async ({ bankName, variant }) => {
      const outWav = path.join(foleyDir, `${variant.slug}.wav`);
      const cKey = `sfx_${sha256Json({ p: variant.prompt, d: variant.durationSec, i: variant.promptInfluence, v: POSTPROC_VERSION })}`;
      let ok = false;
      let st = null;

      if (cache[cKey] && fs.existsSync(outWav) && fs.statSync(outWav).size > 2000) {
        ok = true;
        st = cache[cKey];
        stats.sfxCached++;
      } else {
        const res = await postElevenLabs({
          url: 'https://api.elevenlabs.io/v1/sound-generation?output_format=wav_48000',
          apiKey: resolvedKey,
          payload: {
            text: variant.prompt,
            duration_seconds: variant.durationSec,
            prompt_influence: variant.promptInfluence ?? 0.78,
          },
          timeoutMs: 65000,
          retryDelayMs,
          fetchImpl,
        });
        if (!res.ok) {
          warnings.push(`SFX ${variant.slug} failed (HTTP ${res.status}) — bank ${bankName} will fall back to local percussion.`);
          return;
        }
        const rawWav = path.join(rawDir, `${cKey}.raw.wav`);
        fs.writeFileSync(rawWav, res.buffer);
        st = await trimAndNormalizeWav(rawWav, outWav, { stereo: true, hpfHz: 50, targetPeakDb: -1.5, execImpl });
        try { fs.unlinkSync(rawWav); } catch { /* ignore */ }
        if (st.durationSec < 0.05 || st.peakDb < -45) {
          warnings.push(`SFX ${variant.slug} silent/empty — skipped cleanly.`);
          return;
        }
        cache[cKey] = st;
        stats.sfxGenerated++;
        ok = true;
      }

      if (ok) {
        if (!foleyBanks[bankName]) foleyBanks[bankName] = [];
        foleyBanks[bankName].push({
          slug: variant.slug,
          path: outWav,
          ch: 2,
          gain: 0.95,
          onsetSec: 0.0,
          rootMidi: 60,
          vel: 2,
          dur: st?.durationSec || variant.durationSec,
        });
      }
    });
  }

  saveCache();

  // Compute owned voice indices (only voices with valid WAV assets that actually replace MIDI!)
  const ownedSet = new Set();
  for (const s of vocalSections) {
    if (s.muteMidi !== false) ownedSet.add(s.vi);
  }
  for (const c of vocalClips) {
    if (c.muteMidi !== false) ownedSet.add(c.vi);
  }

  const hasProducedAssets =
    vocalSections.length > 0 || vocalClips.length > 0 || Object.keys(foleyBanks).length > 0;
  if (!hasProducedAssets) {
    return { ...emptyResult, warnings, stats };
  }

  // Write single unified SuperCollider manifest: assets_manifest.scd
  const manifestPath = path.join(assetRoot, 'assets_manifest.scd');
  const scLines = [
    `// Unified ElevenLabs Studio Asset Manifest for ${stem}`,
    '// Generated by mediocre-sc3 (music / eleven_v4 tts / sound-generation)',
    '(',
    '~sc3Assets = (',
    '\tvocalSections: [',
  ];
  for (const s of vocalSections) {
    scLines.push(
      `\t\t(slug: "${scEscape(s.slug)}", vi: ${s.vi}, t0: ${s.t0}, dur: ${s.dur}, mode: \\${s.mode}, rev: ${s.reverbSend}, gain: ${s.gain}, amp: ${s.dynAmp}, ch: ${s.ch}, path: "${scEscape(s.path)}"),`
    );
  }
  scLines.push('\t],');
  scLines.push('\tvocalClips: [');
  for (const c of vocalClips) {
    const trStr = (c.triggers || [])
      .map(
        (tr) =>
          `(t0: ${tr.t0}, amp: ${tr.amp ?? 1.0}, pan: ${tr.pan ?? 0.0}, rate: ${tr.rate ?? 1.0}, dspMode: \\${tr.dspMode || 'dry'}, cutMode: \\${tr.cutMode || 'oneshot'})`
      )
      .join(', ');
    const revField = c.revPath ? `, revPath: "${scEscape(c.revPath)}"` : '';
    const muteField = c.muteMidi === false ? ', muteMidi: false' : ', muteMidi: true';
    scLines.push(
      `\t\t(slug: "${scEscape(c.slug)}", vi: ${c.vi}${muteField}, ch: ${c.ch}, dur: ${c.dur}, onsets: [${(c.onsets || [0]).join(', ')}], path: "${scEscape(c.path)}"${revField}, triggers: [${trStr}]),`
    );
  }
  scLines.push('\t],');
  scLines.push('\tfoleyBanks: (');
  for (const [bName, zones] of Object.entries(foleyBanks)) {
    const zStr = zones
      .map((z) => `(path: "${scEscape(z.path)}", rootMidi: ${z.rootMidi}, vel: ${z.vel}, gain: ${z.gain}, onsetSec: ${z.onsetSec})`)
      .join(', ');
    scLines.push(`\t\t\\${bName}: [${zStr}],`);
  }
  scLines.push('\t),');
  scLines.push('\tfoleyTriggers: [');
  for (const tr of foleyTriggers) {
    if (!foleyBanks[tr.bank]?.length) continue;
    scLines.push(
      `\t\t(bank: \\${tr.bank}, vi: ${tr.vi}, t0: ${tr.t0}, variantIdx: ${tr.variantIdx ?? 0}, amp: ${tr.amp ?? 0.82}, pan: ${tr.pan ?? 0.0}, rate: ${tr.rate ?? 1.0}, hpf: ${tr.hpf ?? 80}, lpf: ${tr.lpf ?? 14500}),`
    );
  }
  scLines.push('\t]');
  scLines.push(');');
  scLines.push(
    `">>> [MEDIOCRE-EL-ASSETS] Loaded % vocalSections, % vocalClips, % foleyBanks.".format(~sc3Assets[\\vocalSections].size, ~sc3Assets[\\vocalClips].size, ~sc3Assets[\\foleyBanks].size).postln;`
  );
  scLines.push(')');
  fs.writeFileSync(manifestPath, `${scLines.join('\n')}\n`, 'utf8');

  let loudnessProfile = null;
  if (execImpl === execa) {
    const lEvents = [];
    for (const s of vocalSections) {
      const st = s.audit?.integratedLufs !== undefined ? s.audit : (fs.existsSync(s.path) ? measureWavLoudness(s.path) : null);
      if (st && Number.isFinite(st.integratedLufs)) {
        lEvents.push({
          slug: s.slug,
          vi: s.vi,
          t0: s.t0,
          dur: s.dur,
          lufs: st.integratedLufs,
          truePeakDbfs: st.truePeakDbfs ?? DEFAULT_TARGET_TRUE_PEAK_DBFS,
          linearScale: Math.max(0.05, (s.gain || 1) * (s.dynAmp || 1)),
        });
      }
    }
    for (const c of vocalClips) {
      const st = fs.existsSync(c.path) ? measureWavLoudness(c.path) : null;
      if (st && Number.isFinite(st.integratedLufs)) {
        for (const tr of c.triggers || [{ t0: 0, amp: 1.0 }]) {
          lEvents.push({
            slug: c.slug,
            vi: c.vi,
            t0: tr.t0 || 0,
            dur: c.dur || st.durationSec || 1,
            lufs: st.integratedLufs,
            truePeakDbfs: st.truePeakDbfs ?? DEFAULT_TARGET_TRUE_PEAK_DBFS,
            linearScale: Math.max(0.05, tr.amp ?? 1.0),
          });
        }
      }
    }
    if (lEvents.length > 0) {
      loudnessProfile = buildAssetLoudnessProfile({ events: lEvents });
    }
  }

  return {
    enabled: true,
    manifestPath,
    vocalSections,
    vocalClips,
    foleyBanks,
    foleyTriggers,
    ownedVoiceIndices: [...ownedSet],
    warnings,
    stats,
    loudnessProfile,
  };
}
