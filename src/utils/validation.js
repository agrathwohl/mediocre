import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import { execa } from "execa";
import { parse as parseMusicXml } from "musicxml-io";
import { getAbc2midiBinary } from "./llm-client.js";

const ABC2MIDI_ERROR_RE = /^\s*Error\b|\bError\s+in\s+line/i;
const ABC2MIDI_WARNING_RE = /^\s*Warning\b|\bWarning\s+in\s+line/i;

export async function validateAbcNotation(abcNotation) {
  const result = {
    isValid: true,
    issues: [],
    warnings: [],
    lineIssues: [],
    fixedNotation: null,
  };

  // Structural pre-checks that abc2midi -c silently swallows (e.g. abc2midi stops parsing
  // at an internal blank line and exits 0 without emitting an Error, silently truncating the tune).
  const structuralIssues = [];
  if (/```/.test(abcNotation)) {
    structuralIssues.push('Markdown code fence (```) found in ABC notation');
  }
  const xStart = abcNotation.search(/^X:\s*\d/m);
  if (xStart >= 0) {
    const afterX = abcNotation.slice(xStart).trimEnd();
    if (/\r?\n[ \t]*\r?\n/.test(afterX)) {
      structuralIssues.push('Blank line inside ABC tune body (silently truncates tune in abc2midi)');
    }
  }

  const token = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const tempFile = path.join(os.tmpdir(), `mediocre-validate-${token}.abc`);
  await fs.promises.writeFile(tempFile, abcNotation);

  try {
    const { stdout, stderr, signal, exitCode, timedOut } = await execa(getAbc2midiBinary(), [tempFile, '-c'], {
      timeout: 30000,
      reject: false,
    });

    const crashed = signal === 'SIGSEGV' || signal === 'SIGABRT' || (exitCode !== null && exitCode > 128);
    if (crashed) {
      result.isValid = false;
      result.issues = [...structuralIssues, `abc2midi crashed (${signal || 'exit ' + exitCode}) - ABC notation caused a fatal error`];
    } else if (timedOut) {
      result.isValid = false;
      result.issues = [...structuralIssues, 'abc2midi timed out after 30s - ABC notation may be malformed'];
    } else {
      const combined = `${stdout || ''}\n${stderr || ''}`;
      const lines = combined.split('\n');
      const errorLines = lines.filter(line => ABC2MIDI_ERROR_RE.test(line));
      const warningLines = lines.filter(line => ABC2MIDI_WARNING_RE.test(line));

      result.warnings = warningLines;
      const allIssues = [...structuralIssues, ...errorLines];
      if (allIssues.length > 0) {
        result.isValid = false;
        result.issues = allIssues;
      }
    }
  } catch (error) {
    result.isValid = false;
    const combined = `${error.stdout || ''}\n${error.stderr || ''}`;
    const lines = combined.split('\n');
    const errorLines = lines.filter(line => ABC2MIDI_ERROR_RE.test(line));
    const warningLines = lines.filter(line => ABC2MIDI_WARNING_RE.test(line));
    result.warnings = warningLines;
    result.issues = [...structuralIssues, ...(errorLines.length > 0 ? errorLines : [error.message])];
  } finally {
    try {
      await fs.promises.unlink(tempFile);
    } catch (e) {
      // Ignore cleanup errors
    }
  }

  if (!result.isValid) {
    result.fixedNotation = cleanAbcNotation(abcNotation);
  }

  return result;
}

const KEY_FIFTHS = { Cb: -7, Gb: -6, Db: -5, Ab: -4, Eb: -3, Bb: -2, F: -1, C: 0, G: 1, D: 2, A: 3, E: 4, B: 5, 'F#': 6, 'C#': 7 };
const MODE_FIFTHS = [['maj', 0], ['ion', 0], ['mix', -1], ['m', -3], ['aeo', -3], ['dor', -2], ['phr', -4], ['lyd', 1], ['loc', -5]];

// Letters the key signature alters, or null when the key cannot be read safely (no K:, several K:, unknown tonic).
function keyAlteredLetters(abc) {
  const keys = abc.match(/^K:.*$|\[K:[^\]]*\]/gm) || [];
  if (keys.length !== 1) return null;
  const m = keys[0].match(/K:\s*([A-G][b#]?)\s*([A-Za-z]*)/);
  if (!m || KEY_FIFTHS[m[1]] === undefined) return null;
  const mode = m[2].toLowerCase();
  const n = KEY_FIFTHS[m[1]] + (MODE_FIFTHS.find(([p]) => mode.startsWith(p))?.[1] ?? 0);
  return new Set(n > 0 ? 'FCGDAEB'.slice(0, n) : 'BEADGCF'.slice(0, -n));
}

// abc2midi applies an accidental to every later note of the same letter in the bar, in any octave, so a tied
// chord such as [CDEG_e] cannot find its tied E. Writing =E in a chord that also holds a flat or sharp E fixes the tie.
function naturalizeMixedChords(abc) {
  const altered = keyAlteredLetters(abc);
  if (!altered) return abc;
  return abc.split('\n').map(line => (/^(%|[A-Za-z]:)/.test(line) ? line : line.replace(/\[([_^=A-Ga-g,'\d/]+)\]/g, (chord, body) => {
    const marked = new Set([...body.matchAll(/([_^=]+)([A-Ga-g])/g)].map(n => n[2].toUpperCase()));
    if (!marked.size) return chord;
    return `[${body.replace(/([_^=]*)([A-Ga-g])/g, (t, acc, l) => (!acc && marked.has(l.toUpperCase()) && !altered.has(l.toUpperCase()) ? `=${l}` : t))}]`;
  }))).join('\n');
}

export function cleanAbcNotation(abcNotation) {
  // Drop leading model reasoning before the X: tune header. Text-mode generation
  // and self-correction passes sometimes emit chain-of-thought prose before the ABC,
  // which crashes abc2midi (SIGSEGV) — nothing valid precedes the X: header.
  const headerIndex = abcNotation.search(/^X:\s*\d/m);
  if (headerIndex > 0) {
    abcNotation = abcNotation.slice(headerIndex);
  }

  let cleanedText = abcNotation
    .replace(/^```(?:abc|ABC|text)?\s*\n?/gm, "")
    .replace(/\n?```\s*$/gm, "")
    .replace(/```/g, "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .replace(/[^\x09\x0A\x20-\x7E\xC0-\xFF]/g, "")
    .replace(/\n\s*\n/g, "\n")
    .replace(/\n\s*(\[V:)/g, "\n$1")
    .replace(/\n\s*(V:)/g, "\nV:")
    .replace(/\n\s*(%\s*Section)/g, "\n$1")
    .replace(/\n\s*(w:)/g, "\nw:")
    .replace(/\|[ \t]+\|/g, "||")
    .replace(/:[ \t]*\|/g, ":|")
    .replace(/\|[ \t]*:/g, "|:")
    .replace(/\|\][ \t]+/g, "|]")
    .replace(/[ \t]+\[\|/g, "[|")
    .replace(/::[ \t]*/g, "::")
    .replace(/\|1[ \t]+/g, "|1")
    .replace(/\|2[ \t]+/g, "|2")
    .replace(/\[[ \t]*1/g, "[1")
    .replace(/\[[ \t]*2/g, "[2")
    .replace(/\]\s*\n\s*\[/g, "]\n[")
    .replace(/\n[ \t]+/g, "\n")
    // Convert standalone [Q:...] at line start to Q:... WITHOUT appending an extra newline
    // (an extra newline would create a blank line that terminates the ABC tune in abc2midi)
    .replace(/^\[Q:([^\]]+)\][ \t]*$/gm, "Q:$1")
    .replace(/\n[ \t]*\n+/g, "\n")
    .replace(/%%MIDI\s+program\s+(\d+)\s+(\d+)/g, "%%MIDI program $1 $2")
    .replace(/%%MIDI\s+program[ \t]*\n/g, "")
    .replace(/%%MIDI\s+channel[ \t]*\n/g, "")
    .replace(/%%MIDI\s+transpose[ \t]*\n/g, "")
    .replace(/%%MIDI\s+gchord[ \t]*\n/g, "")
    .replace(/%%MIDI\s+program\s+(\d+)\s+(\d+)/g, (match, channel, program) => {
      const prog = parseInt(program, 10);
      // GM programs in abc2midi are 0-127 (0 = Acoustic Grand Piano)
      if (prog < 0 || prog > 127) {
        return `%%MIDI program ${channel} 0`;
      }
      return match;
    })
    .trim();

  // Validate %%MIDI drum directives — abc2midi segfaults when counts don't match
  cleanedText = cleanedText.split('\n').map(line => {
    const drumMatch = line.match(/^(%%MIDI\s+drum\s+)(\S+)(\s+.+)$/);
    if (!drumMatch) return line;
    const pattern = drumMatch[2];
    const rest = drumMatch[3].trim().split(/\s+/).map(Number);
    const dCount = (pattern.match(/d/g) || []).length;
    if (dCount === 0) return '';
    if (rest.length !== dCount * 2) {
      const programs = rest.slice(0, dCount).map(n => isNaN(n) ? 36 : n);
      const velocities = rest.slice(dCount, dCount * 2).map(n => isNaN(n) ? 90 : n);
      while (programs.length < dCount) programs.push(36);
      while (velocities.length < dCount) velocities.push(90);
      return `%%MIDI drum ${pattern} ${programs.join(' ')} ${velocities.join(' ')}`;
    }
    return line;
  }).filter(line => line.trim().length > 0).join('\n');

  return naturalizeMixedChords(cleanedText) + "\n";
}

export async function validateWithAbc2Midi(abcFilePath) {
  const token = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const tempMidiPath = path.join(os.tmpdir(), `mediocre-validate-${token}.mid`);
  try {
    const result = await execa(getAbc2midiBinary(), [abcFilePath, '-o', tempMidiPath], {
      timeout: 30000,
      reject: false,
    });

    const combined = `${result.stdout || ''}\n${result.stderr || ''}`;
    if (result.code === 'ENOENT' || /command not found/i.test(result.message || '')) {
      return {
        valid: true,
        error: null,
        warning: 'abc2midi not installed - skipping validation (install abcmidi package for validation)',
      };
    }

    const isSegfault =
      result.signal === 'SIGSEGV' ||
      result.signal === 'SIGABRT' ||
      (result.exitCode !== null && result.exitCode > 128) ||
      /segmentation fault/i.test(combined);
    if (isSegfault) {
      return {
        valid: false,
        error: 'abc2midi SEGFAULTED - ABC notation is invalid',
      };
    }

    if (result.timedOut) {
      return {
        valid: false,
        error: 'abc2midi timed out - ABC notation may be malformed',
      };
    }

    const errorLines = combined.split('\n').filter(line => ABC2MIDI_ERROR_RE.test(line));
    if (errorLines.length > 0) {
      return {
        valid: false,
        error: `abc2midi errors:\n${errorLines.join('\n')}`,
      };
    }

    try {
      const stat = await fs.promises.stat(tempMidiPath);
      if (stat.size === 0) {
        return { valid: false, error: 'abc2midi produced an empty MIDI file' };
      }
      return { valid: true, error: null };
    } catch {
      return { valid: false, error: result.exitCode !== 0 ? `abc2midi failed (exit ${result.exitCode}): ${combined.trim()}` : 'abc2midi did not produce output file' };
    }
  } catch (error) {
    if (error.code === 'ENOENT' || (error.message && error.message.includes('command not found'))) {
      return {
        valid: true,
        error: null,
        warning: 'abc2midi not installed - skipping validation (install abcmidi package for validation)',
      };
    }
    return { valid: false, error: `abc2midi error: ${error.message}` };
  } finally {
    await fs.promises.unlink(tempMidiPath).catch(() => {});
  }
}

export function validateMusicXml(musicXml) {
  const issues = [];
  let isValid = true;

  try {
    const parsed = parseMusicXml(musicXml);

    if (!parsed) {
      issues.push("Failed to parse MusicXML");
      isValid = false;
      return { isValid, issues };
    }

    if (!parsed.partList || parsed.partList.length === 0) {
      issues.push("No parts defined in part-list");
      isValid = false;
    }

    if (!parsed.parts || Object.keys(parsed.parts).length === 0) {
      issues.push("No part content found");
      isValid = false;
    }

    for (const partId in parsed.parts) {
      const measures = parsed.parts[partId];
      if (!measures || measures.length === 0) {
        issues.push(`Part ${partId} has no measures`);
        isValid = false;
      }
    }

    if (issues.length === 0) {
      console.log(`  ✓ MusicXML parsed successfully with ${Object.keys(parsed.parts).length} part(s)`);
    }

  } catch (error) {
    issues.push(`MusicXML parsing error: ${error.message}`);
    isValid = false;
  }

  return {
    isValid,
    issues,
  };
}

export async function validateWithMusicXmlParser(mxmlFilePath) {
  try {
    let musicXmlContent;
    try {
      musicXmlContent = await fs.promises.readFile(mxmlFilePath, "utf8");
    } catch (e) {
      if (e.code === 'ENOENT') {
        return { valid: false, error: "MusicXML file not found", warning: null };
      }
      throw e;
    }

    const validation = validateMusicXml(musicXmlContent);

    if (validation.isValid) {
      return { valid: true, error: null, warning: null };
    } else {
      return {
        valid: false,
        error: validation.issues.join("; "),
        warning: null,
      };
    }
  } catch (error) {
    return {
      valid: false,
      error: `MusicXML validation error: ${error.message}`,
      warning: null,
    };
  }
}
