/**
 * MEDIOCRE Studio Console — Complete Structured CLI Workflow Aggregator
 *
 * Read-only observer that fully parses every CLI artifact & trace.log call into
 * rich, human-readable structured payloads (zero raw JSON dumps in UI):
 *   - ./logs/model-calls.jsonl
 *   - ./logs/trace.log (full per-call JSON/Markdown parsing + live streaming parser)
 *   - <runDir>/*_process.json, *_session.json, *_description.json, *.md
 *   - <runDir>/*.abc, *_iter*.abc, *_branch-*.abc, *_partial.abc
 *   - <runDir>/*_sc3_meta.json, *_sc3_events.tsv, *.scd, *_sc3.sh, *.wav
 */

import fs from 'fs';
import path from 'path';
import { movementOf } from './version-name.js';

const IGNORE_DIRS = new Set([
  'node_modules', '.git', 'dist', 'src', 'tests', 'docs',
  'scripts', 'prompts', 'examples', 'data', 'logs', 'failures', 'thinking-logs',
]);

// A run writes its files while they are read here. Half a file gives what it said before, so nothing vanishes for a moment
const lastGood = new Map();
function readJsonSafe(filePath) {
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    if (filePath.endsWith('_process.json')) lastGood.set(filePath, data);
    return data;
  } catch { return (fs.existsSync(filePath) && lastGood.get(filePath)) || null; }
}

function statSafe(filePath) {
  try { return fs.statSync(filePath); } catch { return null; }
}

function toRel(rootDir, absPath) {
  return path.relative(rootDir, absPath).split(path.sep).join('/');
}

/**
 * Safely try parsing a JSON object embedded in LLM output text.
 * @param {string} text
 */
function tryParseJsonObject(text) {
  if (!text) return null;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * Parse `./logs/model-calls.jsonl`.
 */
export function parseModelCalls(rootDir) {
  const filePath = path.join(rootDir, 'logs', 'model-calls.jsonl');
  const st = statSafe(filePath);
  if (!st) return { exists: false, size: 0, mtimeMs: 0, calls: [] };

  const raw = fs.readFileSync(filePath, 'utf-8');
  const calls = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const obj = JSON.parse(t);
      const inTok = obj.usage?.inputTokens;
      const outTok = obj.usage?.outputTokens;
      const inputTotal = typeof inTok === 'object' ? (inTok?.total ?? 0) : (inTok ?? 0);
      const cacheRead = typeof inTok === 'object' ? (inTok?.cacheRead ?? 0) : 0;
      const cacheWrite = typeof inTok === 'object' ? (inTok?.cacheWrite ?? 0) : 0;
      const noCache = typeof inTok === 'object' ? (inTok?.noCache ?? 0) : 0;
      const outputTotal = typeof outTok === 'object' ? (outTok?.total ?? 0) : (outTok ?? 0);
      const outputText = typeof outTok === 'object' ? (outTok?.text ?? outputTotal) : outputTotal;
      const outputReasoning = typeof outTok === 'object' ? (outTok?.reasoning ?? 0) : 0;

      calls.push({
        call: obj.call,
        time: obj.time,
        model: obj.model || 'unknown',
        kind: obj.kind || 'generate',
        finish: obj.finish || (obj.error ? 'error' : 'unknown'),
        rawFinishReason: obj.rawFinishReason || null,
        seconds: Number(obj.seconds || 0),
        textChars: obj.textChars || 0,
        reasoningChars: obj.reasoningChars || 0,
        toolCalls: obj.toolCalls || 0,
        errors: obj.errors || (obj.error ? [obj.error] : []),
        tokens: { inputTotal, cacheRead, cacheWrite, noCache, outputTotal, outputText, outputReasoning },
      });
    } catch {
      // ignore partial line
    }
  }
  return { exists: true, size: st.size, mtimeMs: st.mtimeMs, calls };
}

/**
 * Extract voice & bar counts from a completed or streaming score object/ABC.
 */
function extractScoreProgress(text, parsedObj = null) {
  if (parsedObj && Array.isArray(parsedObj.voices) && parsedObj.voices.length > 0) {
    const voices = parsedObj.voices.map((v) => {
      const barStrings = Array.isArray(v.notes) ? v.notes.map((s) => String(s)) : [];
      const lastBar = barStrings.length > 0 ? barStrings[barStrings.length - 1] : '';
      const noteCount = barStrings.reduce((acc, s) => acc + (s.match(/[A-Ga-g]/g)?.length || 0), 0);
      return {
        id: String(v.id ?? ''),
        name: String(v.name ?? `Voice ${v.id}`),
        clef: String(v.clef ?? 'treble'),
        midiProgram: v.midiProgram !== undefined ? Number(v.midiProgram) : null,
        bars: barStrings.length,
        completed: true,
        noteCount,
        lastBar: lastBar.slice(0, 140),
        sampleBars: barStrings.slice(-2),
      };
    });
    return {
      title: parsedObj.title || null,
      meter: parsedObj.meter || null,
      key: parsedObj.key || null,
      tempo: parsedObj.tempo || null,
      voices,
      voiceCount: voices.length,
      totalBars: voices.reduce((s, v) => s + v.bars, 0),
      totalNotes: voices.reduce((s, v) => s + v.noteCount, 0),
      activeVoice: voices[voices.length - 1] || null,
    };
  }

  if (!text) return null;
  const voices = [];
  const voiceHeaderRe = /\{"id"\s*:\s*"([^"]+)"\s*,\s*"name"\s*:\s*"([^"]+)"(?:\s*,\s*"clef"\s*:\s*"([^"]+)")?(?:\s*,\s*"midiProgram"\s*:\s*(\d+))?[\s\S]*?"notes"\s*:\s*\[/g;
  const matches = [];
  let m;
  while ((m = voiceHeaderRe.exec(text)) !== null) {
    matches.push({ id: m[1], name: m[2], clef: m[3] || 'treble', midiProgram: m[4] ? Number(m[4]) : null, notesStart: m.index + m[0].length });
  }
  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i];
    const nextStart = i + 1 < matches.length ? matches[i + 1].notesStart : text.length;
    const slice = text.slice(cur.notesStart, nextStart);
    let inStr = false, escaped = false, closeIdx = -1;
    for (let k = 0; k < slice.length; k++) {
      const ch = slice[k];
      if (escaped) { escaped = false; continue; }
      if (ch === '\\' && inStr) { escaped = true; continue; }
      if (ch === '"') { inStr = !inStr; continue; }
      if (!inStr && ch === ']') { closeIdx = k; break; }
    }
    const completed = closeIdx !== -1;
    const arrayBody = completed ? slice.slice(0, closeIdx) : slice;
    const barStrings = [];
    const barRe = /"((?:[^"\\]|\\.)*)"/g;
    let bm;
    while ((bm = barRe.exec(arrayBody)) !== null) barStrings.push(bm[1]);
    const noteCount = barStrings.reduce((acc, s) => acc + (s.match(/[A-Ga-g]/g)?.length || 0), 0);
    voices.push({
      id: cur.id, name: cur.name, clef: cur.clef, midiProgram: cur.midiProgram,
      bars: barStrings.length, completed, noteCount,
      lastBar: (barStrings[barStrings.length - 1] || '').slice(0, 140),
      sampleBars: barStrings.slice(-2),
    });
  }
  if (!voices.length) return null;
  return {
    title: text.match(/"title"\s*:\s*"([^"]+)"/)?.[1] || null,
    meter: text.match(/"meter"\s*:\s*"([^"]+)"/)?.[1] || null,
    key: text.match(/"key"\s*:\s*"([^"]+)"/)?.[1] || null,
    tempo: text.match(/"tempo"\s*:\s*"([^"]+)"/)?.[1] || null,
    voices,
    voiceCount: voices.length,
    totalBars: voices.reduce((s, v) => s + v.bars, 0),
    totalNotes: voices.reduce((s, v) => s + v.noteCount, 0),
    activeVoice: voices.find((v) => !v.completed) || voices[voices.length - 1] || null,
  };
}

/**
 * Accurately classify ANY trace call by inspecting its FULL parsed JSON keys or markdown/tool signature,
 * and generate a clean human-readable headline + excerpt (NEVER raw JSON!).
 */
function classifyAndSummarizeCall(text, thinking, toolCalls, kind, parsedObj) {
  // 1. Tool-only validation calls (`validate_abc`)
  if (toolCalls.length > 0 && !text.trim()) {
    const first = toolCalls[0];
    const toolName = first.split(/\s+/)[0];
    const fileMatch = first.match(/"filePath"\s*:\s*"([^"]+)"/);
    const fname = fileMatch ? path.basename(fileMatch[1]) : first.slice(0, 60);
    const edits = toolCalls.filter((t) => /^(insert|remove)_directive\b/.test(t)).length;
    const told = edits ? `Put in or took out ${edits} performance ${edits === 1 ? 'setting' : 'settings'}` : { read_abc_file: `Read ${fname}`, show_bars: 'Looked at some bars', validate: 'Checked the score' }[toolName] || `Validated ${fname}`;
    return {
      stage: 'validate_abc',
      label: toolName === 'validate_abc' ? 'ABC Validator' : told,
      color: '#38bdf8',
      headline: told,
      excerpt: edits ? first.slice(0, 200) : `Tool invocation: ${toolName} on ${fname}`,
      workerTool: /^(insert_directive|remove_directive|show_bars|validate)\b/.test(first),
    };
  }

  // 2. Parsed JSON objects — 100% deterministic classification by schema keys!
  if (parsedObj) {
    if ('overallArc' in parsedObj && Array.isArray(parsedObj.movements)) {
      const firstSentence = String(parsedObj.overallArc || '').split('\n')[0].slice(0, 190);
      return {
        stage: 'movement_planner',
        label: 'Movement Planner',
        color: '#818cf8',
        headline: `Planned ${parsedObj.movements.length}-Movement Symphonic Arc`,
        excerpt: firstSentence,
      };
    }
    if ('drumKit' in parsedObj && 'patternGuidance' in parsedObj) {
      const cnt = parsedObj.drumKit?.length || 0;
      const names = (parsedObj.drumKit || []).slice(0, 5).map((d) => d.name).join(', ');
      return {
        stage: 'drum_arranger',
        label: 'Drum Arranger',
        color: '#f59e0b',
        headline: parsedObj.noDrums ? 'Prescribed No Drum Kit' : `Prescribed ${cnt}-Pad GM Percussion Kit`,
        excerpt: names ? `${names}${cnt > 5 ? ` + ${cnt - 5} more` : ''}` : String(parsedObj.reasoning || '').slice(0, 180),
      };
    }
    if ('unitNoteLength' in parsedObj && Array.isArray(parsedObj.segments) && Array.isArray(parsedObj.voices)) {
      const totalBars = parsedObj.segments.reduce((s, x) => s + (x.bars || 0), 0);
      return {
        stage: 'segment_planner',
        label: 'Segment Planner',
        color: '#38bdf8',
        headline: `${parsedObj.title || 'Movement Plan'} · ${parsedObj.voices.length} Voices · ${parsedObj.segments.length} Segments`,
        excerpt: `${totalBars} total bars · Meter ${parsedObj.meter} · Key ${parsedObj.key} · L:${parsedObj.unitNoteLength}`,
      };
    }
    if ('fxStyle' in parsedObj && 'mbSubDepth' in parsedObj) {
      return {
        stage: 'sc3_mix_agent',
        label: 'SC3 Mix Engineer',
        color: '#10b981',
        headline: `SC3 Studio Mix · ${parsedObj.fxStyle} · ${parsedObj.voices?.length || 0} Channels · ${parsedObj.cues?.length || 0} Sec. 6 Cues`,
        excerpt: String(parsedObj.mixNotes || parsedObj.vocalStrategy || '').slice(0, 210),
      };
    }
    if ('scdCode' in parsedObj && 'defName' in parsedObj) {
      return { stage: 'sound_designer', label: 'Sound Designer', color: '#10b981', headline: `New sound: ${parsedObj.defName}`, excerpt: String(parsedObj.description || '').slice(0, 220) };
    }
    if (Array.isArray(parsedObj.cues) && Array.isArray(parsedObj.ramps) && 'ignoredEditorialCount' in parsedObj) {
      return { stage: 'conductor', label: 'Conductor', color: '#10b981', headline: `Made ${parsedObj.cues.length + parsedObj.ramps.length} moves from the words in the score`, excerpt: String(parsedObj.summary || '').slice(0, 220) };
    }
    if (['accept', 'revise_sc3', 'revise_composition'].includes(parsedObj.action) && 'reasoning' in parsedObj) {
      return { stage: 'audio_decision', label: 'Orchestrator, after listening', color: '#f59e0b', headline: { accept: 'Accepted the recording', revise_sc3: 'Sends the sound back for changes', revise_composition: 'Sends the notes back for changes' }[parsedObj.action], excerpt: String(parsedObj.directive || parsedObj.reasoning || '').slice(0, 220) };
    }
    if ('verdict' in parsedObj && 'sonicIssues' in parsedObj) {
      return { stage: 'audio_critic', label: 'Audio Critic', color: '#f43f5e', headline: `After listening: ${String(parsedObj.verdict).replace(/_/g, ' ')}`, excerpt: String(parsedObj.summary || '').slice(0, 220) };
    }
    if ('verdict' in parsedObj && parsedObj.scores && typeof parsedObj.scores === 'object') {
      const vals = Object.values(parsedObj.scores).map(Number).filter(Number.isFinite);
      const avg = vals.length ? (vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(1) : '?';
      return {
        stage: 'qa_critic',
        label: 'QA Critic',
        color: '#f43f5e',
        headline: `QA Verdict: ${String(parsedObj.verdict).toUpperCase()} (${avg}/10 avg)`,
        excerpt: String(parsedObj.summary || '').slice(0, 220),
      };
    }
    if ('action' in parsedObj && 'reasoning' in parsedObj && ('directive' in parsedObj || 'expectedImprovement' in parsedObj)) {
      const act = parsedObj.action === 'done'
        ? 'Orchestrator: DONE'
        : `Orchestrator → ${parsedObj.agent || 'worker'}${parsedObj.segments?.length ? ` (segs ${parsedObj.segments.join(', ')})` : ''}`;
      return {
        stage: 'orchestrator',
        label: 'Orchestrator',
        color: '#f59e0b',
        headline: act,
        excerpt: String(parsedObj.directive || parsedObj.reasoning || '').slice(0, 220),
      };
    }
    if ('drumMapEntries' in parsedObj || 'beatDirectives' in parsedObj) {
      return {
        stage: 'worker_drums',
        label: 'Drum Specialist',
        color: '#f59e0b',
        headline: `Drum Specialist Rewrite · ${parsedObj.notes?.length || 0} bars · ${parsedObj.drumMapEntries?.length || 0} pads`,
        excerpt: `${parsedObj.forkDirectives?.length || 0} Pneuma directives · ${parsedObj.beatDirectives?.length || 0} beat rules`,
      };
    }
    if (Array.isArray(parsedObj.voices) && ('referenceNumber' in parsedObj || 'midiExtensions' in parsedObj || parsedObj.voices[0]?.notes)) {
      const vCnt = parsedObj.voices.length;
      const bCnt = parsedObj.voices[0]?.notes?.length || 0;
      const totalBars = parsedObj.voices.reduce((s, v) => s + (v.notes?.length || 0), 0);
      return {
        stage: 'composer',
        label: 'Composer',
        color: '#f43f5e',
        headline: `${parsedObj.title || 'Score Segment'} · ${vCnt} voices × ${bCnt} bars`,
        excerpt: `Meter ${parsedObj.meter || '?'} · Key ${parsedObj.key || '?'} · Tempo ${parsedObj.tempo || '?'} · ${totalBars} voice-bars`,
      };
    }
  }

  // 3. Partial streaming JSON classification (when call is still mid-flight!)
  if (/^\s*\{/.test(text)) {
    if (/"overallArc"\s*:/.test(text)) {
      return { stage: 'movement_planner', label: 'Movement Planner', color: '#818cf8', headline: 'Planning Symphonic Movement Arc…', excerpt: 'Streaming overall arc and shared themes' };
    }
    if (/"drumKit"\s*:/.test(text)) {
      return { stage: 'drum_arranger', label: 'Drum Arranger', color: '#f59e0b', headline: 'Prescribing Drum Kit…', excerpt: 'Selecting GM percussion kit and pattern rules' };
    }
    if (/"unitNoteLength"\s*:/.test(text)) {
      return { stage: 'segment_planner', label: 'Segment Planner', color: '#38bdf8', headline: 'Planning Voices & Segments…', excerpt: 'Mapping voice roster and segment bar budgets' };
    }
    if (/"fxStyle"\s*:/.test(text)) {
      return { stage: 'sc3_mix_agent', label: 'SC3 Mix Engineer', color: '#10b981', headline: 'Designing SuperCollider Mix…', excerpt: 'Assigning 24-bit studio WAV banks and Section 6 cues' };
    }
    if (/"scdCode"\s*:/.test(text)) {
      return { stage: 'sound_designer', label: 'Sound Designer', color: '#10b981', headline: 'Building a new sound…', excerpt: 'Writing its SuperCollider code' };
    }
    if (/"action"\s*:\s*"(?:accept|revise_\w+)"/.test(text)) {
      return { stage: 'audio_decision', label: 'Orchestrator, after listening', color: '#f59e0b', headline: 'Deciding what to do with what was heard…', excerpt: '' };
    }
    if (/"verdict"\s*:/.test(text)) {
      return { stage: 'qa_critic', label: 'QA Critic', color: '#f43f5e', headline: 'Scoring Composition Quality…', excerpt: 'Evaluating technical, musical, fusion, completeness, duration' };
    }
    if (/"action"\s*:\s*"(?:invoke|done)"/.test(text)) {
      return { stage: 'orchestrator', label: 'Orchestrator', color: '#f59e0b', headline: 'Deciding Next Refinement Step…', excerpt: 'Synthesizing QA feedback and work history' };
    }
    if (/"voices"\s*:/.test(text) || /"referenceNumber"\s*:/.test(text)) {
      return { stage: 'composer', label: 'Composer', color: '#f43f5e', headline: 'Streaming Multi-Voice Score…', excerpt: 'Writing structured ABC notation bars live' };
    }
  }

  // 4. Markdown / Prose outputs (Genre Research & Musical Analysis / Section 6)
  if (/^#{1,3}\s*\**SECTION\s*1\b/im.test(text) || /MIXTURE STRATEGY RECOMMENDATION/i.test(text)) {
    const rec = text.match(/##\s*Recommendation:\s*([^\n]+)/i)?.[1]?.trim();
    return {
      stage: 'genre_research',
      label: 'Genre Research',
      color: '#38bdf8',
      headline: rec ? `Genre Research · Strategy: ${rec}` : 'Dual-Tradition Genre Research',
      excerpt: text.split('\n').find((l) => l.trim() && !l.startsWith('#'))?.replace(/\*\*/g, '').slice(0, 200) || 'Genre theory & fusion synthesis',
    };
  }

  if (/Audio Processing Suggestions|##\s*1\.\s*Overview|##\s*6\./i.test(text) || /^#\s+/m.test(text)) {
    const title = text.match(/^#\s+([^\n]+)/m)?.[1]?.replace(/\*/g, '').trim() || 'Musical Analysis & Section 6';
    const hasSec6 = /Audio Processing Suggestions|##\s*6\./i.test(text);
    return {
      stage: 'description',
      label: hasSec6 ? 'Analyst & Sec. 6' : 'Musical Analyst',
      color: '#818cf8',
      headline: title,
      excerpt: hasSec6 ? 'Full musical analysis + Section 6 Audio Processing Suggestions extracted' : 'Score commentary & structural analysis',
    };
  }

  // 5. Fallback
  const firstClean = text.replace(/\s+/g, ' ').slice(0, 180);
  return {
    stage: kind === 'stream' ? 'composer' : 'agent',
    label: kind === 'stream' ? 'Streaming Worker' : 'Agent Call',
    color: '#9ca3af',
    headline: kind === 'stream' ? 'Streaming Composition Pass' : 'Agent Step',
    excerpt: firstClean || 'Tool or internal step',
  };
}

/**
 * Parse `./logs/trace.log` into structured call records.
 * Keeps an in-memory cache keyed by (size, mtimeMs) so 2.4MB trace logs parse once per change!
 */
let _traceCache = { key: '', parsed: null };

export function parseTraceLogFull(rootDir) {
  const filePath = path.join(rootDir, 'logs', 'trace.log');
  const st = statSafe(filePath);
  if (!st) {
    return { exists: false, size: 0, mtimeMs: 0, calls: [], activeCall: null, tailText: '' };
  }

  const cacheKey = `${filePath}:${st.size}:${st.mtimeMs}`;
  if (_traceCache.key === cacheKey && _traceCache.parsed) {
    return _traceCache.parsed;
  }

  const raw = fs.readFileSync(filePath, 'utf-8');
  const headerRe = /^===== \[([^\]]+) call (\d+)\] (generate|stream|finish:[^\n]+|FAILED[^\n]*) =====$/gm;
  const markers = [];
  let m;
  while ((m = headerRe.exec(raw)) !== null) {
    markers.push({
      index: m.index,
      end: m.index + m[0].length,
      model: m[1],
      call: Number(m[2]),
      tag: m[3],
    });
  }

  const callMap = new Map();
  for (let i = 0; i < markers.length; i++) {
    const mk = markers[i];
    const nextIdx = i + 1 < markers.length ? markers[i + 1].index : raw.length;
    const isStart = mk.tag === 'generate' || mk.tag === 'stream';

    if (isStart) {
      if (callMap.has(mk.call)) callMap.clear();   // the numbers start again with every process: what came before is from an earlier run
      const body = raw.slice(mk.end, nextIdx);
      const lines = body.split('\n');
      let mode = 'text';
      const thinkLines = [];
      const textLines = [];
      const toolCalls = [];
      for (const ln of lines) {
        if (ln === '--- thinking ---') { mode = 'thinking'; continue; }
        if (ln === '--- text ---') { mode = 'text'; continue; }
        if (ln.startsWith('--- tool call: ')) {
          toolCalls.push(ln.slice('--- tool call: '.length).trim());
          continue;
        }
        if (ln.startsWith('!!!!! ')) continue;
        if (mode === 'thinking') thinkLines.push(ln);
        else textLines.push(ln);
      }

      const thinking = thinkLines.join('\n').trim();
      const text = textLines.join('\n').trim();
      const parsedObj = tryParseJsonObject(text);
      const cls = classifyAndSummarizeCall(text, thinking, toolCalls, mk.tag, parsedObj);
      const scoreProgress = cls.stage === 'composer' ? extractScoreProgress(text, parsedObj) : null;

      callMap.set(mk.call, {
        call: mk.call,
        model: mk.model,
        kind: mk.tag,
        status: 'streaming',
        finishSummary: null,
        ...cls,
        thinkingChars: thinking.length,
        textChars: text.length,
        toolCalls,
        scoreProgress,
        // Full fields kept only in server cache (stripped from lightweight /api/state, served by /api/call?id=N)
        _fullThinking: thinking,
        _fullText: text,
        _parsedObj: parsedObj,
      });
    } else {
      const existing = callMap.get(mk.call);
      if (existing) {
        existing.status = mk.tag.startsWith('FAILED') ? 'error' : 'completed';
        existing.finishSummary = mk.tag;
      }
    }
  }

  const calls = [...callMap.values()].sort((a, b) => a.call - b.call);

  // Contextual phase labeling: distinguish initial segmented composition vs post-orchestrator worker passes,
  // and assign movement numbers based on segment_planner calls!
  let currentMovement = 0;
  let inRefinement = false;
  let activeWorkerType = null;
  let segCounterInMvt = 0;
  let workerSegCounter = 0;

  for (const c of calls) {
    if (c.workerTool && inRefinement && activeWorkerType) c.stage = 'composer';   // the worker changes the score with tools, not with a new text
    if (c.stage === 'segment_planner') {
      currentMovement += 1;
      inRefinement = false;
      activeWorkerType = null;
      segCounterInMvt = 0;
      c.movement = currentMovement;
      c.displayLabel = `Mvt ${currentMovement} · Segment Plan`;
    } else if (c.stage === 'description') {
      c.movement = currentMovement || 1;
      c.displayLabel = `Mvt ${c.movement} · Analysis & Sec. 6`;
      inRefinement = true;
    } else if (c.stage === 'orchestrator') {
      c.movement = currentMovement || 1;
      inRefinement = true;
      activeWorkerType = c._parsedObj?.agent || 'composition';
      workerSegCounter = 0;
      c.displayLabel = c._parsedObj?.action === 'done'
        ? `Mvt ${c.movement} · Orchestrator (Done)`
        : `Mvt ${c.movement} · Orchestrator → ${activeWorkerType}`;
    } else if (c.stage === 'qa_critic') {
      c.movement = currentMovement || 1;
      c.displayLabel = `Mvt ${c.movement} · QA Critic`;
    } else if (c.stage === 'validate_abc') {
      c.movement = currentMovement || 1;
      c.displayLabel = `Mvt ${c.movement} · ABC Validator`;
    } else if (c.stage === 'worker_drums') {
      c.movement = currentMovement || 1;
      c.displayLabel = `Mvt ${c.movement} · Drum Specialist`;
    } else if (c.stage === 'composer') {
      c.movement = currentMovement || 1;
      if (inRefinement) {
        workerSegCounter += 1;
        c.stage = 'workers';
        c.workerKind = activeWorkerType || 'composition';
        c.color = '#fb923c';
        c.label = `Worker (${c.workerKind})`;
        c.displayLabel = `Mvt ${c.movement} · ${c.workerKind} pass #${workerSegCounter}`;
      } else {
        segCounterInMvt += 1;
        c.segmentIndex = segCounterInMvt;
        c.displayLabel = `Mvt ${c.movement} · Compose Seg ${segCounterInMvt}`;
      }
    } else if (c.stage === 'sc3_mix_agent') {
      c.displayLabel = `SC3 Mix Engineer`;
    } else {
      c.displayLabel = c.label;
    }
  }

  const activeCall = [...calls].reverse().find((c) => c.status === 'streaming') || null;
  const tailText = raw.slice(-4000);
  const result = { exists: true, size: st.size, mtimeMs: st.mtimeMs, calls, activeCall, tailText };
  _traceCache = { key: cacheKey, parsed: result };
  return result;
}

/**
 * Retrieve the full parsed payload of a single call for `/api/call?id=N`.
 */
export function getCallDetail(rootDir, callId) {
  const trace = parseTraceLogFull(rootDir);
  const mc = parseModelCalls(rootDir);
  const c = trace.calls.find((x) => x.call === Number(callId));
  if (!c) return null;
  const stats = mc.calls.find((x) => x.call === c.call) || null;
  return {
    call: c.call,
    model: c.model,
    kind: c.kind,
    status: c.status,
    stage: c.stage,
    label: c.label,
    displayLabel: c.displayLabel,
    color: c.color,
    movement: c.movement || null,
    segmentIndex: c.segmentIndex || null,
    workerKind: c.workerKind || null,
    headline: c.headline,
    excerpt: c.excerpt,
    finishSummary: c.finishSummary,
    seconds: stats?.seconds ?? null,
    time: stats?.time ?? null,
    tokens: stats?.tokens ?? null,
    errors: stats?.errors ?? [],
    toolCalls: c.toolCalls,
    thinkingChars: c.thinkingChars,
    textChars: c.textChars,
    thinking: c._fullThinking,
    parsed: c._parsedObj,
    scoreProgress: c.scoreProgress,
    // Keep text bounded only if huge (e.g. >120KB)
    text: c._fullText.length > 120_000 ? c._fullText.slice(0, 120_000) + '\n\n… [truncated for browser]' : c._fullText,
  };
}

/**
 * Parse a SuperCollider `.scd` patch file.
 */
function parseScdPatch(scdPath) {
  try {
    const src = fs.readFileSync(scdPath, 'utf-8');
    const numArray = (name) => {
      const m = src.match(new RegExp(`${name}\\s*=\\s*\\[([^\\]]+)\\]`));
      if (!m) return [];
      return m[1].split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n));
    };
    const symArray = (name) => {
      const m = src.match(new RegExp(`${name}\\s*=\\s*\\[([^\\]]+)\\]`));
      if (!m) return [];
      return m[1].split(',').map((s) => s.trim().replace(/^\\/, '')).filter(Boolean);
    };

    const voiceIds = symArray('voiceIds');
    const trims = numArray('voiceTrims');
    const pans = numArray('voicePans');
    const fxSends = numArray('voiceFxSends');
    const hpfs = numArray('voiceHpfs');
    const dynFreqs = numArray('voiceDynFreqs');
    const isSub = numArray('voiceIsSub');
    const neededBanks = symArray('neededBanks');

    const voiceDetails = [];
    const dispRe = /\{\s*vi\s*==\s*(\d+)\s*\}\s*\{\s*\/\/\s*([^\n\[]+)\[([^\]]+)\]/g;
    let dm;
    while ((dm = dispRe.exec(src)) !== null) {
      const vi = Number(dm[1]);
      const name = dm[2].trim();
      const spec = dm[3].trim();
      const [archPart, bankPart] = spec.split(/->|\//).map((s) => s.trim());
      voiceDetails.push({
        vi,
        id: voiceIds[vi] || `v${vi + 1}`,
        name,
        archetype: archPart || 'acousticSus',
        bank: bankPart || null,
        trim: trims[vi] ?? 1.0,
        pan: pans[vi] ?? 0.0,
        fxSend: fxSends[vi] ?? 0.3,
        hpf: hpfs[vi] ?? 60,
        dynEqFreq: dynFreqs[vi] ?? 3600,
        isSub: Boolean(isSub[vi]),
      });
    }

    const cues = [];
    const cueRe = /\[\s*([\d.]+)\s*,\s*\{\s*\|e\|\s*([^}]+)\}\s*\]\s*,?\s*\/\/\s*([^\n]+)/g;
    let cm;
    while ((cm = cueRe.exec(src)) !== null) {
      cues.push({ timeSec: Number(cm[1]), code: cm[2].trim(), comment: cm[3].trim() });
    }

    const fxStyle = src.includes('KING TUBBY')
      ? 'dub_space'
      : src.includes('INDUSTRIAL / DARK VOID')
        ? 'industrial_void'
        : 'bayreuth_hall';

    return {
      voiceCount: voiceDetails.length || voiceIds.length,
      voices: voiceDetails,
      neededBanks,
      cues,
      fxStyle,
      sizeBytes: Buffer.byteLength(src, 'utf-8'),
      lineCount: src.split('\n').length,
    };
  } catch {
    return null;
  }
}

function extractSection6FromText(text) {
  if (!text) return null;
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  let startIdx = -1;
  let level = 0;
  for (let i = 0; i < lines.length; i++) {
    const hm = lines[i].trim().match(/^(#{1,6})\s*(.*)$/);
    if (hm && (/^(?:6\.|section\s*6\b)/i.test(hm[2]) || /audio\s+processing|mixing\s+suggestions/i.test(hm[2]))) {
      startIdx = i;
      level = hm[1].length;
      break;
    }
  }
  if (startIdx === -1) return null;
  const out = [lines[startIdx]];
  for (let i = startIdx + 1; i < lines.length; i++) {
    const hm = lines[i].trim().match(/^(#{1,6})\s+/);
    if (hm && hm[1].length <= level) break;
    out.push(lines[i]);
  }
  return out.join('\n').trim();
}

export function discoverRuns(rootDir, watchDir = null) {
  const dirsToScan = new Set();
  if (watchDir) {
    const abs = path.resolve(rootDir, watchDir);
    if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) dirsToScan.add(abs);
  }
  try {
    for (const ent of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (ent.name.startsWith('.') || IGNORE_DIRS.has(ent.name)) continue;
      const full = path.join(rootDir, ent.name);
      const isDir = ent.isDirectory() || (ent.isSymbolicLink() && (() => { try { return fs.statSync(full).isDirectory(); } catch { return false; } })());
      if (!isDir) continue;
      dirsToScan.add(full);
      if (ent.name === 'output') {
        try {
          for (const sub of fs.readdirSync(full, { withFileTypes: true })) {
            if (sub.name.startsWith('.') || IGNORE_DIRS.has(sub.name)) continue;
            const subFull = path.join(full, sub.name);
            const subIsDir = sub.isDirectory() || (sub.isSymbolicLink() && (() => { try { return fs.statSync(subFull).isDirectory(); } catch { return false; } })());
            if (subIsDir) dirsToScan.add(subFull);
          }
        } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }

  const runs = [];
  for (const dir of dirsToScan) {
    let entries;
    try { entries = fs.readdirSync(dir); } catch { continue; }
    const processFiles = entries.filter((f) => f.endsWith('_process.json'));
    const hasAny = processFiles.length || entries.some((f) => f.endsWith('_session.json') || f.endsWith('_sc3_meta.json') || f.endsWith('.abc'));
    if (!hasAny) continue;

    if (processFiles.length > 0) {
      for (const pf of processFiles) {
        const absPf = path.join(dir, pf);
        const st = statSafe(absPf);
        const proc = readJsonSafe(absPf);
        if (!proc) continue;
        runs.push({
          id: toRel(rootDir, absPf),
          kind: 'process',
          dir,
          relDir: toRel(rootDir, dir),
          processFile: absPf,
          filename: proc.filename || pf.replace(/_process\.json$/, ''),
          genre: proc.genre || path.basename(dir),
          classicalGenre: proc.classicalGenre || '',
          modernGenre: proc.modernGenre || '',
          style: proc.style || '',
          status: proc.status || 'in_progress',
          startedAt: proc.startedAt || (st ? st.mtime.toISOString() : null),
          mtimeMs: st ? st.mtimeMs : 0,
          stepCount: Array.isArray(proc.steps) ? proc.steps.length : 0,
        });
      }
    } else {
      const newestMtime = entries.reduce((max, f) => Math.max(max, statSafe(path.join(dir, f))?.mtimeMs || 0), 0);
      runs.push({
        id: toRel(rootDir, dir),
        kind: 'directory',
        dir,
        relDir: toRel(rootDir, dir),
        processFile: null,
        filename: path.basename(dir),
        genre: path.basename(dir),
        classicalGenre: '',
        modernGenre: '',
        style: '',
        status: 'artifacts',
        startedAt: newestMtime ? new Date(newestMtime).toISOString() : null,
        mtimeMs: newestMtime,
        stepCount: entries.length,
      });
    }
  }
  runs.sort((a, b) => (b.mtimeMs - a.mtimeMs) || (b.stepCount - a.stepCount));
  // Hide empty/aborted 1-step runs in directories that already have a real completed or multi-step run
  const dirsWithRealRuns = new Set(
    runs.filter((r) => r.status === 'complete' || (r.stepCount || 0) > 1).map((r) => r.dir)
  );
  return runs.filter((r) => !(r.status === 'in_progress' && (r.stepCount || 0) <= 1 && dirsWithRealRuns.has(r.dir)));
}

function inspectRunDirectory(rootDir, runMeta) {
  const dir = runMeta.dir;
  const entries = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  const proc = runMeta.processFile ? readJsonSafe(runMeta.processFile) : null;
  const timestampSuffix = runMeta.filename?.match(/-(\d{10,})$/)?.[1] || null;
  const hasSiblingRuns = entries.some((e) => e.endsWith('_process.json') && e !== path.basename(runMeta.processFile || ''));
  const matchesRun = (f) => !timestampSuffix || f.includes(timestampSuffix) || !hasSiblingRuns;

  const files = {
    abc: [], partials: [], iterations: [], branches: [], sessions: [],
    descriptions: [], markdowns: [], midi: [], sc3Meta: [], sc3Events: [],
    scd: [], scripts: [], audio: [],
  };

  for (const f of entries.sort()) {
    if (!matchesRun(f)) continue;
    const abs = path.join(dir, f);
    const st = statSafe(abs);
    if (!st || !st.isFile()) continue;
    const rec = { name: f, relPath: toRel(rootDir, abs), absPath: abs, size: st.size, mtimeMs: st.mtimeMs };
    if (f.endsWith('_partial.abc')) files.partials.push(rec);
    else if (/_iter\d+\.abc$/.test(f)) files.iterations.push({ ...rec, iteration: Number(f.match(/_iter(\d+)\.abc$/)[1]) });
    else if (/_branch-[^.]+\.abc$/.test(f)) files.branches.push(rec);
    else if (f.endsWith('.abc')) files.abc.push(rec);
    else if (f.endsWith('_session.json')) files.sessions.push(rec);
    else if (f.endsWith('_description.json')) files.descriptions.push(rec);
    else if (f.endsWith('.md')) files.markdowns.push(rec);
    else if (f.endsWith('.mid')) files.midi.push(rec);
    else if (f.endsWith('_sc3_meta.json')) files.sc3Meta.push(rec);
    else if (f.endsWith('_sc3_events.tsv')) files.sc3Events.push(rec);
    else if (f.endsWith('.scd')) files.scd.push(rec);
    else if (f.endsWith('_sc3.sh')) files.scripts.push(rec);
    else if (/\.(wav|mp3|flac)$/i.test(f)) files.audio.push(rec);
  }

  const sessions = files.sessions.map((sf) => {
    const data = readJsonSafe(sf.absPath);
    if (!data) return null;
    const mvtMatch = sf.name.match(/_mvt(\d+)-/);
    // Strip gigantic raw ABC strings from the state payload so SSE stays fast!
    const { currentAbc: _ca, originalAbc: _oa, musicalContext: _mc, ...light } = data;
    return {
      file: sf.name,
      relPath: sf.relPath,
      movement: mvtMatch ? Number(mvtMatch[1]) : 1,
      ...light,
    };
  }).filter(Boolean).sort((a, b) => a.movement - b.movement);

  const descriptions = files.descriptions.map((df) => {
    const data = readJsonSafe(df.absPath);
    if (!data) return null;
    const mvtMatch = df.name.match(/_mvt(\d+)-/);
    const analysis = data.analysis || '';
    return {
      file: df.name,
      relPath: df.relPath,
      movement: data.movement?.number || (mvtMatch ? Number(mvtMatch[1]) : 1),
      analysis,
      section6: extractSection6FromText(analysis),
    };
  }).filter(Boolean).sort((a, b) => a.movement - b.movement);

  const sc3Pieces = [];
  const sc3Stems = new Set([
    ...files.sc3Meta.map((f) => f.name.replace(/_sc3_meta\.json$/, '')),
    ...files.scd.map((f) => f.name.replace(/\.scd$/, '')),
  ]);
  for (const stem of sc3Stems) {
    const metaRec = files.sc3Meta.find((f) => f.name === `${stem}_sc3_meta.json`) || null;
    const evRec = files.sc3Events.find((f) => f.name === `${stem}_sc3_events.tsv`) || null;
    const scdRec = files.scd.find((f) => f.name === `${stem}.scd`) || null;
    const shRec = files.scripts.find((f) => f.name === `${stem}_sc3.sh`) || null;
    const mvtMatch = stem.match(/_mvt(\d+)-/);
    sc3Pieces.push({
      stem,
      movement: mvtMatch ? Number(mvtMatch[1]) : 1,
      meta: metaRec ? readJsonSafe(metaRec.absPath) : null,
      patch: scdRec ? parseScdPatch(scdRec.absPath) : null,
      metaRelPath: metaRec?.relPath || null,
      eventsRelPath: evRec?.relPath || null,
      scdRelPath: scdRec?.relPath || null,
      scriptRelPath: shRec?.relPath || null,
      audio: files.audio.filter((a) => a.name.startsWith(stem)).map((a) => ({ name: a.name, relPath: a.relPath, size: a.size })),
    });
  }
  sc3Pieces.sort((a, b) => a.movement - b.movement);

  const section6Docs = files.markdowns.map((md) => {
    const txt = fs.readFileSync(md.absPath, 'utf-8');
    const mvtMatch = md.name.match(/_mvt(\d+)-/);
    return {
      name: md.name,
      relPath: md.relPath,
      movement: mvtMatch ? Number(mvtMatch[1]) : 1,
      section6: extractSection6FromText(txt),
    };
  }).filter((d) => d.section6);

  return { proc, files, sessions, descriptions, sc3Pieces, section6Docs };
}

function buildPipelineGraph({ proc, traceCalls, mcMap, sessions, sc3Pieces, files }) {
  const steps = proc?.steps || [];
  const stageStats = (...stages) => {
    const set = new Set(stages);
    const list = traceCalls.filter((c) => set.has(c.stage));
    let seconds = 0, outputTokens = 0, active = false, hasError = false;
    for (const tc of list) {
      if (tc.status === 'streaming') active = true;
      if (tc.status === 'error') hasError = true;
      const mc = mcMap.get(tc.call);
      if (mc) {
        seconds += mc.seconds || 0;
        outputTokens += mc.tokens.outputTotal || 0;
        if (mc.errors?.length) hasError = true;
      }
    }
    return { count: list.length, seconds, outputTokens, active, hasError };
  };

  const mvtPlanStep = steps.find((s) => s.step === 'movement_plan');
  const segPlanSteps = steps.filter((s) => s.step === 'segment_plan');
  const totalPlannedSegments = segPlanSteps.reduce((s, x) => s + (x.segments || x.plan?.segments?.length || 0), 0);

  const resSt = stageStats('genre_research');
  const drmSt = stageStats('drum_arranger');
  const mvtSt = stageStats('movement_planner');
  const segSt = stageStats('segment_planner');
  const cmpSt = stageStats('composer');
  const dscSt = stageStats('description');
  const qaSt = stageStats('qa_critic', 'orchestrator', 'workers', 'worker_drums', 'validate_abc');
  const sc3St = stageStats('sc3_mix_agent');

  const totalIters = sessions.reduce((s, x) => s + (x.totalIterations || x.sessionLog?.length || 0), 0);
  const totalDirs = sessions.reduce((s, x) => s + (x.humanDirectives?.length || 0), 0);

  const stOf = (st, done) => (st.active ? 'active' : st.hasError ? 'error' : (done || st.count > 0) ? 'completed' : 'pending');

  return [
    { id: 'seed', num: '01', short: 'Seed', status: proc || traceCalls.length ? 'completed' : 'pending', meta: proc ? `${proc.classicalGenre} × ${proc.modernGenre}` : 'Waiting', seconds: 0, tab: 'story' },
    { id: 'genre_research', num: '02', short: 'Research', status: stOf(resSt, Boolean(mvtPlanStep)), meta: resSt.count ? `${Math.round(resSt.seconds)}s` : (mvtPlanStep ? 'Cached' : 'Pending'), seconds: resSt.seconds, tab: 'story' },
    { id: 'drum_arranger', num: '03', short: 'Drums', status: stOf(drmSt, Boolean(mvtPlanStep?.drums)), meta: mvtPlanStep?.drums?.drumKit ? `${mvtPlanStep.drums.drumKit.length} pads` : 'Pending', seconds: drmSt.seconds, tab: 'score' },
    { id: 'movement_planner', num: '04', short: 'Arc Plan', status: stOf(mvtSt, Boolean(mvtPlanStep)), meta: mvtPlanStep ? `${mvtPlanStep.count} mvts` : 'Single', seconds: mvtSt.seconds, tab: 'story' },
    { id: 'segment_planner', num: '05', short: 'Segments', status: stOf(segSt, segPlanSteps.length > 0), meta: totalPlannedSegments ? `${totalPlannedSegments} segs` : 'Pending', seconds: segSt.seconds, tab: 'score' },
    { id: 'composer', num: '06', short: 'Compose', status: stOf(cmpSt, files.abc.length > 0), meta: cmpSt.count ? `${cmpSt.count} passes` : 'Pending', seconds: cmpSt.seconds, tab: 'score' },
    { id: 'description', num: '07', short: 'Sec. 6', status: stOf(dscSt, files.markdowns.length > 0), meta: files.markdowns.length ? `${files.markdowns.length} docs` : 'Pending', seconds: dscSt.seconds, tab: 'story' },
    { id: 'orchestrator', num: '08', short: 'QA Loop', status: stOf(qaSt, totalIters > 0), meta: totalIters ? `${totalIters} iters` : 'Armed', seconds: qaSt.seconds, tab: 'hitl' },
    { id: 'hitl', num: '09', short: 'HITL', status: (totalDirs || files.branches.length || files.iterations.length) ? 'completed' : 'pending', meta: totalDirs ? `${totalDirs} dirs` : files.iterations.length ? `${files.iterations.length} ckpts` : 'Standby', seconds: 0, tab: 'hitl' },
    { id: 'sc3', num: '10', short: 'SC3 Mix', status: stOf(sc3St, sc3Pieces.length > 0), meta: sc3Pieces.length ? `${sc3Pieces.length} patches` : 'Armed', seconds: sc3St.seconds, tab: 'sc3' },
    { id: 'capture', num: '11', short: '24-bit WAV', status: files.audio.length ? 'completed' : 'pending', meta: files.audio.length ? `${files.audio.length} wavs` : 'Ready', seconds: 0, tab: 'sc3' },
  ];
}

/** The calls of this run with all they said, and when each one ended */
export function callsOfRun(rootDir, state) {
  const own = new Map(state.calls.map((c) => [c.call, c]));
  return parseTraceLogFull(rootDir).calls.filter((c) => own.has(c.call)).map((c) => ({ ...c, time: own.get(c.call).time, seconds: own.get(c.call).seconds }));
}

/** `<stem>_studio_run.json` of STUDIO_CONTRACT.md: how far the sound step of each score is */
function readStudioRuns(rootDir, dir) {
  return fs.readdirSync(dir).filter((f) => f.endsWith('_studio_run.json')).map((f) => {
    const r = readJsonSafe(path.join(dir, f));
    return r && { stem: r.stem, stage: r.stage, startedAt: r.startedAt, updatedAt: r.updatedAt, counts: r.counts || {}, verification: r.verification || null, stages: (r.stages || []).map((x) => ({ stage: x.stage, at: x.at })) };
  }).filter(Boolean);
}

export function buildConsoleState(rootDir, opts = {}) {
  const runs = discoverRuns(rootDir, opts.watchDir || null);
  const selectedRun = (opts.runId && runs.find((r) => r.id === opts.runId)) || runs[0] || null;
  const modelCalls = parseModelCalls(rootDir);
  let trace = parseTraceLogFull(rootDir);

  let runDetails = {
    proc: null,
    files: { abc: [], partials: [], iterations: [], branches: [], sessions: [], descriptions: [], markdowns: [], midi: [], sc3Meta: [], sc3Events: [], scd: [], scripts: [], audio: [] },
    sessions: [],
    descriptions: [],
    sc3Pieces: [],
    section6Docs: [],
  };
  if (selectedRun) runDetails = inspectRunDirectory(rootDir, selectedRun);

  const mcById = new Map(modelCalls.calls.map((c) => [c.call, c]));
  const studioRuns = selectedRun ? readStudioRuns(rootDir, selectedRun.dir) : [];

  // Lightweight call list (no megabytes of raw text; full parsed detail fetched via /api/call?id=N)
  const STAGE_ICONS = {
    genre_research: '◈', drum_arranger: '◉', movement_planner: '❖', segment_planner: '▦',
    composer: '♫', description: '✦', orchestrator: '⬡', workers: '⚙', worker_drums: '◉',
    validate_abc: '✓', qa_critic: '◎', sc3_mix_agent: '◫', sound_designer: '◫', conductor: '◫', audio_critic: '◎', audio_decision: '⬡',
  };
  // The trace of another run in the same folder must not show up as this one's
  const proc = runDetails.proc;
  if (proc && (selectedRun !== runs[0] || trace.mtimeMs < Date.parse(proc.startedAt))) trace = { ...trace, calls: [], tailText: '' };
  const calls = trace.calls.map((tc) => {
    const mc = mcById.get(tc.call);
    return {
      call: tc.call,
      model: tc.model,
      kind: tc.kind,
      status: tc.status,
      stage: tc.stage,
      label: tc.label,
      displayLabel: tc.displayLabel,
      color: tc.color,
      icon: STAGE_ICONS[tc.stage] || '•',
      movement: tc.movement || null,
      segmentIndex: tc.segmentIndex || null,
      workerKind: tc.workerKind || null,
      headline: tc.headline,
      excerpt: tc.excerpt,
      thinkingChars: tc.thinkingChars,
      textChars: tc.textChars,
      toolCalls: tc.toolCalls,
      scoreProgress: tc.scoreProgress,
      time: mc?.time || null,
      seconds: mc?.seconds ?? null,
      finish: mc?.finish || (tc.status === 'streaming' ? 'streaming' : 'stop'),
      tokens: mc?.tokens || null,
      errors: mc?.errors || [],
    };
  });

  const totals = modelCalls.calls.reduce(
    (acc, c) => {
      acc.calls += 1;
      acc.seconds += c.seconds || 0;
      acc.inputTokens += c.tokens.inputTotal || 0;
      acc.cacheRead += c.tokens.cacheRead || 0;
      acc.cacheWrite += c.tokens.cacheWrite || 0;
      acc.outputTokens += c.tokens.outputTotal || 0;
      acc.outputText += c.tokens.outputText || 0;
      acc.outputReasoning += c.tokens.outputReasoning || 0;
      acc.errors += c.errors?.length ? 1 : 0;
      return acc;
    },
    { calls: 0, seconds: 0, inputTokens: 0, cacheRead: 0, cacheWrite: 0, outputTokens: 0, outputText: 0, outputReasoning: 0, errors: 0 }
  );

  // Which score a call of the sound step was for: the trace does not say it, but the times of the sound step do
  const scoreOf = (c) => { const t = Date.parse(mcById.get(c.call)?.time); return studioRuns.find((r) => { const planned = r.stages.find((x) => x.stage === 'sc3_planned')?.at; return t >= Date.parse(r.startedAt) && (!planned || t <= Date.parse(planned) + 1000); })?.stem || null; };

  // Pull parsed Genre Research markdown & SC3 Mix Agent decisions directly from trace cache
  const researchCall = trace.calls.find((c) => c.stage === 'genre_research');
  const sc3MixPlans = trace.calls
    .filter((c) => c.stage === 'sc3_mix_agent' && c._parsedObj)
    .map((c, idx) => ({
      call: c.call,
      stem: scoreOf(c),
      movement: scoreOf(c) ? movementOf(scoreOf(c)) : idx + 1,
      seconds: mcById.get(c.call)?.seconds ?? null,
      ...c._parsedObj,
    }))
    .filter((p, i, l) => !l.slice(i + 1).some((q) => q.movement === p.movement));   // a movement gets its first sounds early, and its last ones after the final score
  const steps = runDetails.proc?.steps || [];
  const movementPlanStep = steps.find((s) => s.step === 'movement_plan') || null;
  const segmentPlanSteps = steps.filter((s) => s.step === 'segment_plan');

  // Group initial composer calls by movement
  const composerByMovement = {};
  for (const c of calls) {
    if (c.stage === 'composer' && c.movement) {
      if (!composerByMovement[c.movement]) composerByMovement[c.movement] = [];
      composerByMovement[c.movement].push(c);
    }
  }

  const activeCall = calls.find((c) => c.status === 'streaming') || null;
  const traceAgeMs = trace.mtimeMs ? Date.now() - trace.mtimeMs : Infinity;
  // `_process.json` is there from the first second, the trace only after the first answer. After the notes it says 'complete' while the sound step still works.
  const ageMs = (t) => Date.now() - t;
  const isLive = opts.runHere === true
    ? selectedRun === runs[0]
    : (Boolean(activeCall) && traceAgeMs < 600_000)
      || (proc?.status === 'in_progress' && Math.min(traceAgeMs, ageMs(selectedRun.mtimeMs)) < 1_800_000)
      || studioRuns.some((r) => !['patch_generated', 'rendered'].includes(r.stage) && ageMs(Date.parse(r.updatedAt)) < 1_800_000);

  return {
    serverTime: new Date().toISOString(),
    workspace: rootDir,
    isLive,
    runHere: opts.runHere === true,
    studioRuns,
    // When each step was done, without its content
    steps: (proc?.steps || []).map((x) => ({ step: x.step, movement: x.movement || null, at: x.timestamp })),
    runs: runs.map((r) => ({
      id: r.id, relDir: r.relDir, filename: r.filename, genre: r.genre,
      classicalGenre: r.classicalGenre, modernGenre: r.modernGenre, style: r.style,
      status: r.status, startedAt: r.startedAt, stepCount: r.stepCount,
    })),
    selectedRunId: selectedRun?.id || null,
    run: runDetails.proc ? {
      filename: runDetails.proc.filename,
      genre: runDetails.proc.genre,
      classicalGenre: runDetails.proc.classicalGenre,
      modernGenre: runDetails.proc.modernGenre,
      style: runDetails.proc.style,
      status: runDetails.proc.status,
      startedAt: runDetails.proc.startedAt,
      completedAt: runDetails.proc.completedAt || null,
      error: runDetails.proc.error || null,
    } : null,
    pipeline: buildPipelineGraph({ proc: runDetails.proc, traceCalls: trace.calls, mcMap: mcById, sessions: runDetails.sessions, sc3Pieces: runDetails.sc3Pieces, files: runDetails.files }),
    totals: {
      ...totals,
      activeModel: activeCall?.model || modelCalls.calls[modelCalls.calls.length - 1]?.model || 'unknown',
      cacheHitPct: totals.inputTokens > 0 ? Number(((totals.cacheRead / totals.inputTokens) * 100).toFixed(1)) : 0,
      reasoningPct: totals.outputTokens > 0 ? Number(((totals.outputReasoning / totals.outputTokens) * 100).toFixed(1)) : 0,
    },
    genreResearch: movementPlanStep?.research ? { call: researchCall?.call ?? null, markdown: movementPlanStep.research } : researchCall ? { call: researchCall.call, markdown: researchCall._fullText } : null,
    movementPlan: movementPlanStep?.plan || trace.calls.find((c) => c.stage === 'movement_planner')?._parsedObj || null,
    drumPrescription: movementPlanStep?.drums || trace.calls.find((c) => c.stage === 'drum_arranger')?._parsedObj || null,
    segmentPlans: segmentPlanSteps.map((s) => ({
      movement: s.movement || 1,
      timestamp: s.timestamp,
      title: s.plan?.title || `Movement ${s.movement || 1}`,
      meter: s.plan?.meter || '',
      key: s.plan?.key || '',
      unitNoteLength: s.plan?.unitNoteLength || '',
      voices: s.plan?.voices || [],
      segments: s.plan?.segments || [],
    })),
    composerByMovement,
    descriptions: runDetails.descriptions,
    sessions: runDetails.sessions,
    sc3MixPlans,
    sc3Pieces: runDetails.sc3Pieces,
    section6Docs: runDetails.section6Docs,
    activeCall,
    calls,
    artifacts: {
      abc: runDetails.files.abc.map((f) => ({ name: f.name, relPath: f.relPath, size: f.size, mtimeMs: f.mtimeMs })),
      partials: runDetails.files.partials.map((f) => ({ name: f.name, relPath: f.relPath, size: f.size, mtimeMs: f.mtimeMs, parts: (fs.readFileSync(f.absPath, 'utf-8').match(/^% SEGMENT \d+:/gm) || []).length })),
      iterations: runDetails.files.iterations.map((f) => ({ name: f.name, relPath: f.relPath, size: f.size, mtimeMs: f.mtimeMs, iteration: f.iteration })),
      branches: runDetails.files.branches.map((f) => ({ name: f.name, relPath: f.relPath, size: f.size, mtimeMs: f.mtimeMs })),
      midi: runDetails.files.midi.map((f) => ({ name: f.name, relPath: f.relPath, size: f.size })),
      markdowns: runDetails.files.markdowns.map((f) => ({ name: f.name, relPath: f.relPath, size: f.size })),
      scd: runDetails.files.scd.map((f) => ({ name: f.name, relPath: f.relPath, size: f.size })),
      scripts: runDetails.files.scripts.map((f) => ({ name: f.name, relPath: f.relPath, size: f.size })),
      audio: runDetails.files.audio.map((f) => ({ name: f.name, relPath: f.relPath, size: f.size })),
    },
    traceTail: trace.tailText,
  };
}
