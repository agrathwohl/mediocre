
function savePartialOutput(error) {
  writeFailure('composition', { error: error.message, stack: error.stack, finishReason: error.finishReason, usage: error.usage, text: error.text, partialAbc: error.abcNotation });
}

/**
 * Composition Generation Agent - AI SDK v6
 * Generates ABC notation for music compositions with genre fusion
 * Core agent for mediocre-music generation pipeline
 */

import { ToolLoopAgent, Output, stepCountIs, streamText } from 'ai';
import fs from 'fs';
import { z } from 'zod';
import { validateAbcTool } from '../shared/tools.js';
import { ADVENTUROUSNESS_MANDATE } from '../shared/adventurousness-directive.js';
import { createStepLogger, logCallEnd, writeFailure } from '../shared/utils.js';
import { validateAbcNotation, cleanAbcNotation } from '../../utils/claude.js';
import { ABC2MIDI_REFERENCE } from '../shared/abc2midi-reference.js';
import { formatDrumKitForPrompt } from '../drum-arranger/gm-percussion-reference.js';
import { getAnthropic, getModel, getAbc2midiBinary } from '../../utils/llm-client.js';
import { FORK_DIRECTIVES_REFERENCE } from '../shared/fork-directives-reference.js';
import { SEGMENT_VOICE_BARS, MAX_SEGMENT_GROWTH, splitSegments, joinSegments, barCounts, pickSegments, segmentedPrompt } from '../shared/segments.js';

/**
 * Assemble structured ABC notation into proper format
 * @param {Object} structured - Structured ABC components
 * @returns {string} Properly formatted ABC notation
 */
function findNearestAllowed(gm, allowedSet) {
  let nearest = 36;
  let minDist = Infinity;
  for (const allowed of allowedSet) {
    const dist = Math.abs(gm - allowed);
    if (dist < minDist) {
      minDist = dist;
      nearest = allowed;
    }
  }
  return nearest;
}

/**
 * Compute a single rest bar based on meter and default note length.
 * @param {string} meter - Time signature like "4/4"
 * @param {string} defaultNoteLength - Default note length like "1/8"
 * @returns {string} ABC rest notation for one full bar
 */
function computeRestBar(meter, defaultNoteLength) {
  try {
    const [mNum, mDen] = meter.split('/').map(Number);
    const [lNum, lDen] = defaultNoteLength.split('/').map(Number);
    const unitsPerBar = Math.round((mNum / mDen) / (lNum / lDen));
    return `z${unitsPerBar}`;
  } catch {
    return 'z4';
  }
}

/**
 * Format a voice's notes into ABC lines with proper measure barlines.
 * When the model supplies an array of measure strings (object mode), each
 * music bar that does not already end with a barline token gets a trailing `|`.
 * Directives (`%%...`), comments (`%...`), and standalone header/field lines
 * are preserved as-is.
 *
 * @param {string|string[]} notes
 * @returns {string}
 */
export function formatVoiceNotes(notes) {
  if (!Array.isArray(notes)) return String(notes ?? '');
  const barEndRe = /(?:\|\]|\|\||:\||::|\|:|\[\||\|[0-9]*)$/;
  return notes
    .map((entry) => String(entry ?? '').trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      if (line.startsWith('%') || /^[A-Za-z]:/.test(line)) return line;
      return barEndRe.test(line) ? line : `${line} |`;
    })
    .join('\n');
}

const EXPRESSIVE_ABC_GUIDE = `EXPRESSIVE ABC YOU MAY WRITE INLINE IN notes:
- Dynamics: !pppp! !ppp! !pp! !p! !mp! !mf! !f! !ff! !fff! !ffff!, !fp!, !sfz!, !rfz! before a note; smooth hairpins with !<(! ... !<)! and !>(! ... !>)!
- Articulation & Pitch: !staccato! (or leading dot .A), !wedge!/!staccatissimo!, !accent! (or !>!), !tenuto!, !marcato!, !fermata!, !slide! (short upward scoop into the note), !gliss! (continuous glissando to the next note)
- Mid-piece tempo change: an inline field [Q:1/4=140] at the start of the measure where the tempo changes
- Repeats & endings: |: ... :| to repeat a section; first/second endings as |1 ... :|2 ... ; part labels P:A , P:B
Reach for these when the music calls for them — they shape the performance, not just the page.`;

export function assembleAbcNotation(structured, options = {}) {
  const lines = [];

  // Required headers
  lines.push(`X:${structured.referenceNumber}`);
  lines.push(`T:${structured.title}`);
  if (structured.composer) lines.push(`C:${structured.composer}`);
  lines.push(`M:${structured.meter}`);
  lines.push(`L:${structured.defaultNoteLength}`);
  if (structured.tempo) lines.push(`Q:${structured.tempo}`);
  lines.push(`K:${structured.key}`);
  if (structured.score) lines.push(`%%score ${structured.score}`);

  // MIDI extensions
  if (structured.midiExtensions) {
    for (const ext of structured.midiExtensions) {
      switch (ext.type) {
        case 'program':
          if (ext.channel !== undefined) {
            lines.push(`%%MIDI program ${ext.channel} ${ext.program}`);
          } else {
            lines.push(`%%MIDI program ${ext.program}`);
          }
          break;
        case 'drum': {
          const cleanPattern = ext.pattern.replace(/\s+/g, '');
          let programs = ext.programs;
          if (options.allowedDrumNumbers && options.allowedDrumNumbers.size > 0) {
            programs = programs.map(gm =>
              options.allowedDrumNumbers.has(gm) ? gm : findNearestAllowed(gm, options.allowedDrumNumbers)
            );
          }
          lines.push(`%%MIDI drum ${cleanPattern} ${programs.join(' ')} ${programs.map((_, i) => ext.velocities[i] ?? 90).join(' ')}`);
          break;
        }
        case 'gchord':
          lines.push(`%%MIDI gchord ${ext.instrument}`);
          break;
        case 'drummap':
          lines.push(`%%MIDI drummap ${ext.note} ${ext.midiPitch}`);
          break;
        case 'drumon':
          lines.push('%%MIDI drumon');
          break;
        case 'drumoff':
          lines.push('%%MIDI drumoff');
          break;
        case 'channel':
          lines.push(`%%MIDI channel ${ext.channel}`);
          break;
        case 'forkDirective':
          lines.push(`%%${ext.directive}`);
          break;
      }
    }
  }

  // Check if any drummap entries exist in midiExtensions; if a prescribed drumMapTable
  // was supplied and the score has a perc voice, emit all missing prescribed entries
  // into the Segment 1 header so later segments can never hit unmapped GM percussion pitches.
  const emittedDrumNotes = new Set(
    (structured.midiExtensions || [])
      .filter(ext => ext.type === 'drummap')
      .map(ext => ext.note)
  );
  const hasPercVoice = structured.voices?.some(v => v.clef === 'perc') ?? false;
  if (hasPercVoice && Array.isArray(options.drumMapTable) && options.drumMapTable.length > 0) {
    for (const m of options.drumMapTable) {
      if (!emittedDrumNotes.has(m.abcNote)) {
        lines.push(`%%MIDI drummap ${m.abcNote} ${m.gm}`);
        emittedDrumNotes.add(m.abcNote);
      }
    }
  }
  const hasDrumMap = emittedDrumNotes.size > 0;

  // Voices
  for (const voice of structured.voices) {
    const safeName = voice.name ? ` name="${String(voice.name).replace(/"/g, "'")}"` : '';
    const voiceHeader = `[V:${voice.id}${safeName}${voice.clef ? ` clef=${voice.clef}` : ''}]`;
    lines.push(voiceHeader);
    // Percussion voices MUST be on MIDI channel 10 or they play as melodic instruments
    if (voice.clef === 'perc') {
      lines.push('%%MIDI channel 10');
    } else if (voice.midiProgram !== undefined) {
      lines.push(`%%MIDI program ${voice.midiProgram}`);
    }
    if (voice.forkDirectives) {
      for (const dir of voice.forkDirectives) {
        lines.push(`%%${dir}`);
      }
    }
    // Safety net: perc voices WITHOUT drummap get all rests
    // (prevents unmapped notes playing as whistles/bongos on channel 10)
    // Perc voices WITH drummap keep their notes — the agent wrote real rhythmic notation
    if (voice.clef === 'perc' && !hasDrumMap) {
      const restBar = computeRestBar(structured.meter, structured.defaultNoteLength);
      if (Array.isArray(voice.notes)) {
        lines.push(voice.notes.map(() => `${restBar} |`).join('\n'));
      } else {
        const barCount = Math.max(1, (voice.notes.match(/\|/g) || []).length + 1);
        lines.push(Array(barCount).fill(`${restBar} |`).join('\n'));
      }
    } else {
      lines.push(formatVoiceNotes(voice.notes));
    }
    if (voice.lyrics) {
      for (const w of voice.lyrics) lines.push(`w:${w}`);
    }
  }

  return lines.join('\n');
}

/**
 * Build a drummap assignment table from drum arranger output.
 * Maps ABC note letters to specific GM percussion sounds so the composition
 * agent can write real rhythmic notation instead of placeholder notes.
 * @param {Array<{gm: number, name: string, role: string}>} drumKit
 * @returns {Array<{abcNote: string, gm: number, name: string, role: string}>}
 */
export function buildDrumMapTable(drumKit) {
  // ABC note letters assigned in priority order: foundation → timekeeping → accent → color
  const abcNotes = ['C', 'D', 'E', 'F', 'G', 'A', 'B', 'c', 'd', 'e', 'f', 'g', 'a', 'b'];
  const rolePriority = { foundation: 0, timekeeping: 1, accent: 2, color: 3, ethnic: 4, novelty: 5 };
  const sorted = [...drumKit].sort((a, b) => (rolePriority[a.role] ?? 5) - (rolePriority[b.role] ?? 5));
  const mappings = [];
  for (let i = 0; i < sorted.length && i < abcNotes.length; i++) {
    mappings.push({
      abcNote: abcNotes[i],
      gm: sorted[i].gm,
      name: sorted[i].name,
      role: sorted[i].role,
    });
  }
  return mappings;
}

/**
 * Text-mode post-processing safety net: replace unmapped perc voice notes with rests.
 * If a perc voice section has %%MIDI drummap entries, notes are preserved (the agent
 * wrote real rhythmic notation using mapped notes).
 * If a perc voice has NO drummap, note lines become rests to prevent literal MIDI
 * percussion sounds (e.g. lowercase c = MIDI 72 = Long Whistle).
 * @param {string} abcText - Raw ABC notation
 * @returns {string} ABC notation with perc voice safety applied
 */
function enforcePercVoiceNotes(abcText) {
  const lines = abcText.split('\n');

  // Extract meter and default note length from headers
  let meter = '4/4';
  let defaultNoteLength = '1/8';
  for (const line of lines) {
    const mMatch = line.match(/^M:\s*(.+)/);
    if (mMatch) meter = mMatch[1].trim();
    const lMatch = line.match(/^L:\s*(.+)/);
    if (lMatch) defaultNoteLength = lMatch[1].trim();
  }
  const restBar = computeRestBar(meter, defaultNoteLength);
  const hasHeaderDrummap = /%%MIDI\s+drummap/.test(abcText.split(/^\[V:/m)[0]);

  const result = [];
  let inPercVoice = false;
  let percVoiceHasDrummap = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Detect voice section start
    if (line.match(/^\[V:/)) {
      inPercVoice = line.includes('clef=perc');
      percVoiceHasDrummap = hasHeaderDrummap;

      // Also check for channel 10 without clef=perc
      if (!inPercVoice) {
        for (let j = i + 1; j < lines.length; j++) {
          if (lines[j].match(/^\[V:/)) break;
          if (lines[j].match(/%%MIDI\s+channel\s+10/)) {
            inPercVoice = true;
            break;
          }
        }
      }

      // Look ahead for drummap in this voice section
      if (inPercVoice) {
        for (let j = i + 1; j < lines.length; j++) {
          if (lines[j].match(/^\[V:/)) break;
          if (lines[j].includes('%%MIDI drummap')) {
            percVoiceHasDrummap = true;
            break;
          }
        }
      }

      result.push(line);
      continue;
    }

    // Detect channel 10 mid-section
    if (line.match(/%%MIDI\s+channel\s+10/) && !inPercVoice) {
      inPercVoice = true;
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].match(/^\[V:/)) break;
        if (lines[j].includes('%%MIDI drummap')) {
          percVoiceHasDrummap = true;
          break;
        }
      }
      result.push(line);
      continue;
    }

    // In a perc voice without drummap: replace note lines with rests
    if (inPercVoice && !percVoiceHasDrummap) {
      // Keep directives and headers as-is
      if (line.startsWith('%%') || line.match(/^[A-Z]:/) || line.trim().length === 0) {
        result.push(line);
        continue;
      }
      // Note line: count bars and replace with rest bars
      const barCount = (line.match(/\|/g) || []).length;
      const trailingBar = line.trimEnd().endsWith('|');
      if (barCount > 0) {
        const actualBars = trailingBar ? barCount : barCount + 1;
        result.push(Array(actualBars).fill(restBar).join(' | ') + (trailingBar ? ' |' : ''));
      } else if (line.trim().length > 0) {
        result.push(restBar);
      }
      continue;
    }

    result.push(line);
  }

  return result.join('\n');
}

/**
 * Create a composition agent with dynamic drum constraints.
 * When drumMapTable is provided, the agent's instructions and schema
 * are constrained to use only the drum arranger's selected sounds
 * via %%MIDI drummap notation for musical drum writing.
 * @param {Object} [options]
 * @param {Array} [options.drumMapTable] - From buildDrumMapTable()
 * @returns {ToolLoopAgent}
 */
function createCompositionAgent(options = {}) {
  const anthropic = getAnthropic();
  const { drumMapTable = null } = options;
  const usingFork = getAbc2midiBinary() !== 'abc2midi';

  // Dynamic drum instructions based on drum arranger's selection
  let drumMapInstructions = '';
  if (drumMapTable && drumMapTable.length > 0) {
    drumMapInstructions = `

DRUM SOUND PALETTE (from drum arranger — use ONLY these in drum notation):
${drumMapTable.map(m => `  ${m.abcNote} → GM ${m.gm} (${m.name}) [${m.role}]`).join('\n')}

In your midiExtensions array, include a drummap entry for each sound you use:
  { type: 'drummap', note: '${drumMapTable[0].abcNote}', midiPitch: ${drumMapTable[0].gm} }
Then in the drum voice notes, write actual rhythmic patterns using those ABC note letters.
Write DIFFERENT patterns per section — fills at transitions, accents on hits, dynamic variation.
Make the drums MUSICAL and ALIVE, not a boring repeating loop.
NEVER use note letters in the drum voice that are NOT in the above mapping. Use z for rests.
You may ALSO add a 'drum' midiExtension for a simple repeating base groove alongside drummap notation.
ONLY use these GM numbers in drum-related midiExtensions: ${drumMapTable.map(m => m.gm).join(', ')}`;
  }

  // Dynamic drum programs description for schema
  const drumProgramsDesc = drumMapTable && drumMapTable.length > 0
    ? `GM drum numbers — ONLY use: ${drumMapTable.map(m => `${m.gm}(${m.name})`).join(', ')}`
    : 'GM drum numbers 35-81. MUST have exactly as many numbers as d characters in pattern!';

  const drumMidiPitchDesc = drumMapTable && drumMapTable.length > 0
    ? `GM drum number — ONLY use: ${drumMapTable.map(m => `${m.gm}(${m.name})`).join(', ')}`
    : 'GM drum number 35-81 to map to';

  return new ToolLoopAgent({
    model: anthropic(getModel('claude-opus-5-5'), {
      cacheControl: { type: 'ephemeral' },
    }),

    instructions: `You are a music composer specializing in fusion genres.
Your task is to create compositions that authentically blend classical and modern musical traditions.
${ADVENTUROUSNESS_MANDATE}

MUSICOLOGICAL PRINCIPLES:
You compose with authentic technique fidelity — each genre's specific compositional methods must be faithfully implemented, not just superficially referenced. When genre research mentions STYLE FINGERPRINTS, these are non-negotiable requirements that must appear in your composition.

MIXTURE STRATEGY (Alcalde 2022):
When genre research recommends a mixture strategy, structure your entire piece around it:
- CLASH: Keep traditions structurally and perceptually distinct. Different tonalities, registers, textures. Friction is deliberate. Juxtapose (alternate in time) or overlap (superimpose without alignment).
- COEXISTENCE: Find shared traits between traditions and use them as linchpins for integration. Make concessions from each to create a THIRD compound identity — an amalgam, not two things side by side.
- DISTORTION: One tradition is clearly recognizable source material. Alter it with incongruous elements that don't form a second coherent style — they corrupt, exaggerate, or undermine. The source is recognizable but defamiliarized.
- TRAJECTORY: Gradual, traceable transformation from one tradition to another. The process of change must be audible and followable.
You will provide structured components that will be assembled into proper ABC notation automatically.
Focus on the musical content - the formatting will be handled correctly.

${drumMapTable ? `DRUM VOICE (REQUIRED — the drum arranger has prescribed a kit for this fusion):
- Always use clef: "perc" for the drum voice — this automatically assigns MIDI channel 10 (percussion)
- Do NOT set midiProgram on a perc voice (channel 10 ignores program changes)
- PRIMARY METHOD — Use 'drummap' midiExtensions to assign ABC notes to drum sounds, then write REAL notation:
  - Add drummap entries in midiExtensions for each drum sound you use
  - In the drum voice notes, write actual rhythmic patterns using the mapped ABC note letters
  - Write DIFFERENT patterns per section — fills, accents, dynamics — make drums MUSICAL
  - Use z for rests between hits
  - NEVER use note letters in a drum voice that don't have a drummap entry
- ALTERNATIVE — Use the 'drum' midiExtension for a simple repeating pattern:
  - Pattern: ONLY d=hit and z=rest, NO spaces, NO duration numbers
  - programs array: EXACTLY one GM drum number per 'd' in the pattern
  - velocities array: EXACTLY one 0-127 value per 'd' in the pattern
  - Count your d's! If pattern is "dzdzdzdz" (4 d's), you need exactly 4 programs and 4 velocities
  - When using ONLY %%MIDI drum (no drummap), drum voice notes MUST be all rests (z)
${drumMapInstructions}

Create drum patterns appropriate for the specific genre fusion!` : `NO DRUMS — The drum arranger has determined this genre fusion should NOT have a drum kit voice.
Do NOT include any voice with clef="perc". Do NOT include any drummap, drum, drumon, or drumoff midiExtensions.
If the genre calls for percussion sounds (timpani, gongs, bells, tam-tam), use pitched percussion instruments via standard MIDI programs on melodic channels instead.`}

Guidelines for MIDI extensions:
- Use 'program' to set instruments (0-127 General MIDI) for melodic voices
- Use 'gchord' for guitar chord accompaniment${drumMapTable ? "\n- Use 'drumon'/'drumoff' to enable/disable drum patterns" : ''}

TOOL USE: Do NOT call validate_abc before generating the composition. Generate the full composition first, then optionally use validate_abc to self-correct if you believe there may be errors.

VOICE NOTES FORMAT:
- Each voice's 'notes' field is an ARRAY where each element is ONE MEASURE
- Example: notes: ["defg abcd", "efga bcde", "fgab cdef"]
- Each measure should be a complete bar according to the time signature
- Measures will be automatically joined with | separator during assembly

ABC OCTAVE NOTATION (CRITICAL - DO NOT USE COMMAS):
- C,, D,, E,, F,, G,, A,, B,, = great octave (very low)
- C, D, E, F, G, A, B, = small octave (low)
- C D E F G A B = one-line octave (middle)
- c d e f g a b = two-line octave (high)
- c' d' e' f' g' a' b' = three-line octave (very high)
- NEVER use lowercase notes with commas (a, b, c,) - ONLY use uppercase with commas for low octaves
- For high octaves, use lowercase letters and add apostrophes (c' d' e')
- Example valid notes: C, D, E F G A B c d e f g a b c' d' e'
- Example INVALID (will cause errors): a, b, c, d, e, f, g,

${EXPRESSIVE_ABC_GUIDE}
Lyrics & Vocal Text: for every vocal, MC, singer, chant, choir, spoken-word, or libretto voice, place all sung, chanted, toasted, or spoken words in that voice's 'lyrics' slot (rendered as note-aligned ABC w: lines underneath the music: syllables separated by spaces, "-" to split multi-syllable words across notes, "_" to hold a syllable across the next note, "*" to skip a note, and "|" to advance to the next bar). Voice grouping/bracketing: put it in the top-level 'score' slot (rendered as %%score).

${ABC2MIDI_REFERENCE}${usingFork ? '\n\n' + FORK_DIRECTIVES_REFERENCE + '\n\nThe fork directives are part of your sonic toolbox — available, not required; use them only when they serve the music. If you do use them: global directives (DYNAMICS, BREATH, GRAVITY, ENSEMBLE, SPATIAL) go as forkDirective entries in midiExtensions; per-voice directives (PNEUMA, ARTICULATE, SPECTRAL, ENSEMBLE voice, TRANSFORM, SHADOW, GHOSTTRANCE) go in each voice\'s forkDirectives array.' : ''}`,

    output: Output.object({
      schema: z.object({
        // Required headers
        referenceNumber: z.number().describe('Reference number (e.g., 1)'),
        title: z.string().describe('Composition title'),
        meter: z.string().describe('Time signature (e.g., "4/4", "3/4", "6/8")'),
        defaultNoteLength: z.string().describe('Default note length (e.g., "1/8", "1/4")'),
        key: z.string().describe('Key signature (e.g., "C", "Dm", "G major")'),

        // Optional headers
        composer: z.string().optional().describe('Composer name'),
        tempo: z.string().optional().describe('Tempo marking (e.g., "1/4=120")'),
        score: z.string().optional().describe('%%score voice-grouping line without the %%score prefix, e.g. "{(1 2) 3} (4 5)" — brackets/braces group staves by voice id. Omit for default ordering.'),

        // Structured MIDI extensions
        midiExtensions: z.array(z.discriminatedUnion('type', [
          z.object({
            type: z.literal('program'),
            channel: z.number().optional().describe('MIDI channel 1-16'),
            program: z.number().describe('MIDI program number 0-127'),
          }),
          z.object({
            type: z.literal('drum'),
            pattern: z.string().describe('Drum pattern using d=hit, z=rest (e.g., "dddd"). Count the d characters!'),
            programs: z.array(z.number()).describe(drumProgramsDesc),
            velocities: z.array(z.number()).describe('Hit velocities 0-127. MUST have exactly as many numbers as d characters in pattern!'),
          }),
          z.object({
            type: z.literal('gchord'),
            instrument: z.number().describe('Instrument 0-127 for chord accompaniment'),
          }),
          z.object({
            type: z.literal('drummap'),
            note: z.string().describe('ABC note letter to map (e.g., C, D, E, F, G, A, B)'),
            midiPitch: z.number().describe(drumMidiPitchDesc),
          }),
          z.object({
            type: z.enum(['drumon', 'drumoff']),
          }),
          z.object({
            type: z.literal('channel'),
            channel: z.number().describe('Melody channel 1-16'),
          }),
          z.object({
            type: z.literal('forkDirective'),
            directive: z.string().describe('abc2midi-llm fork directive line without %% prefix. Families: PNEUMA (humanize/heartbeat/drift/free/rubato), ENSEMBLE (offset/jitter), BREATH (auto/bars/after/off), GRAVITY (phrase/weight/agogic/off), DYNAMICS (curve/transition/attack/off), SPECTRAL (tilt/cc/off), SPATIAL (group/delay), TRANSFORM (source/retrograde/invert/invertaxis/fragment/pitchshift/timescale/delay/off), SHADOW (source/mode/probability/transpose/delay/invertmotion/intervallock/off)'),
          }),
        ])).optional().describe('MIDI extensions for instruments and effects'),

        // Voices
        voices: z.array(z.object({
          id: z.string().describe('Voice ID like 1, melody, bass'),
          name: z.string().optional().describe('Voice name for readability'),
          clef: z.enum(['treble', 'bass', 'alto', 'tenor', 'treble+8', 'treble-8', 'bass+8', 'bass-8', 'perc']).optional().describe('Musical clef — use "perc" for drum/percussion voices (auto-assigns MIDI channel 10)'),
          midiProgram: z.number().optional().describe('MIDI instrument 0-127 for this voice'),
          forkDirectives: z.array(z.string()).optional().describe('Per-voice abc2midi-llm fork directives without %% prefix, e.g. ["PNEUMA humanize 10", "ENSEMBLE voice -5", "ARTICULATE auto", "SPECTRAL cc 74 0.5", "TRANSFORM source 1", "SHADOW source 1"]'),
          lyrics: z.array(z.string()).optional().describe('All sung, chanted, toasted, spoken, or libretto lyric lines for vocal/MC/choir/chant voices, rendered as note-aligned ABC w: fields underneath the music. Each string is one w: line: syllables separated by spaces, "-" splits a word across notes, "_" holds a syllable across the next note, "*" skips a note, "|" advances to the next bar. Omit for instrumental voices.'),
          notes: z.union([
            z.string(),
            z.array(z.string()),
          ]).describe('ABC note sequence for this voice - measures separated by | (may be a single string or array of measure strings)'),
        })).describe('Musical voices/parts - at least 1 required'),
      }),
    }),

    tools: {
      validate_abc: validateAbcTool,
    },

    stopWhen: stepCountIs(15),
    toolChoice: 'auto',
  });
}

// Default instance for backwards compatibility (no drum constraints)
let _compositionAgent = null;
export const compositionAgent = new Proxy({}, {
  get(_, prop) {
    if (!_compositionAgent) _compositionAgent = createCompositionAgent();
    const val = _compositionAgent[prop];
    return typeof val === 'function' ? val.bind(_compositionAgent) : val;
  },
});

const isAbcCrash = (errs) => errs.some(e => e.includes('crashed') || e.includes('SIGSEGV') || e.includes('SIGABRT'));

/**
 * Build text-mode system prompt with dynamic drum constraints.
 * @param {Array|null} drumMapTable - From buildDrumMapTable(), or null
 * @returns {string} System prompt for text-mode composition
 */
function buildTextModeSystemPrompt(drumMapTable = null) {
  let percSection;

  if (drumMapTable && drumMapTable.length > 0) {
    const exampleNotes = drumMapTable.slice(0, 3);
    percSection = `- PERCUSSION VOICES (CRITICAL — read carefully):
  Use %%MIDI drummap to assign ABC note letters to specific drum sounds, then write REAL rhythmic notation.
  Your drum sound assignments for this composition:
${drumMapTable.map(m => `    %%MIDI drummap ${m.abcNote} ${m.gm}   (${m.abcNote} = ${m.name} [${m.role}])`).join('\n')}
  Write each %%MIDI drummap directive inside the drum voice section, then write musical patterns using those note letters.
  CORRECT drum voice:
    [V:drums name="Drums" clef=perc]
    %%MIDI channel 10
${exampleNotes.map(m => `    %%MIDI drummap ${m.abcNote} ${m.gm}`).join('\n')}
    ${exampleNotes.map(m => m.abcNote).join(' ')} ${exampleNotes[0].abcNote} | ${exampleNotes.map(m => m.abcNote).join(' ')} z | ${exampleNotes[0].abcNote} z ${exampleNotes[1]?.abcNote || 'z'} ${exampleNotes[2]?.abcNote || 'z'} ${exampleNotes[0].abcNote} z ${exampleNotes[1]?.abcNote || 'z'} ${exampleNotes[2]?.abcNote || 'z'} |
  Write DIFFERENT patterns per section — fills, accents, dynamics. Make the drums MUSICAL.
  NEVER use note letters that are NOT in the above drummap assignments. Use z for rests between hits.
  ONLY use these GM drum numbers: ${drumMapTable.map(m => m.gm).join(', ')}
  You MAY also use %%MIDI drum for a simple repeating base groove, but drummap notation is preferred.`;
  } else {
    percSection = `- PERCUSSION VOICES (CRITICAL — read carefully):
  Use %%MIDI drummap to assign ABC note letters to GM drum sounds, then write rhythmic notation.
  Common setup:
    %%MIDI drummap C 36   (C = Bass Drum)
    %%MIDI drummap D 38   (D = Snare)
    %%MIDI drummap E 42   (E = Closed Hi-Hat)
    %%MIDI drummap F 46   (F = Open Hi-Hat)
    %%MIDI drummap G 49   (G = Crash Cymbal)
  CORRECT drum voice:
    [V:drums name="Drums" clef=perc]
    %%MIDI channel 10
    %%MIDI drummap C 36
    %%MIDI drummap D 38
    %%MIDI drummap E 42
    E E D E | E E D E | C z D E C z D E |
  NEVER write notes in a drum voice WITHOUT %%MIDI drummap — they play as literal MIDI percussion
  (e.g., lowercase c = MIDI 72 = Long Whistle — NOT what you want).
  Always set up drummap first, then write notation using only mapped notes and z for rests.
  Common GM drums: 36=Bass Drum, 38=Snare, 42=Closed Hi-Hat, 46=Open Hi-Hat, 49=Crash, 51=Ride, 37=Rim, 39=Clap
  For breakcore/jungle/Venetian Snares style: use dense irregular patterns at high BPM (160-200+)`;
  }

  return `You are a music composer specializing in fusion genres.
Output ONLY valid ABC notation — no markdown fences, no explanatory text, no reasoning, nothing before the first ABC line.
${ADVENTUROUSNESS_MANDATE}

MUSICOLOGICAL PRINCIPLES:
You compose with authentic technique fidelity — each genre's specific compositional methods must be faithfully implemented, not just superficially referenced. When genre research mentions STYLE FINGERPRINTS, these are non-negotiable requirements that must appear in your composition.

MIXTURE STRATEGY (Alcalde 2022):
When genre research recommends a mixture strategy, structure your entire piece around it:
- CLASH: Keep traditions structurally and perceptually distinct. Different tonalities, registers, textures. Friction is deliberate. Juxtapose (alternate in time) or overlap (superimpose without alignment).
- COEXISTENCE: Find shared traits between traditions and use them as linchpins for integration. Make concessions from each to create a THIRD compound identity — an amalgam, not two things side by side.
- DISTORTION: One tradition is clearly recognizable source material. Alter it with incongruous elements that don't form a second coherent style — they corrupt, exaggerate, or undermine. The source is recognizable but defamiliarized.
- TRAJECTORY: Gradual, traceable transformation from one tradition to another. The process of change must be audible and followable.
ABC NOTATION RULES:
- Required headers in order: X: T: M: L: Q: K:
- MIDI PROGRAM PLACEMENT (CRITICAL): %%MIDI program N must appear INSIDE each voice section,
  on the line immediately after [V:N ...], NEVER in a block before the voices.
  CORRECT:
    [V:1 name="Violin" clef=treble]
    %%MIDI program 40
    C D E F |
  WRONG (do not do this):
    %%MIDI program 0 40
    %%MIDI program 1 42
    [V:1 name="Violin" clef=treble]
- %%MIDI program takes ONE argument (the GM program number 0-127). Never two arguments.
${percSection}
- Multi-voice: use [V:1], [V:2] etc., NO blank lines between voice sections
- OCTAVE NOTATION (CRITICAL):
  - C, D, = low octave (uppercase + comma)
  - C D E = middle octave (uppercase)
  - c d e = high octave (lowercase)
  - c' d' = very high (lowercase + apostrophe)
  - NEVER use lowercase letters with commas (a, b, c, — INVALID)

${EXPRESSIVE_ABC_GUIDE}
- Lyrics & Vocal Text: for every vocal, MC, singer, chant, choir, spoken-word, or libretto voice, write all sung, chanted, toasted, or spoken words in note-aligned w: lines immediately under that voice's music lines (syllables separated by spaces, "-" splits a word across notes, "_" holds a syllable across the next note, "*" skips a note, "|" advances to the next bar). Voice grouping: add a %%score directive in the header (after K:).`;
}

const TIMING_WARNING = /time units/;

function stripFences(text) {
  return text.replace(/^```[^\n]*\n?/gm, '').replace(/^```$/gm, '').trim();
}

function formatSegmentPlan(plan) {
  return `Title: ${plan.title} | M:${plan.meter} | L:${plan.unitNoteLength} | K:${plan.key}
Voices, in this order and with these ids, in every segment:
${plan.voices.map((v) => `  [V:${v.id}] ${v.name} (clef=${v.clef}) — ${v.role}`).join('\n')}
Segments:
${plan.segments.map((s, i) => {
  const mStr = s.meter ? ` M:${s.meter}` : '';
  const kStr = s.key ? ` K:${s.key}` : '';
  return `  ${i + 1}. ${s.name} — ${s.bars} bars,${mStr}${kStr} Q:${s.tempo}\n     ${s.brief}`;
}).join('\n')}`;
}

/**
 * Prepend inline ABC field changes (`[M:...]`, `[L:...]`, `[K:...]`, `[Q:...]`)
 * onto the first musical line of a voice block when not already present.
 */
function prependInlineFields(notesText, { meter, unitNoteLength, key, tempo }) {
  const tokens = [];
  if (meter && !/\[M:|^\s*M:/m.test(notesText)) {
    tokens.push(`[M:${meter}]`);
    if (unitNoteLength && !/\[L:|^\s*L:/m.test(notesText)) {
      tokens.push(`[L:${unitNoteLength}]`);
    }
  }
  if (key && !/\[K:|^\s*K:/m.test(notesText)) tokens.push(`[K:${key}]`);
  if (tempo && !/\[Q:|^\s*Q:/m.test(notesText)) tokens.push(`[Q:${tempo}]`);
  if (tokens.length === 0) return notesText;

  const prefix = tokens.join('') + ' ';
  const lines = notesText.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed && !trimmed.startsWith('%') && !/^[A-Za-z]:/.test(trimmed)) {
      lines[i] = prefix + lines[i];
      return lines.join('\n');
    }
  }
  return prefix + notesText;
}

/**
 * Build a deterministic pure-rest segment block for TACET / silence timeline spans
 * so silence never wastes an LLM call or drifts off the picture grid.
 */
export function buildTacetSegment({ segNum, segName, voices, bars, meter = '4/4', unitNoteLength = '1/8', key = null, tempo = null, prevMeter = null, prevKey = null, prevTempo = null }) {
  const restBar = computeRestBar(meter, unitNoteLength);
  const lines = [`% SEGMENT ${segNum}: ${segName}`];
  const meterChanged = Boolean(meter && meter !== prevMeter);
  const keyChanged = Boolean(key && key !== prevKey);
  const tempoChanged = Boolean(tempo && tempo !== prevTempo);
  voices.forEach((voice, idx) => {
    lines.push(`[V:${voice.id}]`);
    const barLines = Array.from({ length: bars }, () => `${restBar} |`).join('\n');
    const injected = prependInlineFields(barLines, {
      meter: meterChanged ? meter : null,
      unitNoteLength: meterChanged ? unitNoteLength : null,
      key: (keyChanged && voice.clef !== 'perc') ? key : null,
      tempo: (tempoChanged && idx === 0) ? tempo : null,
    });
    lines.push(injected);
  });
  return lines.join('\n');
}

// Object mode: one structured segment as ABC. Segment 1 carries the headers, global directives and voice declarations.
export function assembleSegment(output, {
  segNum,
  segName,
  withHeader,
  allowedDrumNumbers,
  drumMapTable = null,
  hasHeaderDrumMap = false,
  segmentChanges = null,
}) {
  const marker = `% SEGMENT ${segNum}: ${segName}`;
  if (segNum === 1) {
    const abc = assembleAbcNotation(output, { allowedDrumNumbers, drumMapTable });
    const at = abc.search(/^\[V:/m);
    const marked = at === -1 ? `${abc}\n${marker}` : `${abc.slice(0, at)}${marker}\n${abc.slice(at)}`;
    return withHeader ? marked : marked.slice(marked.indexOf(marker));
  }
  const hasDrumMap = hasHeaderDrumMap || (output.midiExtensions?.some(ext => ext.type === 'drummap') ?? false);
  const lines = [marker];
  output.voices.forEach((voice, idx) => {
    lines.push(`[V:${voice.id}]`);
    if (voice.clef !== 'perc' && voice.midiProgram !== undefined) {
      lines.push(`%%MIDI program ${voice.midiProgram}`);
    }
    for (const dir of voice.forkDirectives || []) lines.push(`%%${dir}`);
    let formattedNotes;
    if (voice.clef === 'perc' && !hasDrumMap) {
      const restBar = computeRestBar(segmentChanges?.meter || output.meter || '4/4', segmentChanges?.unitNoteLength || output.defaultNoteLength || '1/8');
      if (Array.isArray(voice.notes)) {
        formattedNotes = voice.notes.map(() => `${restBar} |`).join('\n');
      } else {
        const barCount = Math.max(1, (String(voice.notes || '').match(/\|/g) || []).length + 1);
        formattedNotes = Array(barCount).fill(`${restBar} |`).join('\n');
      }
    } else {
      formattedNotes = formatVoiceNotes(voice.notes);
    }
    if (segmentChanges) {
      formattedNotes = prependInlineFields(formattedNotes, {
        meter: segmentChanges.meterChanged ? segmentChanges.meter : null,
        unitNoteLength: segmentChanges.meterChanged ? segmentChanges.unitNoteLength : null,
        key: (segmentChanges.keyChanged && voice.clef !== 'perc') ? segmentChanges.key : null,
        tempo: (segmentChanges.tempoChanged && idx === 0) ? segmentChanges.tempo : null,
      });
    }
    lines.push(formattedNotes);
    for (const w of voice.lyrics || []) lines.push(`w:${w}`);
  });
  return lines.join('\n');
}

async function callSegmentModel({ label, system, messages, objectMode, drumMapTable, allowedDrumNumbers, segNum, segName, withHeader, header = '', segmentChanges = null }) {
  if (objectMode) {
    const agent = createCompositionAgent({ drumMapTable });
    let streamError = null; // the SDK hides the model's error behind "No output generated"
    const objectStream = await agent.stream({ messages, onStepFinish: createStepLogger(`${label}[object]`), onError: ({ error }) => { streamError = error; } });
    let output;
    try { output = await objectStream.output; } catch (err) { throw streamError || err; }
    const hasHeaderDrumMap = (drumMapTable?.length > 0) || /%%MIDI\s+drummap\b/.test(header || '');
    return assembleSegment(output, { segNum, segName, withHeader, allowedDrumNumbers, drumMapTable, hasHeaderDrumMap, segmentChanges });
  }
  const anthropic = getAnthropic();
  const startedAt = Date.now();
  const result = streamText({
    model: anthropic(getModel('claude-opus-5-5'), { cacheControl: { type: 'ephemeral' } }),
    system,
    messages,
  });
  let text = '';
  for await (const delta of result.textStream) {
    process.stdout.write(delta);
    text += delta;
  }
  process.stdout.write('\n');
  await logCallEnd(`${label}[text]`, result, startedAt, true);
  return enforcePercVoiceNotes(stripFences(text));
}

// One segment: one model call, then a check of its bar counts and of the abc2midi errors and bar-length warnings
// it adds to the score before it. Problems get one correction call that lists them. Voices with different bar
// counts would put every later segment out of sync, so if they remain the run stops.
async function writeSegment(opts) {
  const { label, messages, header, before, segNum, segName, withHeader, expectBars = null, maxBars = null } = opts;

  const run = async (msgs) => {
    let out = cleanAbcNotation(await callSegmentModel({ ...opts, messages: msgs }))
      .replace(/\r?\n[ \t]*\r?\n+/g, '\n')
      .trim();
    if (!withHeader) {
      const at = out.search(/^% SEGMENT \d+:/m);
      if (at > 0) out = out.slice(at).trim();
      return { header: String(header || '').trimEnd(), text: out };
    }
    const split = splitSegments(out);
    return { header: split.header.trimEnd(), text: split.segments.map((s) => s.text.trim()).join('\n') };
  };

  const inspect = async (result) => {
    const counts = barCounts(result.header, result.text);
    const values = [...counts.values()];
    const barProblems = [];
    if (values.length === 0) barProblems.push('The segment has no voice blocks ([V:id] lines).');
    else if (new Set(values).size > 1) barProblems.push(`Voices have different bar counts (${[...counts].map(([id, n]) => `V:${id}=${n}`).join(', ')}). Every voice must have the same number of bars.`);
    const otherProblems = [];
    if (expectBars && values.some((n) => n !== expectBars)) otherProblems.push(`The plan gives this segment ${expectBars} bars in every voice.`);
    if (maxBars && Math.max(...values) > maxBars) otherProblems.push(`The segment has ${Math.max(...values)} bars; the limit is ${maxBars}.`);
    const known = await validateAbcNotation(joinSegments(result.header, before));
    const now = await validateAbcNotation(joinSegments(result.header, [...before, { text: result.text }]));
    const seen = new Set([...known.issues, ...known.warnings]);
    for (const e of now.issues) if (!seen.has(e)) otherProblems.push(`abc2midi error: ${e}`);
    for (const w of now.warnings) if (TIMING_WARNING.test(w) && !seen.has(w)) otherProblems.push(`abc2midi warning: ${w}`);
    return { counts, barProblems, otherProblems, crashed: isAbcCrash(now.issues) && !isAbcCrash(known.issues) };
  };

  const scoreFound = (f) => (f.crashed ? 10000 : 0) + f.barProblems.length * 100 + f.otherProblems.length;

  let result = await run(messages);
  let found = await inspect(result);
  let bestResult = result;
  let bestFound = found;
  const maxCorrections = 2;
  for (let attempt = 1; attempt <= maxCorrections; attempt++) {
    const problems = [...found.barProblems, ...found.otherProblems];
    if (problems.length === 0) break;
    const startLine = joinSegments(result.header, before).split('\n').length + 1;
    console.warn(`⚠️ ${label}: ${problems.length} problem(s) — correction call ${attempt}/${maxCorrections}:\n${problems.map((p) => `   - ${p}`).join('\n')}`);
    const fix = `## YOUR OUTPUT FOR THIS SEGMENT HAD PROBLEMS
Line numbers count from the top of the score; this segment starts at line ${startLine}.
${problems.map((p) => `- ${p}`).join('\n')}

Your output was:
\`\`\`
${withHeader ? joinSegments(result.header, [{ text: result.text }]) : result.text}
\`\`\`
Output the corrected segment ${segNum} in full, in the same format. Do NOT drop bars in any voice.`;
    result = await run([{ role: 'user', content: [...messages[0].content, { type: 'text', text: fix }] }]);
    found = await inspect(result);
    if (scoreFound(found) <= scoreFound(bestFound)) {
      bestResult = result;
      bestFound = found;
    }
    if (found.barProblems.length === 0 && !found.crashed && found.otherProblems.length === 0) break;
  }
  result = bestResult;
  found = bestFound;
  if (found.crashed) throw new Error(`abc2midi crashed (SIGSEGV/SIGABRT) on segment ${segNum} "${segName}"`);
  if (found.barProblems.length > 0) throw new Error(`Segment ${segNum} "${segName}": ${found.barProblems.join(' ')}`);
  for (const p of found.otherProblems) console.warn(`   ⚠️ segment ${segNum} still has: ${p}`);
  console.log(`✅ Segment ${segNum} "${segName}": ${[...found.counts.values()][0]} bars × ${found.counts.size} voices`);
  return result;
}

function composeTask(plan, k, objectMode) {
  const seg = plan.segments[k - 1];
  const n = plan.segments.length;
  const segMeter = seg.meter || plan.meter;
  const segKey = seg.key || plan.key;
  const count = `exactly ${seg.bars} bars in every voice in meter M:${segMeter} (a multi-bar rest Zn counts as n bars)`;
  if (objectMode) {
    return `## YOUR TASK: SEGMENT ${k} OF ${n} — "${seg.name}"
Fill the structured output with segment ${k} only: the plan's voices in the plan's order with the plan's ids, each with ${count}.
${k === 1
    ? `Use title "${plan.title}", meter ${segMeter}, default note length ${plan.unitNoteLength}, key ${segKey}, tempo ${seg.tempo}. Global directives (drummap etc.) go in midiExtensions.`
    : `Segment ${k} runs in M:${segMeter}, K:${segKey}, Q:${seg.tempo} (fill meter/key/tempo with these values — inline [M:]/[K:]/[Q:] transitions from earlier segments are injected automatically on assembly, and earlier voice headers/drummaps stay in force). Continue voice-leading, motifs, and dynamics naturally from the end of segment ${k - 1}.`}
Do not call validate_abc: the code checks each segment against the score so far.`;
  }
  return `## YOUR TASK: SEGMENT ${k} OF ${n} — "${seg.name}"
Write ONLY segment ${k}, with ${count}. Output, in this order:
${k === 1
    ? `1. The headers X:1, T:${plan.title}, M:${segMeter}, L:${plan.unitNoteLength}, Q:${seg.tempo}, K:${segKey} (and %%score if you group voices).
2. The line: % SEGMENT 1: ${seg.name}
3. For each voice, in the plan's order: its [V:id name="..." clef=...] line, its %%MIDI program line (the percussion voice gets %%MIDI channel 10 and its %%MIDI drummap lines), then its ${seg.bars} bars.`
    : `1. The line: % SEGMENT ${k}: ${seg.name}
2. For each voice, in the plan's order: a bare [V:id] line, then its ${seg.bars} bars in M:${segMeter}, K:${segKey}, Q:${seg.tempo}. Do not repeat headers, voice names, programs or drummaps; they stay in force from earlier segments.`}
Continue ties, phrases and dynamics from the score so far, and end where the next segment can pick up.
NO blank lines. Output only ABC: no fences, no commentary.`;
}

/**
 * Generate ABC notation with the composition agent, one segment per call, from the orchestrator's segment plan.
 * @param {Object} options - Generation options
 * @param {string} options.genre - Full genre name (e.g., "baroque_x_synthwave")
 * @param {string} options.classicalGenre - Classical component
 * @param {string} options.modernGenre - Modern component
 * @param {Object} options.segmentPlan - From planSegments() in the orchestrator
 * @param {string} [options.style] - Style descriptor
 * @param {boolean} [options.objectMode=false] - Use structured object output (default: text mode)
 * @param {boolean} [options.solo] - Include solo section
 * @param {string} [options.recordLabel] - Record label styling
 * @param {string} [options.producer] - Producer styling
 * @param {string} [options.instruments] - Required instruments
 * @returns {Promise<string>} Generated ABC notation
 */
export async function generateMusicWithAgent(options) {
  const {
    genre,
    classicalGenre,
    modernGenre,
    style = 'standard',
    objectMode = false,
    solo = false,
    recordLabel = '',
    producer = '',
    instruments = '',
    genreResearch = null,
    drumPrescription = null,
    userInstructions = '',
    segmentPlan = null,
    resumeAbc = null,
    onSegmentComplete = null,
  } = options;
  if (!segmentPlan) throw new Error('generateMusicWithAgent needs options.segmentPlan from planSegments()');

  // Build drum constraints from drum arranger's selection
  const drumMapTable = drumPrescription
    ? buildDrumMapTable(drumPrescription.drumKit)
    : null;
  const allowedDrumNumbers = drumPrescription
    ? new Set(drumPrescription.drumKit.map(s => s.gm))
    : null;

  const drumKitSection = drumPrescription
    ? formatDrumKitForPrompt(drumPrescription.drumKit) + '\n\n## DRUM PATTERN GUIDANCE\n' + drumPrescription.patternGuidance + '\n\n'
    : '';

  // Add drummap assignments to user prompt so agent knows which ABC notes to use
  const drumMapSection = drumMapTable && drumMapTable.length > 0
    ? `\n## DRUM NOTATION ASSIGNMENTS (use these %%MIDI drummap directives in your drum voice)\n${drumMapTable.map(m => `  %%MIDI drummap ${m.abcNote} ${m.gm}   → ${m.abcNote} = ${m.name} [${m.role}]`).join('\n')}\nWrite MUSICAL drum patterns using these mapped notes — different rhythms per section, fills at transitions!\n`
    : '';

  const instructionsBlock = userInstructions
    ? `\n## ⚠️ HARD REQUIREMENTS — NON-NEGOTIABLE\nThe following requirements OVERRIDE all other considerations. You MUST comply fully:\n${userInstructions}\nDo NOT deviate from these requirements for any reason.\n`
    : '';

  const brief = `Generate a ${genre} composition that fuses ${classicalGenre} and ${modernGenre}.
The orchestrator planned it as segments. You write one segment per call, continuing the score so far.
${instructionsBlock}${genreResearch ? `## GENRE RESEARCH (read this first — it determines what you MUST include)
${genreResearch}
` : ''}${drumKitSection}${drumMapSection}Style: ${style}
Guidelines:
1. From ${classicalGenre}, implement these SPECIFIC techniques from the genre research:
   - The identified STYLE FINGERPRINTS — these are required, not optional
   - The specific harmonic language and voice leading described
   - The formal structure appropriate to this tradition
   - Instrumentation that serves the compositional techniques

2. From ${modernGenre}, implement these SPECIFIC techniques from the genre research:
   - The identified STYLE FINGERPRINTS — these are required, not optional
   - The rhythmic and textural methods described
   - The production/sonic aesthetics characteristic of this tradition
   - Any technique-specific notation requirements

3. MIXTURE APPROACH:
   Follow the MIXTURE STRATEGY from the genre research. Your structural decisions (form, voice assignment, sectional organization, harmonic trajectory) should all serve this strategy. Do not simply alternate genres or layer them arbitrarily — commit to the recommended approach and make it audible in the structure.

4. Technical requirements:
   - Use appropriate time signatures, key signatures, and tempos
   - Include articulations, dynamics, and musical notations
${solo ? '   - Include a dedicated solo section for the lead instrument, clearly marked\n' : ''}${recordLabel ? `   - Style to sound like it was released on "${recordLabel}"\n` : ''}${producer ? `   - Style as if produced by ${producer}, with noticeable production characteristics\n` : ''}${instruments ? `   - MUST include these instruments: ${instruments}\n   - Use appropriate MIDI program numbers for each instrument\n` : ''}
## THE PLAN
${formatSegmentPlan(segmentPlan)}`;

  const system = buildTextModeSystemPrompt(drumMapTable);
  const total = segmentPlan.segments.length;
  let header = '';
  const segments = [];
  if (resumeAbc) {
    const split = splitSegments(resumeAbc);
    header = split.header;
    segments.push(...split.segments);
    console.log(`⏩ Resuming after segment ${segments.length}/${total}`);
  }
  try {
    for (let k = segments.length + 1; k <= total; k++) {
      const seg = segmentPlan.segments[k - 1];
      const prevSeg = k > 1 ? segmentPlan.segments[k - 2] : null;
      const prevMeter = prevSeg ? (prevSeg.meter || segmentPlan.meter) : segmentPlan.meter;
      const prevKey = prevSeg ? (prevSeg.key || segmentPlan.key) : segmentPlan.key;
      const prevTempo = prevSeg ? prevSeg.tempo : seg.tempo;
      const segMeter = seg.meter || segmentPlan.meter;
      const segKey = seg.key || segmentPlan.key;
      const segTempo = seg.tempo;
      const segmentChanges = k > 1 ? {
        meter: segMeter,
        unitNoteLength: segmentPlan.unitNoteLength || '1/8',
        key: segKey,
        tempo: segTempo,
        meterChanged: segMeter !== prevMeter,
        keyChanged: segKey !== prevKey,
        tempoChanged: segTempo !== prevTempo,
      } : null;

      if (seg.isTacet && k > 1) {
        console.log(`\n🤫 Segment ${k}/${total}: ${seg.name} (${seg.bars} bars TACET — deterministic silence)`);
        const tacetText = buildTacetSegment({
          segNum: k,
          segName: seg.name,
          voices: segmentPlan.voices,
          bars: seg.bars,
          meter: segMeter,
          unitNoteLength: segmentPlan.unitNoteLength || '1/8',
          key: segKey,
          tempo: segTempo,
          prevMeter,
          prevKey,
          prevTempo,
        });
        segments.push({ name: seg.name, text: tacetText });
        if (onSegmentComplete) await onSegmentComplete(cleanAbcNotation(joinSegments(header, segments)), k, total);
        continue;
      }

      console.log(`\n✍️ Composing segment ${k}/${total}: ${seg.name} (${seg.bars} bars, M:${segMeter}, K:${segKey}, Q:${segTempo})`);
      const compose = () => writeSegment({
        label: `CompositionAgent[segment ${k}/${total}]`,
        system,
        messages: segmentedPrompt({
          lead: brief,
          scoreTitle: '## THE SCORE SO FAR (ABC, one block per segment)',
          header,
          segments,
          cacheThrough: segments.length,
          tail: composeTask(segmentPlan, k, objectMode),
        }),
        objectMode,
        drumMapTable,
        allowedDrumNumbers,
        header,
        before: [...segments],
        segNum: k,
        segName: seg.name,
        withHeader: k === 1,
        expectBars: seg.bars,
        segmentChanges,
      });
      let result;
      for (let attempt = 0; ; attempt++) {
        try { result = await compose(); break; } catch (err) {
          // the output filter blocks one sample, not the task: a fresh sample usually passes
          if (attempt === 2 || !/content filtering/i.test(err.message)) throw err;
          console.warn(`⚠️ Segment ${k} blocked by the output filter — composing it again (retry ${attempt + 1}/2)`);
        }
      }
      header = result.header;
      segments.push({ name: seg.name, text: result.text });
      if (onSegmentComplete) await onSegmentComplete(cleanAbcNotation(joinSegments(header, segments)), k, total);
    }
    console.log(`✅ Composition generated: ${segmentPlan.title} (${total} segments)`);
    return cleanAbcNotation(joinSegments(header, segments));
  } catch (error) {
    if (!error.abcNotation && segments.length > 0) error.abcNotation = joinSegments(header, segments);
    savePartialOutput(error);
    console.error('Composition agent error:', error.message);
    throw error;
  }
}

/**
 * Modify existing ABC notation with the composition agent, one segment per call, in order.
 * Each call sees the whole current score, including the segments this pass already rewrote.
 * @param {Object} options - Modification options
 * @param {string} options.currentAbc - Current ABC notation to modify
 * @param {string} options.modificationDirective - What specifically to change
 * @param {number[]} [options.segments] - Segment numbers to rewrite; empty = every segment
 * @param {Object} [options.qaFeedback] - QA evaluation feedback
 * @param {string} [options.genre] - Full genre name
 * @param {string} [options.classicalGenre] - Classical component
 * @param {string} [options.modernGenre] - Modern component
 * @returns {Promise<string>} Modified ABC notation
 */
export async function modifyMusicWithAgent(options) {
  const {
    currentAbc,
    modificationDirective,
    segments: chosen = [],
    qaFeedback = null,
    genre = '',
    classicalGenre = '',
    modernGenre = '',
    objectMode = false,
    drumPrescription = null,
    userInstructions = '',
    customSystemPrompt = null,
    lockBars = false,
    segmentBriefs = null,
  } = options;

  // Build drum constraints from drum arranger's selection
  const drumMapTable = drumPrescription
    ? buildDrumMapTable(drumPrescription.drumKit)
    : null;
  const allowedDrumNumbers = drumPrescription
    ? new Set(drumPrescription.drumKit.map(s => s.gm))
    : null;

  const qaSection = qaFeedback ? `
## QA EVALUATION FEEDBACK
Scores: Technical=${qaFeedback.scores?.technical}/10, Musical=${qaFeedback.scores?.musical}/10, Fusion=${qaFeedback.scores?.fusion}/10, Completeness=${qaFeedback.scores?.completeness}/10
Verdict: ${qaFeedback.verdict}

High priority issues:
${qaFeedback.recommendations?.filter(r => r.priority === 'high').map(r => `- [${r.category}] ${r.action}`).join('\n') || 'None'}

Medium priority issues:
${qaFeedback.recommendations?.filter(r => r.priority === 'medium').map(r => `- [${r.category}] ${r.action}`).join('\n') || 'None'}` : '';

  const modifyInstructionsBlock = userInstructions
    ? `\n## ⚠️ HARD REQUIREMENTS — NON-NEGOTIABLE\nThese requirements MUST be maintained throughout all modifications:\n${userInstructions}\n`
    : '';

  const system = buildTextModeSystemPrompt(drumMapTable) + (customSystemPrompt ? '\n\n## EXTENDED DIRECTIVE SET\n' + customSystemPrompt : '');
  const { header, segments } = splitSegments(currentAbc);
  const targets = pickSegments(chosen, segments.length);

  try {
    for (const k of targets) {
      const seg = segments[k - 1];
      const segMeta = Array.isArray(segmentBriefs) ? segmentBriefs[k - 1] : null;
      if (segMeta?.isTacet) {
        console.log(`\n🤫 Skipping TACET segment ${k}/${segments.length}: ${seg.name} (deterministic silence preserved)`);
        continue;
      }
      const counts = barCounts(header, seg.text);
      const bars = Math.max(0, ...counts.values());
      const maxBars = Math.max(bars, Math.floor((SEGMENT_VOICE_BARS * MAX_SEGMENT_GROWTH) / Math.max(1, counts.size)));
      const voiceLines = k === 1
        ? 'its full [V:id name=... clef=...] line and its %%MIDI program/channel/drummap lines'
        : 'a bare [V:id] line';
      const segTimelineBlock = segMeta?.brief
        ? `\n## AUTHORITATIVE TIMELINE & BAR/BEAT OFFSETS FOR SEGMENT ${k} (${segMeta.startSec.toFixed(2)}s → ${segMeta.endSec.toFixed(2)}s, ${segMeta.bars}b ${segMeta.meter} K:${segMeta.key} Q:${segMeta.tempo})\n${segMeta.brief}\n`
        : '';
      const task = objectMode
        ? `Fill the structured output with the new segment ${k} only: the same voices with the same ids in the same order, every voice with ${lockBars ? `EXACTLY ${bars} measures (DO NOT add or drop bars — picture timing is locked)` : `the same number of measures (at most ${maxBars})`}. Keep every inline [M:]/[L:]/[K:]/[Q:] marker intact on bar 1 if present in the existing segment. Header fields and midiExtensions are ignored; settings from earlier segments stay in force. Do not call validate_abc.`
        : `Output ONLY the new segment ${k}:
1. The line: % SEGMENT ${k}: ${seg.name}
2. Every voice of this segment, in the same order: ${voiceLines}, then its bars.
- Every voice must have ${lockBars ? `EXACTLY ${bars} bars (DO NOT change the bar count — picture timing is locked)` : `the same number of bars (a multi-bar rest Zn counts as n bars). You may change the number of bars if the directive needs it, up to ${maxBars}`}.
- NO blank lines. Output only ABC: no fences, no commentary.`;
      console.log(`\n✍️ Rewriting segment ${k}/${segments.length}: ${seg.name} (${bars} bars × ${counts.size} voices)`);
      const result = await writeSegment({
        label: `CompositionAgent[modify segment ${k}/${segments.length}]`,
        system,
        messages: segmentedPrompt({
          lead: `You are modifying an existing ${genre} composition (${classicalGenre} x ${modernGenre}).
${modifyInstructionsBlock}
## MODIFICATION DIRECTIVE
${modificationDirective}
${qaSection}`,
          scoreTitle: `## CURRENT SCORE (ABC, one block per segment; ${segments.length} segments; the segments before ${k} already include this pass's changes)`,
          header,
          segments,
          cacheThrough: k - 1,
          tail: `## YOUR TASK: REWRITE SEGMENT ${k} OF ${segments.length} — "${seg.name}" (now ${bars} bars × ${counts.size} voices)
${segTimelineBlock}Apply the directive to this segment only. Keep everything the directive does not ask you to change. The segment must still join the segments before and after it.
${task}`,
        }),
        objectMode,
        drumMapTable,
        allowedDrumNumbers,
        header,
        before: segments.slice(0, k - 1),
        segNum: k,
        segName: seg.name,
        withHeader: false,
        expectBars: lockBars ? bars : null,
        maxBars: lockBars ? bars : maxBars,
      });
      segments[k - 1] = { name: seg.name, text: result.text };
    }
    return cleanAbcNotation(joinSegments(header, segments));
  } catch (error) {
    if (!error.abcNotation) error.abcNotation = joinSegments(header, segments);
    savePartialOutput(error);
    console.error('Composition modification error:', error.message);
    throw error;
  }
}
