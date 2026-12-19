/**
 * Ornamentation Worker Agent
 * Adds baroque/classical ornaments to ABC notation
 *
 * Ornament types:
 * - T (trill)
 * - M (mordent)
 * - {/} (grace notes)
 * - S (turn)
 * - ~ (slide)
 */

import { streamText } from 'ai';
import { validateAbcNotation } from '../../utils/claude.js';
import { ABC2MIDI_REFERENCE } from '../shared/abc2midi-reference.js';
import { ADVENTUROUSNESS_MANDATE } from '../shared/adventurousness-directive.js';
import { logCallEnd } from '../shared/utils.js';
import { getAnthropic, getModel } from '../../utils/llm-client.js';
import { splitSegments, joinSegments, barCounts, pickSegments, segmentedPrompt } from '../shared/segments.js';

/**
 * Add ornamentation to ABC notation
 * @param {Object} options
 * @param {string} options.abc - Current ABC notation
 * @param {string} options.directive - Specific directive from orchestrator
 * @returns {Promise<string>} Enhanced ABC with ornaments
 */
export async function addOrnamentation(options) {
  const anthropic = getAnthropic();
  const { abc, directive, segments: chosen = [], customSystemPrompt = null } = options;

  console.log('\n🎵 Ornamentation Worker executing...');
  console.log(`   Directive: ${directive}`);

  const systemPrompt = `You are an expert in baroque and classical ornamentation and MIDI expression.
${ADVENTUROUSNESS_MANDATE}

## ABC ORNAMENTATION SYNTAX
- T - trill (rapid alternation between the note and the note above)
- M - mordent (single alternation between the note and the note below)
- {/} - grace notes (small notes before main note, e.g., {C}D)
- S - turn (ornamental figure around a note)
- ~ - slide (smooth approach to a note)

## ORNAMENTATION RULES
1. Place ornament symbols BEFORE the note they decorate
2. Trills (T) work best on longer notes (half notes, whole notes)
3. Mordents (M) add elegance to quarter notes
4. Grace notes {/} create melodic flow
5. Don't over-ornament - tasteful addition is key
6. Respect the musical phrase structure
7. Focus on melodic lines (treble voices), not bass or accompaniment
8. You may also use %%MIDI gracedivider and %%MIDI trim/expand for articulation shaping

${ABC2MIDI_REFERENCE}${customSystemPrompt ? '\n\n## EXTENDED DIRECTIVE SET\n' + customSystemPrompt : ''}`;

  try {
    const { header, segments } = splitSegments(abc);
    for (const k of pickSegments(chosen, segments.length)) {
      const seg = segments[k - 1];
      console.log(`\n🎵 Ornamenting segment ${k}/${segments.length}: ${seg.name}`);
      const startedAt = Date.now();
      const result = streamText({
        model: anthropic(getModel('claude-opus-5-5'), { cacheControl: { type: 'ephemeral' } }),
        system: systemPrompt,
        providerOptions: { anthropic: { effort: 'low' } },
        messages: segmentedPrompt({
          lead: `OUTPUT FORMAT: Raw ABC notation ONLY. No prose, no analysis, no commentary, no markdown fences. Your entire response must be valid ABC notation that abc2midi can compile. Any non-ABC text will destroy the file.\n\nAdd ornaments following this directive: "${directive}"`,
          scoreTitle: 'The whole score, as context (ABC, one block per segment):',
          header,
          segments,
          cacheThrough: k - 1,
          tail: `Output ONLY segment ${k} of ${segments.length} ("${seg.name}") with your ornaments, in full: start with its "% SEGMENT ${k}:" line and keep every [V:...] line, directive and bar. Do not change the number of bars in any voice.\n\nSegment ${k} now:\n${seg.text}`,
        }),
      });

      let enhanced = '';
      for await (const delta of result.textStream) {
        process.stdout.write(delta);
        enhanced += delta;
      }
      process.stdout.write('\n');
      await logCallEnd(`Ornamentation[segment ${k}/${segments.length}]`, result, startedAt, true);

      if (!enhanced.trim()) {
        throw new Error(`Ornamentation worker got no text from the model for segment ${k} (finishReason: ${await result.finishReason}, usage: ${JSON.stringify(await result.usage)})`);
      }

      // Clean up the response (remove markdown code fences if present)
      let cleaned = enhanced
        .replace(/^```[a-z]*\n/gm, '')
        .replace(/\n```$/gm, '')
        .trim();
      const at = cleaned.search(/^% SEGMENT \d+:/m);
      if (at > 0) cleaned = cleaned.slice(at);
      else if (at === -1 && /^% SEGMENT \d+:/m.test(seg.text)) {
        const expectedMarker = seg.text.match(/^% SEGMENT \d+:.*$/m)[0];
        cleaned = `${expectedMarker}\n${cleaned}`;
      }

      const barsBefore = JSON.stringify([...barCounts(header, seg.text)]);
      const barsAfter = JSON.stringify([...barCounts(header, cleaned)]);
      if (barsAfter !== barsBefore) {
        throw new Error(`Ornamentation changed the bar counts of segment ${k} (before ${barsBefore}, after ${barsAfter})`);
      }

      // Verify ornamentation did not introduce new abc2midi syntax errors
      const beforeAbc = joinSegments(header, segments);
      const candidateSegments = segments.map((s, idx) => (idx === k - 1 ? { name: seg.name, text: cleaned } : s));
      const afterAbc = joinSegments(header, candidateSegments);
      const [beforeVal, afterVal] = await Promise.all([
        validateAbcNotation(beforeAbc),
        validateAbcNotation(afterAbc),
      ]);
      if (afterVal.issues.length > beforeVal.issues.length) {
        throw new Error(`Ornamentation introduced new abc2midi error(s) in segment ${k}: ${afterVal.issues.slice(0, 5).join(' | ')}`);
      }

      segments[k - 1] = { name: seg.name, text: cleaned };
    }

    console.log('   ✅ Ornamentation applied');

    return joinSegments(header, segments);

  } catch (error) {
    console.error('Ornamentation worker error:', error.message);
    throw error;
  }
}

/**
 * Example directive formats the orchestrator might send:
 * - "Add trills to violin parts in measures 4-8"
 * - "Add baroque ornamentation (trills and mordents) to the melody in measures 12-16, reduce density by 40%"
 * - "Add grace notes to string sections for smoother transitions"
 * - "Add classical ornamentation throughout, focusing on cadences"
 */
