/**
 * Studio Sample Library Catalog & Voice-to-SC3 Engine Mapper.
 *
 * Maps every voice in any parsed Mediocre ABC composition to real 48 kHz / 24-bit studio WAV banks
 * from the centralized studio_samples/CATALOG.json (ZERO SF2!) plus bespoke core-UGen DSP archetypes,
 * and translates companion Section 6 Audio Processing Suggestions into bar-locked SC3 automation cues.
 */

import fs from 'fs';
import path from 'path';

export const DEFAULT_STUDIO_MANIFEST =
  process.env.SC3_SAMPLE_MANIFEST ||
  '/home/gwohl/code/mediocre-unfucked-cc/studio_samples/master_studio_manifest.scd';

/**
 * Load available bank metadata from CATALOG.json alongside master_studio_manifest.scd.
 * Returns null if not found (mapper still works using built-in bank knowledge).
 * @param {string} [manifestPath]
 * @returns {{ manifest: string, banks: Record<string, { zones: number, min_midi: number, max_midi: number }> } | null}
 */
export function loadStudioCatalog(manifestPath = DEFAULT_STUDIO_MANIFEST) {
  const dir = path.dirname(manifestPath);
  const catalogPath = path.join(dir, 'CATALOG.json');
  try {
    if (fs.existsSync(catalogPath)) {
      const parsed = JSON.parse(fs.readFileSync(catalogPath, 'utf-8'));
      return { manifest: manifestPath, banks: parsed.banks || {} };
    }
  } catch {
    // Graceful fallback
  }
  return null;
}

/**
 * Standard GM drum banks loaded whenever a piece contains a percussion/drum voice.
 */
export const DRUM_BANKS = [
  'kick_elec',
  'perc_bdrum',
  'kick_virt',
  'rust_kick',
  'snare_elec',
  'rust_snare',
  'snare_mod',
  'perc_snare_orch',
  'rim_elec',
  'clap_elec',
  'clap_studio',
  'hh_cl_elec',
  'hh_cl_vcsl',
  'hh_op_elec',
  'hh_op_vcsl',
  'hh_pedal',
  'rust_hat_pedal',
  'perc_tom_lo',
  'rust_tom',
  'timbale_hi',
  'timbale_lo',
  'ride_flat',
  'ride_bell',
  'rust_crash',
  'rust_china',
  'splash_cymb',
  'perc_cymb_swell',
  'perc_gong',
  'woodblock_hi',
  'woodblock_lo',
  'claves',
  'cowbell',
  'vibraslap',
  'tri_mute',
  'tri_open',
  'perc_shaker',
  'taiko_drum',
];

/**
 * Determine the global space/FX profile & master console character from genre/style + Section 6 notes.
 * @param {{ genre: string, classicalGenre: string, modernGenre: string, style: string, section6Text: string }} ctx
 * @returns {{ fxStyle: 'dub_space' | 'bayreuth_hall' | 'chamber_room' | 'industrial_void', masterAmp: number, mbSubDepth: number, kickDuck: number, subDuck: number, glueAmt: number, fxAmt: number, fxDecay: number, masterSatDrive: number }}
 */
export function inferGlobalMixProfile(ctx) {
  const combined = `${ctx.genre} ${ctx.classicalGenre} ${ctx.modernGenre} ${ctx.style} ${ctx.section6Text}`.toLowerCase();

  if (/\b(bug|dub|dancehall|riddim|ragga|reggae|king\s*tubby|sound\s*system|goth\s*trad|steppers|dubstep)\b/.test(combined)) {
    return {
      fxStyle: 'dub_space',
      masterAmp: 0.84,
      mbSubDepth: 0.45,
      kickDuck: 0.30,
      subDuck: 0.45,
      glueAmt: 0.0,
      fxAmt: 0.68,
      fxDecay: 0.76,
      masterSatDrive: 1.0,
    };
  }
  if (/\b(merzbow|noise|industrial|harsh|power\s*electronics|burial|dark\s*ambient|drone)\b/.test(combined)) {
    return {
      fxStyle: 'industrial_void',
      masterAmp: 0.84,
      mbSubDepth: 0.40,
      kickDuck: 0.25,
      subDuck: 0.40,
      glueAmt: 0.0,
      fxAmt: 0.58,
      fxDecay: 0.82,
      masterSatDrive: 1.0,
    };
  }
  if (/\b(venetian\s*snares|breakcore|gabber|jungl|dnb|drum\s*and\s*bass|acid|techno|idm|aphex|squarepusher|footwork)\b/.test(combined)) {
    return {
      fxStyle: 'bayreuth_hall',
      masterAmp: 0.84,
      mbSubDepth: 0.42,
      kickDuck: 0.32,
      subDuck: 0.50,
      glueAmt: 0.0,
      fxAmt: 0.54,
      fxDecay: 0.72,
      masterSatDrive: 1.0,
    };
  }
  if (/\b(wagner|mahler|bruckner|holst|strauss|verdi|shostakovich|symphon|orchestr|opera)\b/.test(combined)) {
    return {
      fxStyle: 'bayreuth_hall',
      masterAmp: 0.86,
      mbSubDepth: 0.0,
      kickDuck: 0.0,
      subDuck: 0.0,
      glueAmt: 0.0,
      fxAmt: 0.56,
      fxDecay: 0.78,
      masterSatDrive: 1.0,
    };
  }
  return {
    fxStyle: 'chamber_room',
    masterAmp: 0.86,
    mbSubDepth: 0.0,
    kickDuck: 0.0,
    subDuck: 0.0,
    glueAmt: 0.0,
    fxAmt: 0.48,
    fxDecay: 0.66,
    masterSatDrive: 1.0,
  };
}

/**
 * Assign stereo pan spreads gracefully across an ensemble so drums & sub stay centered
 * while melodic/harmonic voices get balanced L/R placement.
 * @param {Array<any>} mappedVoices
 */
function balanceStereoPans(mappedVoices) {
  const spreadPositions = [-0.36, 0.36, -0.24, 0.24, -0.46, 0.46, -0.16, 0.16, -0.54, 0.54, -0.30, 0.30];
  let slot = 0;
  for (const v of mappedVoices) {
    if (v.pan !== null && v.pan !== undefined) continue;
    if (v.archetype === 'drums' || v.archetype === 'subBass' || v.isSub) {
      v.pan = 0.0;
    } else {
      v.pan = spreadPositions[slot % spreadPositions.length];
      slot++;
    }
  }
}

/**
 * Map a single parsed ABC voice to a concrete SC3 SynthDef archetype, studio WAV bank(s),
 * initial EQ/HPF/trim/FX send, and Section 6 defaults.
 * @param {any} voiceStat
 * @param {{ genre: string, classicalGenre: string, modernGenre: string, style: string }} ctx
 * @param {Record<string, any> | null} catalogBanks
 */
export function mapVoiceToSc3(voiceStat, ctx, catalogBanks = null) {
  const label = `${voiceStat.id} ${voiceStat.abcV} ${voiceStat.name || ''}`.toLowerCase();
  const prog = voiceStat.program;
  const minM = voiceStat.minMidi || 60;
  const maxM = voiceStat.maxMidi || 60;
  const avgM = voiceStat.avgMidi || 60;
  const genreAll = `${ctx.genre} ${ctx.modernGenre} ${ctx.style}`.toLowerCase();
  const hasBank = (b) => !catalogBanks || Boolean(catalogBanks[b]);
  const pickExisting = (...cands) => cands.find((b) => hasBank(b)) || cands[0];

  const base = {
    vi: voiceStat.vi,
    id: voiceStat.id,
    abcV: voiceStat.abcV,
    name: voiceStat.name || voiceStat.id,
    program: prog,
    archetype: 'acousticSus',
    bank: pickExisting('piano_grand'),
    altBanks: [],
    trim: 1.08,
    pan: null,
    fxSend: 0.38,
    hpf: 60,
    lpf: 13500,
    warmHz: 420,
    warmDb: 1.0,
    presHz: 2400,
    presDb: 1.2,
    drive: 1.22,
    atk: 0.016,
    rel: 0.18,
    dynEqFreq: 3600,
    dynEqMaxCut: 7.0,
    isSub: false,
    drumStyle: /\b(bug|dub|dancehall|riddim|dubstep|goth\s*trad)\b/.test(genreAll)
      ? 'soundSystem'
      : /\b(venetian|breakcore|gabber|jungl|acid|techno)\b/.test(genreAll)
        ? 'breakcore'
        : 'acoustic',
  };

  // 1. Drums / Percussion channel
  if (voiceStat.isDrum) {
    return {
      ...base,
      archetype: 'drums',
      bank: pickExisting('kick_elec'),
      altBanks: DRUM_BANKS.filter((b) => hasBank(b)),
      trim: base.drumStyle === 'acoustic' ? 1.32 : 1.50,
      pan: 0.0,
      fxSend: 0.30,
      hpf: 28,
      lpf: 16500,
      isSub: false,
    };
  }

  // 2. Explicit bespoke electronic / experimental voice-name matches (takes precedence over generic GM proxies!)
  if (/\b(sub|reese|808|sub[\s_-]?bass|riddim[\s_-]?sub|sine[\s_-]?sub)\b/.test(label) || (prog === 38 || prog === 39) && avgM < 48) {
    return {
      ...base,
      archetype: 'subBass',
      bank: null,
      trim: 0.78,
      pan: 0.0,
      fxSend: 0.04,
      hpf: 26,
      lpf: 1200,
      isSub: true,
      reeseAmt: /\b(reese|growl|fuzz|distort)\b/.test(label) ? 0.65 : 0.0,
    };
  }
  if (/\b(303|tb[\s_-]?303|acid)\b/.test(label)) {
    return {
      ...base,
      archetype: 'acid303',
      bank: null,
      trim: 1.04,
      fxSend: 0.32,
      hpf: 95,
      lpf: 10500,
      dynEqFreq: 3400,
    };
  }
  if (/\b(buchla|eurorack|fm[\s_-]?synth|ring[\s_-]?mod|modular)\b/.test(label) || prog === 84 || prog === 85 || prog === 99) {
    return {
      ...base,
      archetype: 'buchlaFm',
      bank: null,
      trim: 0.96,
      fxSend: 0.44,
      hpf: 140,
      lpf: 11200,
      dynEqFreq: 3800,
    };
  }
  if (/\b(tuned[\s_-]?snare|pitch[\s_-]?snare|rush[\s_-]?snare|renoise|comb[\s_-]?snare)\b/.test(label) || voiceStat.id === 'snare') {
    return {
      ...base,
      archetype: 'pitchSnare',
      bank: pickExisting('snare_elec', 'snare_mod'),
      altBanks: ['snare_elec', 'rust_snare', 'snare_mod'].filter((b) => hasBank(b)),
      trim: 1.06,
      fxSend: 0.28,
      hpf: 160,
      lpf: 12000,
      dynEqFreq: 3400,
      dynEqMaxCut: 7.5,
    };
  }
  if (/\b(tuned[\s_-]?kick|gabber[\s_-]?kick|kick[\s_-]?pitch|pitched[\s_-]?kick)\b/.test(label) || voiceStat.id === 'kick') {
    return {
      ...base,
      archetype: 'tunedKick',
      bank: pickExisting('kick_elec', 'kick_virt'),
      altBanks: ['kick_elec', 'kick_virt'].filter((b) => hasBank(b)),
      trim: 1.24,
      pan: 0.0,
      fxSend: 0.14,
      hpf: 30,
      lpf: 6200,
      dynEqFreq: 2800,
    };
  }
  if (/\b(siren|alarm|dub[\s_-]?siren)\b/.test(label)) {
    return {
      ...base,
      archetype: 'dubSiren',
      bank: null,
      trim: 0.90,
      fxSend: 0.72,
      hpf: 240,
      lpf: 6800,
      dynEqFreq: 3600,
      dynEqMaxCut: 7.5,
    };
  }
  if (/\b(rot(?:ting)?[\s_-]?echo|delay[\s_-]?voice|dub[\s_-]?echo|tape[\s_-]?shadow)\b/.test(label)) {
    return {
      ...base,
      archetype: 'rottingEcho',
      bank: null,
      trim: 1.08,
      fxSend: 0.80,
      hpf: 75,
      lpf: 5600,
    };
  }
  if (/\b(growl|fuzz|industrial[\s_-]?bass|distort(?:ed)?[\s_-]?guitar|distort(?:ed)?[\s_-]?bass)\b/.test(label) || prog === 29 || prog === 30) {
    const lowB = pickExisting('ebass_pizz', 'slap_bass');
    const hiB = pickExisting('emily_guitar', 'acoustic_guitar');
    return {
      ...base,
      archetype: 'growlBass',
      bank: avgM < 48 ? lowB : hiB,
      altBanks: [lowB, hiB].filter((b) => hasBank(b)),
      trim: 1.12,
      fxSend: 0.24,
      hpf: 92,
      lpf: 4800,
      dynEqFreq: 2800,
    };
  }
  if (/\b(feedback|merzbow|shriek|noise[\s_-]?wall|harsh[\s_-]?noise|static|crackle)\b/.test(label) || prog === 120 || prog === 121 || prog === 122 || prog === 126 || prog === 127) {
    return {
      ...base,
      archetype: 'feedback',
      bank: null,
      trim: 0.86,
      fxSend: 0.32,
      hpf: avgM > 72 ? 320 : avgM < 45 ? 45 : 140,
      lpf: 9800,
      dynEqFreq: 3800,
      dynEqMaxCut: 8.5,
    };
  }
  if (/\b(anvils?|iron|forged|hammers?|brake[\s_-]?drum)\b/.test(label)) {
    return {
      ...base,
      archetype: 'anvil',
      bank: pickExisting('anvil', 'perc_hammer_metal', 'brake_hit'),
      altBanks: ['anvil', 'perc_hammer_metal', 'brake_hit'].filter((b) => hasBank(b)),
      trim: 1.10,
      fxSend: 0.42,
      hpf: 180,
      lpf: 11200,
    };
  }
  if (/\b(contrabass[\s_-]?sax|subcontrabass[\s_-]?sax|mc[\s_-]?sax|cbsax)\b/.test(label)) {
    return {
      ...base,
      archetype: 'contrabassReed',
      bank: pickExisting('bari_sax', 'bassoon_sus'),
      altBanks: ['bari_sax'].filter((b) => hasBank(b)),
      trim: 1.38,
      fxSend: 0.26,
      hpf: 36,
      lpf: 6200,
    };
  }

  // 3. Acoustic / Orchestral / World / Jazz voice-name + GM program mapping
  // High-priority specific names (before generic GM ranges)
  if (/\b(sopranino|soprano[\s_-]?sax|saxello)\b/.test(label) || prog === 64) {
    return { ...base, archetype: 'acousticSus', bank: pickExisting('saxello', 'alto_sax'), trim: 1.16, fxSend: 0.44, hpf: 170, presHz: 2600, presDb: 2.0, lpf: 11500 };
  }
  if (/\b(alto[\s_-]?sax)\b/.test(label) || prog === 65) {
    return { ...base, archetype: 'acousticSus', bank: pickExisting('alto_sax'), trim: 1.14, fxSend: 0.44, hpf: 120, warmHz: 520, warmDb: 1.6, presHz: 2200, presDb: 1.8 };
  }
  if (/\b(tenor[\s_-]?sax)\b/.test(label) || prog === 66) {
    return { ...base, archetype: 'acousticSus', bank: pickExisting('tenor_sax', 'alto_sax'), trim: 1.16, fxSend: 0.44, hpf: 90, warmHz: 440, warmDb: 2.0, presHz: 1950, presDb: 1.6 };
  }
  if (/\b(bari(?:tone)?[\s_-]?sax)\b/.test(label) || prog === 67) {
    return { ...base, archetype: 'acousticSus', bank: pickExisting('bari_sax', 'bassoon_sus'), trim: 1.22, fxSend: 0.36, hpf: 48, warmHz: 320, warmDb: 2.2, presHz: 1600, presDb: 1.8 };
  }
  if (/\b(wagner[\s_-]?tuba|wtuba|french[\s_-]?horn|horns?)\b/.test(label) || prog === 60 || prog === 61) {
    const isWtuba = /\b(wagner|wtuba)\b/.test(label);
    return {
      ...base,
      archetype: 'acousticSus',
      bank: pickExisting(isWtuba ? 'fhorn_sus' : 'horns_ens', 'fhorn_sus'),
      altBanks: ['fhorn_sus', 'horns_ens', 'fhorn_mute'].filter((b) => hasBank(b)),
      trim: 1.16,
      fxSend: 0.46,
      hpf: isWtuba ? 48 : 65,
      warmHz: 360,
      warmDb: isWtuba ? 2.6 : 1.8,
      lpf: 9200,
    };
  }
  if (/\b(bass[\s_-]?trumpet|basstpt)\b/.test(label)) {
    return {
      ...base,
      archetype: 'acousticSus',
      bank: pickExisting('trombone_sus', 'trumpet_sus'),
      altBanks: ['trombone_sus', 'trumpet_sus', 'trumpet_straightM'].filter((b) => hasBank(b)),
      trim: 1.18,
      fxSend: 0.44,
      hpf: 75,
      warmHz: 380,
      warmDb: 2.2,
      presHz: 1850,
      presDb: 1.8,
      lpf: 9200,
    };
  }
  if (/\b(cornet|flugel|trumpet|trumpets)\b/.test(label) || prog === 56 || prog === 59) {
    const useEns = /\btrumpets\b|section|ens/i.test(label);
    return {
      ...base,
      archetype: 'acousticSus',
      bank: pickExisting(useEns ? 'trumpets_ens' : 'trumpet_sus', 'trumpet_sus'),
      altBanks: ['trumpet_sus', 'trumpet_susvib', 'trumpet_straightM', 'trumpets_ens'].filter((b) => hasBank(b)),
      trim: 1.12,
      fxSend: 0.44,
      hpf: 135,
      warmHz: 480,
      warmDb: 2.2,
      presHz: 2000,
      presDb: 1.2,
      lpf: 9200,
    };
  }
  if (/\b(trombone|low[\s_-]?brass)\b/.test(label) || prog === 57) {
    return {
      ...base,
      archetype: 'acousticSus',
      bank: pickExisting('trombones_ens', 'trombone_sus'),
      altBanks: ['trombone_sus', 'trombones_ens', 'tuba_sus'].filter((b) => hasBank(b)),
      trim: 1.18,
      fxSend: 0.42,
      hpf: 38,
      warmHz: 280,
      warmDb: 2.0,
      lpf: 8800,
    };
  }
  if (/\b(tuba|contrabass[\s_-]?tuba|cimbasso|sousaphone)\b/.test(label) || prog === 58) {
    return { ...base, archetype: 'acousticSus', bank: pickExisting('tuba_sus', 'trombone_sus'), trim: 1.24, fxSend: 0.32, hpf: 32, warmHz: 180, warmDb: 2.4, lpf: 5600 };
  }
  if (/\b(bassoon|contrabassoon)\b/.test(label) || prog === 70) {
    return { ...base, archetype: 'acousticSus', bank: pickExisting('bassoon_sus'), trim: 1.22, fxSend: 0.38, hpf: 44, warmHz: 340, warmDb: 2.4, presHz: 1400, presDb: 1.8, lpf: 7400 };
  }
  if (/\b(oboe|english[\s_-]?horn|cor[\s_-]?anglais)\b/.test(label) || prog === 68 || prog === 69) {
    return { ...base, archetype: 'acousticSus', bank: pickExisting('oboe_vib', 'clarinet_sus'), trim: 1.12, fxSend: 0.42, hpf: 120, warmHz: 520, warmDb: 1.6, lpf: 9600 };
  }
  if (/\b(clarinet|bass[\s_-]?clarinet)\b/.test(label) || prog === 71) {
    return {
      ...base,
      archetype: 'acousticSus',
      bank: pickExisting(minM < 50 ? 'bassoon_sus' : 'clarinet_sus', 'clarinet_sus'),
      altBanks: ['clarinet_sus', 'clarinet_sso', 'bassoon_sus'].filter((b) => hasBank(b)),
      trim: 1.12,
      fxSend: 0.42,
      hpf: minM < 50 ? 48 : 110,
      warmHz: 460,
      warmDb: 1.6,
    };
  }
  if (/\b(piccolo)\b/.test(label) || prog === 72) {
    return { ...base, archetype: 'acousticSus', bank: pickExisting('piccolo_sus', 'flute_sus'), trim: 0.96, fxSend: 0.48, hpf: 280, lpf: 13500, dynEqFreq: 4200 };
  }
  if (/\b(flute|woodwind|winds|ww)\b/.test(label) || prog === 73 || prog === 74) {
    return {
      ...base,
      archetype: 'acousticSus',
      bank: pickExisting('flute_sus', 'clarinet_sus'),
      altBanks: ['bassoon_sus', 'oboe_vib', 'clarinet_sus', 'flute_sus', 'piccolo_sus'].filter((b) => hasBank(b)),
      trim: 1.08,
      fxSend: 0.46,
      hpf: minM < 55 ? 60 : 180,
      lpf: 12500,
    };
  }
  if (/\b(pan[\s_-]?flute|shakuhachi|ocarina|whistle)\b/.test(label) || (prog !== null && prog >= 75 && prog <= 79)) {
    return { ...base, archetype: 'acousticSus', bank: pickExisting('pan_flute', 'flute_sus'), trim: 1.08, fxSend: 0.50, hpf: 180 };
  }

  // Harp & Timpani MUST precede generic GM 40..51 strings catch-all (GM 46 = Harp, GM 47 = Timpani!)
  if (/\b(harps?)\b/.test(label) || prog === 46) {
    return { ...base, archetype: 'pluckedMallet', bank: pickExisting('harp'), trim: 1.10, fxSend: 0.52, hpf: 50, rel: 0.65 };
  }
  if (/\b(timpani|kettle)\b/.test(label) || prog === 47) {
    return { ...base, archetype: 'pluckedMallet', bank: pickExisting('timpani_sso', 'perc_bdrum'), trim: 1.24, fxSend: 0.40, hpf: 34, lpf: 4800, rel: 0.55 };
  }

  // Strings (with high divisi / cello / viola / contrabass / pizzicato / tremolo intelligence!)
  if (/\b(contrabass|double[\s_-]?bass|string[\s_-]?bass|upright[\s_-]?bass)\b/.test(label) || prog === 43 || prog === 32) {
    const isPizz = /\bpizz|upright|jazz\b/.test(label) || prog === 32;
    return {
      ...base,
      archetype: isPizz ? 'pluckedMallet' : 'acousticSus',
      bank: pickExisting(isPizz ? 'contrabass_pizz' : 'contrabass_sus'),
      altBanks: ['contrabass_sus', 'contrabass_pizz'].filter((b) => hasBank(b)),
      trim: 1.24,
      fxSend: 0.28,
      hpf: 32,
      warmHz: 160,
      warmDb: 2.2,
      lpf: 5400,
    };
  }
  if (/\b(cello|celli|strings[\s_-]?lo|strlo|low(?:er)?[\s_-]?strings)\b/.test(label) || prog === 42) {
    const isPizz = /\bpizz\b/.test(label);
    return {
      ...base,
      archetype: isPizz ? 'pluckedMallet' : 'acousticSus',
      bank: pickExisting(isPizz ? 'cello_pizz' : 'cello_sus'),
      altBanks: ['cello_sus', 'cello_pizz', 'contrabass_sus', 'viola_sus'].filter((b) => hasBank(b)),
      trim: 1.18,
      fxSend: 0.44,
      hpf: 44,
      warmHz: 260,
      warmDb: 2.0,
    };
  }
  if (/\b(viola)\b/.test(label) || prog === 41) {
    const isPizz = /\bpizz\b/.test(label);
    return {
      ...base,
      archetype: isPizz ? 'pluckedMallet' : 'acousticSus',
      bank: pickExisting(isPizz ? 'viola_pizz' : 'viola_sus'),
      altBanks: ['viola_sus', 'viola_pizz'].filter((b) => hasBank(b)),
      trim: 1.14,
      fxSend: 0.46,
      hpf: 95,
      warmHz: 380,
      warmDb: 1.6,
    };
  }
  if (/\b(violin|strings|strhi|fiddle|tremolo[\s_-]?str)\b/.test(label) || (prog !== null && prog >= 40 && prog <= 51 && prog !== 46 && prog !== 47)) {
    const isPizz = /\bpizz\b/.test(label) || prog === 45;
    const isTrem = /\btrem\b/.test(label) || prog === 44;
    const isSolo = /\bsolo\b/.test(label) || prog === 40;
    const bank = isPizz
      ? pickExisting('violin_pizz')
      : isTrem
        ? pickExisting('violin_trem', 'violin_sus')
        : isSolo || maxM > 84
          ? pickExisting('solo_violin_sus', 'violin_sus')
          : pickExisting('violin_sus', 'solo_violin_sus');
    return {
      ...base,
      archetype: isPizz ? 'pluckedMallet' : 'acousticSus',
      bank,
      altBanks: ['violin_sus', 'solo_violin_sus', 'violin_trem', 'violin_pizz', 'viola_sus', 'cello_sus'].filter((b) => hasBank(b)),
      trim: 1.10,
      fxSend: 0.50,
      hpf: minM < 52 ? 55 : 140,
      lpf: 12000,
      dynEqFreq: 3800,
    };
  }

  // Keyboards, Mallets, Plucks
  if (/\b(harpsichord|cembalo|clavinet)\b/.test(label) || prog === 6 || prog === 7) {
    return {
      ...base,
      archetype: 'pluckedMallet',
      bank: pickExisting(prog === 7 ? 'tx81z_clavi' : 'hpsd_french', 'hpsd_flemish'),
      trim: 1.06,
      fxSend: 0.38,
      hpf: 75,
    };
  }
  if (/\b(rhodes|electric[\s_-]?piano|epiano|wurlitzer)\b/.test(label) || prog === 4 || prog === 5) {
    return { ...base, archetype: 'pluckedMallet', bank: pickExisting('rhodes_mk1', 'tx81z_piano1'), trim: 1.12, fxSend: 0.44, hpf: 52 };
  }
  if (/\b(piano|grand)\b/.test(label) || (prog !== null && prog >= 0 && prog <= 3)) {
    return { ...base, archetype: 'pluckedMallet', bank: pickExisting('piano_grand'), trim: 1.12, fxSend: 0.42, hpf: 36 };
  }
  if (/\b(organ|pipe[\s_-]?organ|hammond)\b/.test(label) || (prog !== null && prog >= 16 && prog <= 20)) {
    const isPedal = /\bpedal\b/.test(label) || maxM <= 54;
    return {
      ...base,
      archetype: 'acousticSus',
      bank: pickExisting(isPedal ? 'organ_pedal16' : 'organ_great8', 'organ_gedact8', 'organ_reed8'),
      altBanks: ['organ_great8', 'organ_gedact8', 'organ_reed8', 'organ_pedal16'].filter((b) => hasBank(b)),
      trim: 1.10,
      fxSend: 0.54,
      hpf: isPedal ? 30 : 48,
      atk: 0.012,
      rel: 0.22,
    };
  }
  if (/\b(accordion|bandoneon|concertina|harmonium)\b/.test(label) || (prog !== null && prog >= 21 && prog <= 23)) {
    // Hard guard: NEVER map to 'harmonium' (BrettSaxello saxello WAVs); always use 'free_reed' / 'accordion'!
    return { ...base, archetype: 'acousticSus', bank: pickExisting(/\bharmonium\b/.test(label) ? 'free_reed' : 'accordion', 'free_reed'), trim: 1.10, fxSend: 0.38, hpf: 75 };
  }
  if (/\b(harp)\b/.test(label) || prog === 46) {
    return { ...base, archetype: 'pluckedMallet', bank: pickExisting('harp'), trim: 1.10, fxSend: 0.52, hpf: 50, rel: 0.65 };
  }
  if (/\b(timpani|kettle)\b/.test(label) || prog === 47) {
    return { ...base, archetype: 'pluckedMallet', bank: pickExisting('timpani_sso', 'perc_bdrum'), trim: 1.24, fxSend: 0.40, hpf: 34, lpf: 4800, rel: 0.55 };
  }
  if (/\b(marimba)\b/.test(label) || prog === 12) {
    return { ...base, archetype: 'pluckedMallet', bank: pickExisting('marimba_terk', 'marimba_vcsl'), trim: 1.14, fxSend: 0.36, hpf: 65 };
  }
  if (/\b(vibraphone|vibes?)\b/.test(label) || prog === 11) {
    return {
      ...base,
      archetype: 'pluckedMallet',
      bank: pickExisting('vibe_soft', 'vibe_hard'),
      altBanks: ['vibe_soft', 'vibe_hard', 'vibe_bowed'].filter((b) => hasBank(b)),
      trim: 1.12,
      fxSend: 0.48,
      hpf: 85,
      rel: 0.72,
    };
  }
  if (/\b(celesta)\b/.test(label) || prog === 8) {
    return { ...base, archetype: 'pluckedMallet', bank: pickExisting('celesta', 'glockenspiel'), trim: 1.06, fxSend: 0.52, hpf: 160, rel: 0.50 };
  }
  if (/\b(glockenspiel|music[\s_-]?box)\b/.test(label) || prog === 9 || prog === 10) {
    return { ...base, archetype: 'pluckedMallet', bank: pickExisting('glockenspiel', 'tubular_glock'), trim: 0.98, fxSend: 0.50, hpf: 260, rel: 0.55 };
  }
  if (/\b(xylophone)\b/.test(label) || prog === 13) {
    return { ...base, archetype: 'pluckedMallet', bank: pickExisting('xylophone', 'marimba_terk'), trim: 1.04, fxSend: 0.34, hpf: 220 };
  }
  if (/\b(tubular[\s_-]?bell|chimes?)\b/.test(label) || prog === 14) {
    return { ...base, archetype: 'pluckedMallet', bank: pickExisting('tubular_bells'), trim: 1.08, fxSend: 0.56, hpf: 120, rel: 1.2 };
  }
  if (/\b(dulcimer|cimbalom|santoor|zither|dan[\s_-]?tranh|koto|guzheng)\b/.test(label) || prog === 15 || prog === 107) {
    return { ...base, archetype: 'pluckedMallet', bank: pickExisting('dulcimer', 'dan_tranh', 'psaltery_pluck'), trim: 1.08, fxSend: 0.42, hpf: 85 };
  }
  if (/\b(kalimba|mbira|balafon)\b/.test(label) || prog === 108) {
    return { ...base, archetype: 'pluckedMallet', bank: pickExisting('kalimba', 'balafon'), trim: 1.10, fxSend: 0.38, hpf: 110 };
  }
  if (/\b(banjo)\b/.test(label) || prog === 105) {
    return { ...base, archetype: 'pluckedMallet', bank: pickExisting('banjo', 'acoustic_guitar'), trim: 1.10, fxSend: 0.32, hpf: 95 };
  }
  if (/\b(guitar)\b/.test(label) || (prog !== null && prog >= 24 && prog <= 31)) {
    const isElec = prog !== null && prog >= 26;
    return { ...base, archetype: 'pluckedMallet', bank: pickExisting(isElec ? 'emily_guitar' : 'acoustic_guitar'), trim: 1.12, fxSend: 0.38, hpf: 72 };
  }
  if (/\b(slap[\s_-]?bass|electric[\s_-]?bass|bass[\s_-]?guitar|fretless)\b/.test(label) || (prog !== null && prog >= 33 && prog <= 37)) {
    return { ...base, archetype: 'pluckedMallet', bank: pickExisting(prog === 36 || prog === 37 ? 'slap_bass' : 'ebass_pizz', 'ebass_arco'), trim: 1.65, pan: 0.0, fxSend: 0.14, hpf: 32, lpf: 6800 };
  }

  // GM Pitched Percussion (GM 112..118) — NEVER fall through to piano_grand or cello_sus!
  if (/\b(steel[\s_-]?drums?|steel[\s_-]?pan|steelpan)\b/.test(label) || prog === 114) {
    return { ...base, archetype: 'pluckedMallet', bank: pickExisting('vibe_hard', 'nepalese_bowl', 'marimba_vcsl'), trim: 1.18, fxSend: 0.36, hpf: 140, lpf: 13500, rel: 0.38 };
  }
  if (/\b(wood[\s_-]?blocks?|woodblocks?|claves|slit[\s_-]?drum)\b/.test(label) || prog === 115) {
    const isLo = /\b(lo|low|2)\b/.test(label);
    return { ...base, archetype: 'pluckedMallet', bank: pickExisting(isLo ? 'woodblock_lo' : 'woodblock_hi', 'woodblock_vcsl', 'claves'), trim: 2.25, fxSend: 0.28, hpf: 220, lpf: 14500, rel: 0.22 };
  }
  if (/\b(taiko|odaiko|shime[\s_-]?daiko)\b/.test(label) || prog === 116) {
    return { ...base, archetype: 'pluckedMallet', bank: pickExisting('taiko_drum', 'perc_bdrum', 'timpani_sso'), trim: 1.65, fxSend: 0.20, hpf: 32, lpf: 6500, rel: 0.45 };
  }
  if (/\b(melodic[\s_-]?tom|toms?)\b/.test(label) || prog === 117) {
    return { ...base, archetype: 'pluckedMallet', bank: pickExisting('rust_tom', 'perc_tom_lo', 'taiko_drum'), trim: 1.40, fxSend: 0.24, hpf: 42, lpf: 7500, rel: 0.36 };
  }
  if (/\b(synth[\s_-]?drum|808|perc[\s_-]?burst)\b/.test(label) || prog === 118) {
    return { ...base, archetype: 'tunedKick', bank: pickExisting('taiko_drum', 'kick_elec'), trim: 1.30, fxSend: 0.24, hpf: 30, lpf: 7800 };
  }
  if (/\b(agogo|cowbell)\b/.test(label) || prog === 113) {
    return { ...base, archetype: 'pluckedMallet', bank: pickExisting('cowbell', 'anvil', 'nepalese_bowl'), trim: 1.18, fxSend: 0.32, hpf: 300, rel: 0.30 };
  }
  if (/\b(tinkle[\s_-]?bell|singing[\s_-]?bowl|nepalese[\s_-]?bowl)\b/.test(label) || prog === 112) {
    return { ...base, archetype: 'pluckedMallet', bank: pickExisting('nepalese_bowl', 'glockenspiel'), trim: 1.08, fxSend: 0.48, hpf: 240, rel: 0.65 };
  }

  // Choir / Vocals
  if (/\b(vocal[\s_-]?spectre|burial[\s_-]?vox|ghost[\s_-]?vox)\b/.test(label)) {
    return { ...base, archetype: 'acousticSus', bank: pickExisting('burial_vox', 'choir_satb'), trim: 1.16, fxSend: 0.68, hpf: 140, lpf: 7800 };
  }
  if (/\b(choir|chorus|vocal|voice|soprano|alto|tenor|baritone|vox)\b/.test(label) || (prog !== null && prog >= 52 && prog <= 54)) {
    const bank =
      avgM >= 67 ? pickExisting('choir_female', 'choir_satb')
      : avgM <= 54 ? pickExisting('choir_male', 'choir_satb')
      : pickExisting('choir_satb', 'solo_vocal');
    return { ...base, archetype: 'acousticSus', bank, trim: 1.14, pan: 0.0, fxSend: 0.56, hpf: 85, lpf: 9800, atk: 0.045, rel: 0.35 };
  }

  // Synths (GM 80..103)
  if (prog !== null && prog >= 80 && prog <= 87) {
    // Leads: square / saw / synth lead -> acid303 or buchlaFm or rottingEcho
    if (prog === 80) {
      return { ...base, archetype: 'dubSiren', bank: null, trim: 0.94, fxSend: 0.54, hpf: 160, lpf: 7800 };
    }
    return { ...base, archetype: 'acid303', bank: null, trim: 1.0, fxSend: 0.42, hpf: 100, lpf: 9600 };
  }
  if (prog !== null && prog >= 88 && prog <= 103) {
    return { ...base, archetype: 'pad', bank: null, trim: 0.96, fxSend: 0.64, hpf: 80, lpf: 6800, atk: 0.12, rel: 0.55 };
  }
  if (prog === 38 || prog === 39) {
    return { ...base, archetype: 'subBass', bank: null, trim: 0.94, pan: 0.0, fxSend: 0.06, hpf: 30, lpf: 1400, isSub: true };
  }

  // Default intelligent fallback by register
  if (maxM <= 52) {
    return { ...base, archetype: 'acousticSus', bank: pickExisting('cello_sus', 'contrabass_sus'), trim: 1.16, fxSend: 0.34, hpf: 38 };
  }
  return { ...base, archetype: 'pluckedMallet', bank: pickExisting('piano_grand'), trim: 1.10, fxSend: 0.40, hpf: 55 };
}

/**
 * Deterministically parse Section 6 Audio Processing Suggestions (strictly from THIS piece's own .md)
 * into bar-locked SC3 timeCues ({ t0, t1, vi, action, value, resetValue, reason }).
 * @param {string} section6Text
 * @param {any} parsedData
 * @param {Array<any>} mappedVoices
 */
export function extractDeterministicSection6Cues(section6Text, parsedData, mappedVoices) {
  const cues = [];
  if (!section6Text || !parsedData.barTimes || parsedData.barTimes.length === 0) return cues;

  const byBar = new Map();
  const bySegBar = new Map();
  for (const bt of parsedData.barTimes) {
    byBar.set(bt.bar, bt);
    bySegBar.set(`${bt.seg}:${bt.segBar}`, bt);
  }
  // Map named subsection labels from segment titles (e.g. "2d", "4g", "5c", "5d") -> segment number
  const segLabelToNum = new Map();
  for (const s of parsedData.segments || []) {
    const lm = (s.title || '').match(/\b(\d+[a-z])\b/i);
    if (lm) segLabelToNum.set(lm[1].toLowerCase(), s.seg);
  }

  // Match voice references inside a sentence/bullet
  const findMentionedVoices = (line) => {
    const low = line.toLowerCase();
    const matched = [];
    for (const v of mappedVoices) {
      const tokens = [v.id, v.abcV, v.name]
        .filter(Boolean)
        .flatMap((s) => s.toLowerCase().split(/[\s_/()-]+/))
        .filter((t) => t.length >= 3 && !['the', 'and', 'for', 'with', 'voice', 'bar', 'bars', 'seg'].includes(t));
      const vTagRe = new RegExp(`\\bv:${v.abcV.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
      if (vTagRe.test(line) || tokens.some((tok) => low.includes(tok))) {
        matched.push(v);
      }
    }
    return matched;
  };

  // Resolve "Seg X bars A-B", named subsection "2d, bars 21-26" / "5c bar 3 through 5d bar 3", or global "bars A-B"
  const extractTimeWindows = (line) => {
    const windows = [];
    // Pattern 0: Cross-subsection range "5c, bar 3, through 5d, bar 3"
    const crossRe = /\b(\d+[a-z])\s*,?\s*bars?\s*(\d+)\s*,?\s*(?:through|to|-|–|—)\s*(\d+[a-z])\s*,?\s*bars?\s*(\d+)/gi;
    let m;
    while ((m = crossRe.exec(line)) !== null) {
      const s1 = segLabelToNum.get(m[1].toLowerCase());
      const s2 = segLabelToNum.get(m[3].toLowerCase());
      const startBt = s1 ? bySegBar.get(`${s1}:${parseInt(m[2], 10)}`) : null;
      const endBt = s2 ? bySegBar.get(`${s2}:${parseInt(m[4], 10)}`) : null;
      if (startBt && endBt) {
        windows.push({ t0: startBt.t0, t1: endBt.t1, label: `${m[1]} b.${m[2]}..${m[3]} b.${m[4]}` });
      }
    }
    if (windows.length > 0) return windows;

    // Pattern 1: Named subsection "2d, bars 21-26" or "4g, from bar 9"
    const subRe = /\b(\d+[a-z])\s*,?\s*(?:from\s+)?bars?\s*(\d+)(?:\s*[-–—to]+\s*(\d+))?/gi;
    while ((m = subRe.exec(line)) !== null) {
      const segNum = segLabelToNum.get(m[1].toLowerCase());
      if (!segNum) continue;
      const b1 = parseInt(m[2], 10);
      const isFrom = /from\s+bar/i.test(m[0]);
      const segObj = (parsedData.segments || []).find((s) => s.seg === segNum);
      const b2 = m[3] ? parseInt(m[3], 10) : isFrom && segObj ? segObj.bars : b1;
      const startBt = bySegBar.get(`${segNum}:${b1}`);
      const endBt = bySegBar.get(`${segNum}:${b2}`) || startBt;
      if (startBt && endBt) {
        windows.push({ t0: startBt.t0, t1: endBt.t1, label: `${m[1]} bars ${b1}-${b2}` });
      }
    }
    if (windows.length > 0) return windows;

    // Pattern 2: Seg(ment) N bar(s) A[-B]
    const segRe = /\bseg(?:ment)?\s*(\d+)[^.\n;]{0,45}?\b(?:bars?|mm?\.?)\s*(\d+)(?:\s*[-–—to]+\s*(\d+))?/gi;
    while ((m = segRe.exec(line)) !== null) {
      const seg = parseInt(m[1], 10);
      const b1 = parseInt(m[2], 10);
      const b2 = m[3] ? parseInt(m[3], 10) : b1;
      const startBt = bySegBar.get(`${seg}:${b1}`);
      const endBt = bySegBar.get(`${seg}:${b2}`) || startBt;
      if (startBt && endBt) {
        windows.push({ t0: startBt.t0, t1: endBt.t1, label: `Seg ${seg} bars ${b1}-${b2}` });
      }
    }
    if (windows.length > 0) return windows;

    // Pattern 3: Global bars / measures: "bars 45-60", "mm. 12-24", "measure 88"
    const barRe = /\b(?:bars?|mm\.?|measures?)\s*(\d+)(?:\s*[-–—to]+\s*(\d+))?/gi;
    while ((m = barRe.exec(line)) !== null) {
      const b1 = parseInt(m[1], 10);
      const b2 = m[2] ? parseInt(m[2], 10) : b1;
      const startBt = byBar.get(b1);
      const endBt = byBar.get(b2) || startBt;
      if (startBt && endBt) {
        windows.push({ t0: startBt.t0, t1: endBt.t1, label: `bars ${b1}-${b2}` });
      }
    }
    return windows;
  };

  // Split ONLY on top-level bullets (column 0 `- ` / `* ` / `1. `) so nested sub-bullets stay attached to their bar range!
  const bullets = section6Text
    .split(/\n(?=(?:[-*•]\s|\d+\.\s|#{2,6}\s))/)
    .map((b) => b.replace(/\s+/g, ' ').trim())
    .filter((b) => b.length > 15);

  for (const bullet of bullets) {
    const low = bullet.toLowerCase();
    const windows = extractTimeWindows(bullet);
    if (windows.length === 0) continue;

    const voices = findMentionedVoices(bullet);
    if (voices.length === 0) continue;

    // 1. Dynamic HPF / high-pass cue (e.g. "HPF to 135 Hz" or "high-pass at 120 Hz")
    const hpfM = bullet.match(/(?:hpf|high[\s-]?pass)[^0-9]{0,25}(\d{2,3})\s*hz/i);
    if (hpfM) {
      const targetHz = Math.max(40, Math.min(260, parseInt(hpfM[1], 10)));
      for (const w of windows) {
        for (const v of voices) {
          cues.push({
            t0: Number(Math.max(0, w.t0 - 0.04).toFixed(3)),
            t1: Number((w.t1 + 0.02).toFixed(3)),
            vi: v.vi,
            action: 'hpf',
            value: targetHz,
            resetValue: v.hpf,
            reason: `Sec6 HPF ${targetHz}Hz on ${v.id} (${w.label})`,
          });
        }
      }
    }

    // 2. Dynamic EQ / harshness / piercing / tame cue
    if (/\b(dynamic\s*eq|harsh|pierc|tame|shriek|strident|brittle|fatigue|resonance|de-?ess)\b/.test(low)) {
      const freqM = bullet.match(/(\d(?:\.\d)?)\s*k\s*hz/i);
      const lpfM = bullet.match(/(?:lpf|low[\s-]?pass|roll[\s-]?off)[^0-9]{0,25}(\d(?:\.\d)?)\s*k\s*hz/i);
      const lpfHz = lpfM ? Math.round(parseFloat(lpfM[1]) * 1000) : 4800;
      for (const w of windows) {
        for (const v of voices) {
          if (freqM) v.dynEqFreq = Math.round(parseFloat(freqM[1]) * 1000);
          cues.push({
            t0: Number(Math.max(0, w.t0 - 0.04).toFixed(3)),
            t1: Number((w.t1 + 0.02).toFixed(3)),
            vi: v.vi,
            action: 'dynEq',
            value: 0.9,
            resetValue: 0.0,
            reason: `Sec6 Dynamic EQ on ${v.id} (${w.label})`,
          });
          if (lpfM || /\b(soften|gentle\s*lpf|roll[\s-]?off|pierc)\b/.test(low)) {
            cues.push({
              t0: Number(Math.max(0, w.t0 - 0.04).toFixed(3)),
              t1: Number((w.t1 + 0.02).toFixed(3)),
              vi: v.vi,
              action: 'lpf',
              value: Math.max(1800, Math.min(12000, lpfHz)),
              resetValue: 18500,
              reason: `Sec6 LPF ${lpfHz}Hz on ${v.id} (${w.label})`,
            });
          }
        }
      }
    }

    // 3. Soften / lower / duck / pull back trim cue
    if (/\b(lower|soften|pull\s*back|reduce\s*(?:level|gain|trim)|back\s*off|subdue)\b/.test(low)) {
      for (const w of windows) {
        for (const v of voices) {
          cues.push({
            t0: Number(Math.max(0, w.t0 - 0.04).toFixed(3)),
            t1: Number((w.t1 + 0.02).toFixed(3)),
            vi: v.vi,
            action: 'trim',
            value: Number((v.trim * 0.68).toFixed(3)),
            resetValue: v.trim,
            reason: `Sec6 Trim soften on ${v.id} (${w.label})`,
          });
          if (v.archetype === 'dubSiren') {
            cues.push({
              t0: Number(Math.max(0, w.t0 - 0.04).toFixed(3)),
              t1: Number((w.t1 + 0.02).toFixed(3)),
              vi: v.vi,
              action: 'sirenSoften',
              value: 1.0,
              resetValue: 0.0,
              reason: `Sec6 Siren soften on ${v.id} (${w.label})`,
            });
          }
        }
      }
    }
  }

  // Optional synchronized hard-gate cues ONLY when Section 6 explicitly calls for abrupt/hard-gated silence ruptures
  if (/\b(hard[\s-]?gate|abrupt\s*silence|rupture|dead\s*silence|cut\s*reverb|zero\s*tail)\b/i.test(section6Text)) {
    for (const hg of parsedData.hardGates || []) {
      if (hg.dur >= 0.45 && hg.t0 > 0.5 && hg.t1 < parsedData.durationSec - 0.5) {
        cues.push({
          t0: Number((hg.t0 + 0.005).toFixed(3)),
          t1: Number(Math.max(hg.t0 + 0.05, hg.t1 - 0.015).toFixed(3)),
          vi: -1,
          action: 'hardGate',
          value: 0.0,
          resetValue: 1.0,
          reason: `Sec6 3ms Hard-Gate silence (bar ${hg.bar}, ${hg.dur}s)`,
        });
      }
    }
  }

  return cues;
}

/**
 * Build a complete deterministic SC3 Mix Plan for a parsed composition + companion context.
 * @param {any} parsedData
 * @param {any} companionCtx
 * @param {string} [manifestPath]
 */
export function buildDeterministicMixPlan(parsedData, companionCtx, manifestPath = DEFAULT_STUDIO_MANIFEST) {
  const catalog = loadStudioCatalog(manifestPath);
  const catalogBanks = catalog?.banks || null;
  const globalProfile = inferGlobalMixProfile(companionCtx);

  const voices = parsedData.voices.map((vs) => mapVoiceToSc3(vs, companionCtx, catalogBanks));
  balanceStereoPans(voices);

  const timeCues = extractDeterministicSection6Cues(companionCtx.section6Text, parsedData, voices);

  // Collect exact deduplicated set of central studio WAV banks actually needed by this piece
  const bankSet = new Set();
  for (const v of voices) {
    if (v.bank) bankSet.add(v.bank);
    for (const ab of v.altBanks || []) {
      if (ab) bankSet.add(ab);
    }
  }
  const neededBanks = [...bankSet].filter((b) => !catalogBanks || Boolean(catalogBanks[b]));

  return {
    source: 'deterministic',
    manifestPath,
    globalProfile,
    voices,
    timeCues,
    neededBanks,
    section6Summary: companionCtx.section6Text
      ? `Parsed ${timeCues.length} bar-locked Section 6 cue(s) from companion notes.`
      : 'No Section 6 processing notes found; using clean studio balance.',
  };
}
