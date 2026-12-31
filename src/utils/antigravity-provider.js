/**
 * AI SDK language model that answers every call with `agy` (Antigravity CLI),
 * defaulting to Gemini 4 Neon (`gemini-4-neon`), so an Antigravity plan pays for
 * the calls instead of the API.
 * Enabled with the program-level --agy (or --antigravity) flag.
 *
 * - Each call runs an isolated `agy` headless process in a temporary workspace with a per-call
 *   custom agent (`excludeDefaultComponents: true`) and denied tool permissions, so workspace
 *   rules, MCP servers, shell commands, and built-in coding tools cannot interfere.
 * - Prompts are delivered over stdin via `--input-format stream-json --output-format stream-json`
 *   to avoid OS argv length limits on large scores and multi-turn tool transcripts.
 * - Structured output uses `--json-schema` (with only the internal `finish` tool enabled).
 * - Client-side tools: the model returns { tool_calls } or { final } through --json-schema;
 *   tool_calls become AI SDK tool-call parts, the SDK runs the tools and calls again with the results.
 * - Not supported by `agy`: temperature, top-p, maxOutputTokens, streaming deltas (a stream is emitted when the call ends).
 */
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { liveCall } from './live.js';

export const DEFAULT_ANTIGRAVITY_MODEL = 'gemini-4-neon';
export const AUDIO_CRITIC_MODEL = 'gemini-4-neon';
export const AUDIO_CRITIC_EFFORT = 'high';

// Lazy isolated root so importing this module does not leak /tmp dirs when --agy is unused.
let _isolatedRoot = null;
function getIsolatedRoot() {
  if (!_isolatedRoot) {
    _isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mediocre-agy-'));
    process.once('exit', () => {
      try { fs.rmSync(_isolatedRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    });
  }
  return _isolatedRoot;
}

const getTimeoutMs = () => Number(process.env.MEDIOCRE_AGY_TIMEOUT_MS) || 20 * 60 * 1000;

const LOCKED_SETTINGS = JSON.stringify({
  permissions: {
    deny: ['mcp(*)', 'command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)'],
    allow: [],
  },
  disableSlashCommands: true,
});

const PINNED_EFFORT_SUFFIX_RE = /-(?:low|medium|high|xhigh|max)$/i;

export const MAX_AGY_USER_BYTES = 140_000;
export const MAX_AGY_SYSTEM_BYTES = 1_400_000;

const stripSchemaKey = ({ $schema, ...rest }) => rest;

export function flattenPrompt(prompt) {
  const system = prompt.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
  const blocks = [];
  for (const m of prompt) {
    if (m.role === 'user') {
      blocks.push(m.content.filter(p => p.type === 'text').map(p => p.text).join('\n'));
    } else if (m.role === 'assistant') {
      for (const p of m.content) {
        if (p.type === 'text') blocks.push(`[assistant]\n${p.text}`);
        else if (p.type === 'tool-call') blocks.push(`[assistant called tool ${p.toolName}]\n${JSON.stringify(p.input)}`);
      }
    } else if (m.role === 'tool') {
      for (const p of m.content) {
        if (p.type !== 'tool-result') continue;
        const o = p.output;
        blocks.push(`[tool result: ${p.toolName}]\n${typeof o.value === 'string' ? o.value : JSON.stringify(o.value ?? o.reason)}`);
      }
    }
  }
  return { system, user: blocks.join('\n\n') };
}

/**
 * `agy` silently truncates any single user message past ~192 KB (`<truncated N bytes>`),
 * whereas the custom agent's Markdown system prompt (`call.md`) passes through untruncated.
 * When a flattened user prompt exceeds `maxUserBytes`, move its earlier prefix into the
 * system prompt so the trailing task instructions and tool results always arrive intact.
 * Also caps total system bytes at `maxSystemBytes` (retaining base instructions + newest
 * context tail) so `agy` never overflows the model context window (`maxMessageTokens = 0`).
 */
export function partitionLargePrompt(
  system,
  user,
  maxUserBytes = MAX_AGY_USER_BYTES,
  maxSystemBytes = MAX_AGY_SYSTEM_BYTES,
) {
  let baseSystem = (system || 'You are a helpful assistant.').trimEnd();
  if (!user || Buffer.byteLength(user, 'utf8') <= maxUserBytes) {
    if (Buffer.byteLength(baseSystem, 'utf8') <= maxSystemBytes) {
      return { system, user };
    }
    const sysBuf = Buffer.from(baseSystem, 'utf8');
    let keepStart = sysBuf.length - maxSystemBytes;
    while (keepStart < sysBuf.length && (sysBuf[keepStart] & 0xc0) === 0x80) keepStart++;
    const omittedKb = Math.round(keepStart / 1024);
    return {
      system: `[... omitted ${omittedKb} KB of earliest system context to stay within agy context window ...]\n\n${sysBuf.subarray(keepStart).toString('utf8')}`,
      user,
    };
  }
  const buf = Buffer.from(user, 'utf8');
  let cutByte = buf.length - maxUserBytes;
  while (cutByte < buf.length && (buf[cutByte] & 0xc0) === 0x80) cutByte++;
  let prefix = buf.subarray(0, cutByte).toString('utf8');
  let tail = buf.subarray(cutByte).toString('utf8');

  const maxShift = Math.floor(tail.length * 0.25);
  const paraBreak = tail.indexOf('\n\n');
  const lineBreak = tail.indexOf('\n');
  if (paraBreak > 0 && paraBreak <= maxShift) {
    prefix += tail.slice(0, paraBreak);
    tail = tail.slice(paraBreak + 2);
  } else if (lineBreak > 0 && lineBreak <= maxShift) {
    prefix += tail.slice(0, lineBreak);
    tail = tail.slice(lineBreak + 1);
  }

  const header = '\n\n# Conversation Context (continued in the user message below)\n\n';
  let trimmedPrefix = prefix.trimEnd();
  const baseBytes = Buffer.byteLength(baseSystem + header, 'utf8');
  const prefixBudget = Math.max(0, maxSystemBytes - baseBytes);

  if (Buffer.byteLength(trimmedPrefix, 'utf8') > prefixBudget) {
    if (prefixBudget > 2048) {
      const pBuf = Buffer.from(trimmedPrefix, 'utf8');
      let pCut = pBuf.length - (prefixBudget - 256);
      while (pCut < pBuf.length && (pBuf[pCut] & 0xc0) === 0x80) pCut++;
      const omittedKb = Math.round(pCut / 1024);
      trimmedPrefix = `[... omitted ${omittedKb} KB of oldest conversation context to stay within agy context window ...]\n\n${pBuf.subarray(pCut).toString('utf8')}`;
    } else {
      const omittedKb = Math.round(Buffer.byteLength(trimmedPrefix, 'utf8') / 1024);
      trimmedPrefix = `[... omitted ${omittedKb} KB of oldest conversation context to stay within agy context window ...]`;
    }
  }

  const combinedSystem = `${baseSystem}${header}${trimmedPrefix}`;
  return { system: combinedSystem, user: tail.trimStart() || 'Continue.' };
}

/**
 * Resolve the `--effort` flag for `agy`.
 * `agy` rejects `--effort` when `--model` already pins an effort tier (e.g. `gemini-4-neon-xhigh`)
 * or names a fixed-effort model (e.g. `gemini-pro-orchestrator-neon`).
 * Matches `claude-code-provider.js` by defaulting bare `gemini-4-neon` (and `claude-opus-5-5`)
 * to `medium` unless overridden by caller effort or an explicit pinned tier.
 */
export function resolveAgyEffort(modelId, effort) {
  if (PINNED_EFFORT_SUFFIX_RE.test(modelId)) return null;
  if (/orchestrator/i.test(modelId)) return null;
  if (effort) return effort;
  if (modelId === DEFAULT_ANTIGRAVITY_MODEL || modelId.includes('claude-opus-5-5')) return 'medium';
  return null;
}

export function buildAgentMarkdown(system, { hasSchema = false, tools = null } = {}) {
  const toolList = Array.isArray(tools)
    ? tools
    : (hasSchema ? ['finish'] : []);
  const toolsBlock = toolList.length > 0
    ? `tools:\n${toolList.map(t => `  - ${t}`).join('\n')}`
    : 'tools: []';
  const body = (system || 'You are a helpful assistant.').trimStart();
  return [
    '---',
    'name: call',
    'description: Isolated single-turn LLM call for mediocre',
    'excludeDefaultComponents: true',
    toolsBlock,
    'mainAgent: true',
    'subagent: false',
    '---',
    '',
    body,
    '',
  ].join('\n');
}

/**
 * Parse all successfully completed `read_file` paths from `agy --output-format stream-json` output.
 * Used to programmatically verify that an audio critic call actually ingested every staged audio file
 * through the native multimodal `read_file` tool rather than hallucinating from text.
 */
export function extractReadFilePathsFromAgyStream(out) {
  const readPaths = [];
  for (const rawLine of String(out || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed;
    try { parsed = JSON.parse(line); } catch { continue; }
    const su = parsed?.event === 'step_update' ? parsed.step_update : null;
    if (!su || su.step_type !== 'tool' || su.tool_name !== 'read_file' || su.state !== 'DONE') continue;
    const p = su.tool_info?.parameters?.Path ?? su.tool_info?.parameters?.path;
    if (typeof p === 'string' && p.length > 0) {
      readPaths.push(path.resolve(p));
    }
  }
  return readPaths;
}

/**
 * Dedicated multimodal audio runner for `agy` (Antigravity CLI).
 * Always uses `gemini-4-neon` at `high` effort regardless of global CLI provider flags,
 * unlocks `read_file` strictly for the staged audio directory(ies) while keeping shell/write/MCP/web
 * denied, and hard-verifies via `stream-json` tool telemetry that every staged audio file was read.
 */
export function runAgyWithAudio({
  system,
  user,
  schema,
  audioPaths = [],
  modelId = AUDIO_CRITIC_MODEL,
  effort = AUDIO_CRITIC_EFFORT,
  abortSignal,
  verifyAudioRead = true,
}) {
  const resolvedAudioPaths = (audioPaths || []).map(p => path.resolve(p));
  if (resolvedAudioPaths.length === 0) {
    return Promise.reject(new Error('runAgyWithAudio requires at least one audioPath'));
  }
  for (const ap of resolvedAudioPaths) {
    if (!fs.existsSync(ap)) {
      return Promise.reject(new Error(`Audio file not found for agy critic: ${ap}`));
    }
  }

  const callDir = fs.mkdtempSync(path.join(getIsolatedRoot(), 'audio-critic-'));
  const cleanup = () => {
    try { fs.rmSync(callDir, { recursive: true, force: true }); } catch { /* ignore */ }
  };

  try {
    const partitioned = partitionLargePrompt(system, user);
    fs.mkdirSync(path.join(callDir, '.agents', 'agents'), { recursive: true });
    fs.writeFileSync(
      path.join(callDir, '.agents', 'agents', 'call.md'),
      buildAgentMarkdown(partitioned.system, {
        hasSchema: Boolean(schema),
        tools: schema ? ['read_file', 'finish'] : ['read_file'],
      }),
    );

    const audioSettings = JSON.stringify({
      permissions: {
        deny: ['mcp(*)', 'command(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)'],
        allow: ['read_file(*)'],
      },
      disableSlashCommands: true,
    });

    const uniqueDirs = [...new Set(resolvedAudioPaths.map(p => path.dirname(p)))];
    const args = [
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--agent', 'call',
      '--model', modelId,
      '--settings', audioSettings,
      '--disable-slash-commands',
    ];
    for (const dir of uniqueDirs) {
      args.push('--add-dir', dir);
    }
    const resolvedEffort = resolveAgyEffort(modelId, effort);
    if (resolvedEffort) args.push('--effort', resolvedEffort);
    if (schema) {
      const schemaPath = path.join(callDir, 'schema.json');
      fs.writeFileSync(schemaPath, JSON.stringify(stripSchemaKey(schema)));
      args.push('--json-schema', schemaPath);
    }

    const timeoutMs = getTimeoutMs();
    const bin = process.env.MEDIOCRE_AGY_BIN || 'agy';

    const live = liveCall({ kind: 'listen', piece: resolvedAudioPaths.length });   // the Studio shows that it listens now
    return new Promise((resolve, reject) => {
      const child = spawn(bin, args, {
        cwd: callDir,
        env: process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        signal: abortSignal,
      });
      let out = '', err = '', settled = false;
      const finish = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        live.end(fn === resolve, fn === resolve ? undefined : val?.message?.slice(0, 300));
        cleanup();
        fn(val);
      };
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        finish(reject, new Error(`agy audio critic timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      child.stdout.on('data', d => { out += d; });
      child.stderr.on('data', d => { err += d; });
      child.stdin.on('error', () => { /* ignore EPIPE */ });
      child.on('error', (e) => finish(reject, e));
      child.on('close', code => {
        const result = parseAgyStreamOutput(out);
        if (!result) {
          return finish(reject, new Error(`agy audio critic exited ${code} with unparsable output: ${(out || err).slice(0, 2000)}`));
        }
        if (code !== 0 || result.status !== 'SUCCESS') {
          return finish(reject, new Error(`agy audio critic failed (exit ${code}, ${result.status ?? 'unknown'}): ${result.error || result.response || err}`));
        }
        const readPaths = extractReadFilePathsFromAgyStream(out);
        const readSet = new Set(readPaths);
        const unread = resolvedAudioPaths.filter(p => !readSet.has(p));
        if (verifyAudioRead && unread.length > 0) {
          return finish(
            reject,
            new Error(
              `Audio modality verification failed: agy did not invoke read_file on ${unread.length}/${resolvedAudioPaths.length} staged audio chunk(s): ${unread.map(p => path.basename(p)).join(', ')}`
            )
          );
        }
        finish(resolve, {
          result,
          structuredOutput: result.structured_output ?? null,
          responseText: result.response ?? '',
          readPaths,
          modelId,
          effort: resolvedEffort || effort,
          usage: result.usage || null,
          durationSeconds: result.duration_seconds ?? null,
        });
      });
      const payload = JSON.stringify({ event: 'user', message: { content: partitioned.user || 'Continue.' } }) + '\n';
      child.stdin.end(payload);
    });
  } catch (e) {
    cleanup();
    return Promise.reject(e);
  }
}

export function parseAgyStreamOutput(out) {
  let result = null;
  let fallback = null;
  for (const rawLine of out.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed;
    try { parsed = JSON.parse(line); } catch { continue; }
    if (parsed?.event === 'result' && parsed.result) {
      result = parsed.result;
    } else if (parsed && typeof parsed === 'object' && ('status' in parsed || 'error' in parsed)) {
      fallback = parsed;
    }
  }
  return result || fallback;
}

function runAgy({ modelId, system, user, schema, effort, abortSignal }) {
  const callDir = fs.mkdtempSync(path.join(getIsolatedRoot(), 'call-'));
  const cleanup = () => {
    try { fs.rmSync(callDir, { recursive: true, force: true }); } catch { /* ignore */ }
  };

  try {
    const partitioned = partitionLargePrompt(system, user);
    fs.mkdirSync(path.join(callDir, '.agents', 'agents'), { recursive: true });
    fs.writeFileSync(
      path.join(callDir, '.agents', 'agents', 'call.md'),
      buildAgentMarkdown(partitioned.system, { hasSchema: Boolean(schema) }),
    );

    const args = [
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--agent', 'call',
      '--model', modelId,
      '--settings', LOCKED_SETTINGS,
      '--disable-slash-commands',
    ];
    const resolvedEffort = resolveAgyEffort(modelId, effort);
    if (resolvedEffort) args.push('--effort', resolvedEffort);
    if (schema) {
      const schemaPath = path.join(callDir, 'schema.json');
      fs.writeFileSync(schemaPath, JSON.stringify(schema));
      args.push('--json-schema', schemaPath);
    }

    const timeoutMs = getTimeoutMs();
    const bin = process.env.MEDIOCRE_AGY_BIN || 'agy';

    return new Promise((resolve, reject) => {
      const child = spawn(bin, args, {
        cwd: callDir,
        env: process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        signal: abortSignal,
      });
      let out = '', err = '', settled = false;
      const finish = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanup();
        fn(val);
      };
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        finish(reject, new Error(`agy timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      child.stdout.on('data', d => { out += d; });
      child.stderr.on('data', d => { err += d; });
      child.stdin.on('error', () => { /* ignore EPIPE if agy exits before reading stdin */ });
      child.on('error', (e) => finish(reject, e));
      child.on('close', code => {
        const result = parseAgyStreamOutput(out);
        if (!result) {
          return finish(reject, new Error(`agy exited ${code} with unparsable output: ${(out || err).slice(0, 2000)}`));
        }
        if (code !== 0 || result.status !== 'SUCCESS') {
          return finish(reject, new Error(`agy failed (exit ${code}, ${result.status ?? 'unknown'}): ${result.error || result.response || err}`));
        }
        finish(resolve, result);
      });
      const payload = JSON.stringify({ event: 'user', message: { content: partitioned.user || 'Continue.' } }) + '\n';
      child.stdin.end(payload);
    });
  } catch (e) {
    cleanup();
    return Promise.reject(e);
  }
}

export function createAntigravityModel(modelId = DEFAULT_ANTIGRAVITY_MODEL) {
  const doGenerate = async (options) => {
    const { system, user } = flattenPrompt(options.prompt);
    const tools = (options.tools || []).filter(t => t.type === 'function');
    const wantsJson = options.responseFormat?.type === 'json' && options.responseFormat.schema;
    const finalSchema = wantsJson ? stripSchemaKey(options.responseFormat.schema) : { type: 'string' };

    let schema, sys = system;
    if (tools.length) {
      schema = {
        type: 'object',
        properties: {
          tool_calls: { type: 'array', items: { anyOf: tools.map(t => ({
            type: 'object',
            properties: { name: { const: t.name }, input: stripSchemaKey(t.inputSchema) },
            required: ['name', 'input'], additionalProperties: false,
          })) } },
          final: finalSchema,
        },
        additionalProperties: false,
      };
      sys += `\n\nTools you can call: ${tools.map(t => `${t.name}: ${t.description ?? ''}`).join(' | ')}\n` +
        'Do not call MCP or environment tools. Respond with structured output matching the JSON schema only (via the finish tool). ' +
        'To use tools, return tool_calls (an array of { name, input } objects) and omit final. ' +
        'When no more tool calls are needed, return final only and omit tool_calls.';
    } else if (wantsJson) {
      schema = finalSchema;
    }

    const effort = options.providerOptions?.antigravity?.effort
      ?? options.providerOptions?.agy?.effort
      ?? options.providerOptions?.anthropic?.effort;
    const result = await runAgy({ modelId, system: sys, user, schema, effort, abortSignal: options.abortSignal });

    const content = [];
    const rawStop = result.finished_reason ?? result.status ?? 'SUCCESS';
    let unified = (rawStop === 'max_tokens' || rawStop === 'length') ? 'length' : 'stop';
    if (tools.length) {
      const s = result.structured_output;
      if (s === undefined || s === null) {
        throw new Error('agy returned no structured_output for tool-call schema');
      }
      if (s?.tool_calls?.length) {
        s.tool_calls.forEach((c, i) => content.push({
          type: 'tool-call',
          toolCallId: `agy-${Date.now()}-${i}`,
          toolName: c.name,
          input: JSON.stringify(c.input),
        }));
        unified = 'tool-calls';
      } else if (s?.final === undefined) {
        throw new Error('agy returned structured output without tool_calls or final payload');
      } else {
        content.push({ type: 'text', text: wantsJson ? JSON.stringify(s.final) : String(s.final) });
      }
    } else {
      if (wantsJson && (result.structured_output === undefined || result.structured_output === null)) {
        throw new Error('agy returned no structured_output for requested JSON schema');
      }
      content.push({ type: 'text', text: wantsJson ? JSON.stringify(result.structured_output) : String(result.response ?? '') });
    }

    const u = result.usage || {};
    const cacheRead = u.cache_read_tokens ?? 0;
    const rawIn = u.input_tokens ?? 0;
    const inputTotal = rawIn >= cacheRead ? rawIn : rawIn + cacheRead;
    const noCache = rawIn >= cacheRead ? rawIn - cacheRead : rawIn;
    const outputTotal = u.output_tokens ?? 0;
    const reasoning = u.thinking_tokens ?? 0;
    return {
      content,
      finishReason: { unified, raw: rawStop },
      usage: {
        inputTokens: { total: inputTotal, noCache, cacheRead, cacheWrite: 0 },
        outputTokens: { total: outputTotal, text: Math.max(0, outputTotal - reasoning), reasoning },
        raw: u,
      },
      warnings: [],
      response: { id: result.conversation_id, modelId },
      providerMetadata: {
        antigravity: {
          durationSeconds: result.duration_seconds,
          numTurns: result.num_turns,
        },
      },
    };
  };

  return {
    specificationVersion: 'v3',
    provider: 'antigravity',
    modelId,
    supportedUrls: {},
    doGenerate,
    async doStream(options) {
      const r = await doGenerate(options);
      const parts = [{ type: 'stream-start', warnings: [] }];
      r.content.forEach((c, i) => {
        if (c.type === 'text') parts.push({ type: 'text-start', id: `t${i}` }, { type: 'text-delta', id: `t${i}`, delta: c.text }, { type: 'text-end', id: `t${i}` });
        else parts.push(c);
      });
      parts.push({ type: 'finish', finishReason: r.finishReason, usage: r.usage, providerMetadata: r.providerMetadata });
      return { stream: new ReadableStream({ start(c) { parts.forEach(p => c.enqueue(p)); c.close(); } }) };
    },
  };
}
