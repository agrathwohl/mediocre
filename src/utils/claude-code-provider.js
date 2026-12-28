/**
 * AI SDK language model that answers every call with `claude -p` (Claude Code CLI),
 * so a Claude plan pays for the calls instead of the API.
 * Enabled with the program-level --claude-code flag.
 *
 * - Each call is one isolated `claude -p` process: no CLAUDE.md, settings, hooks, MCP or built-in tools.
 * - Structured output uses --json-schema.
 * - Client-side tools: the model returns { tool_calls } or { final } through --json-schema;
 *   tool_calls become AI SDK tool-call parts, the SDK runs the tools and calls again with the results.
 * - Not supported by `claude -p`: temperature, top-p.
 * - The words come in while they are written (stream-json) and go to live.js; the answer itself is given when the call ends.
 */
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { say } from './live.js';

// Lazy isolated cwd so importing this module does not leak /tmp dirs when --claude-code is unused.
let _isolatedCwd = null;
function getIsolatedCwd() {
  if (!_isolatedCwd) {
    _isolatedCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mediocre-claude-code-'));
    process.once('exit', () => {
      try { fs.rmSync(_isolatedCwd, { recursive: true, force: true }); } catch { /* ignore */ }
    });
  }
  return _isolatedCwd;
}

const DEFAULT_TIMEOUT_MS = Number(process.env.MEDIOCRE_CLAUDE_TIMEOUT_MS) || 20 * 60 * 1000;

const stripSchemaKey = ({ $schema, ...rest }) => rest;

function flattenPrompt(prompt) {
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

/** One line of --output-format stream-json. Gives the final result when the line is that */
export function readLine(line) {
  let e;
  try { e = JSON.parse(line); } catch { return null; }
  if (e.type === 'result') return e;
  const d = e.type === 'stream_event' && !e.parent_tool_use_id && e.event?.type === 'content_block_delta' ? e.event.delta : null;
  if (d?.type === 'text_delta') say('write', d.text);
  else if (d?.type === 'input_json_delta') say('write', d.partial_json);
  else if (d?.type === 'thinking_delta') say('think', d.thinking);
  return null;
}

function runClaude({ modelId, system, user, schema, maxOutputTokens, effort, abortSignal }) {
  const args = [
    '-p', '--model', modelId, '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--setting-sources', '', '--tools', '', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence',
    '--system-prompt', system || 'You are a helpful assistant.',
  ];
  const resolvedEffort = effort || (modelId.includes('claude-opus-5-5') ? 'medium' : null);
  if (resolvedEffort) args.push('--effort', resolvedEffort);
  if (schema) args.push('--json-schema', JSON.stringify(schema));
  const env = { ...process.env, CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };
  delete env.ANTHROPIC_API_KEY; // an API key would bill the API instead of the plan
  if (maxOutputTokens) env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(maxOutputTokens);

  return new Promise((resolve, reject) => {
    const child = spawn('claude', args, { cwd: getIsolatedCwd(), env, stdio: ['pipe', 'pipe', 'pipe'], signal: abortSignal });
    let out = '', err = '', settled = false, rest = '', json = null;
    child.stdout.setEncoding('utf8');
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill('SIGTERM');
        reject(new Error(`claude -p timed out after ${Math.round(DEFAULT_TIMEOUT_MS / 1000)}s`));
      }
    }, DEFAULT_TIMEOUT_MS);
    child.stdout.on('data', d => {
      out = (out + d).slice(-4000);   // for the error message only
      const lines = (rest + d).split('\n');
      rest = lines.pop();
      for (const l of lines) json = readLine(l) || json;
    });
    child.stderr.on('data', d => { err += d; });
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      json = readLine(rest) || json;
      if (!json) return reject(new Error(`claude -p exited ${code} with unparsable output: ${(out || err).slice(0, 2000)}`));
      if (code !== 0 || json.is_error) return reject(new Error(`claude -p failed (exit ${code}, ${json.subtype}): ${json.result ?? err}`));
      resolve(json);
    });
    child.stdin.end(user);
  });
}

export function createClaudeCodeModel(modelId) {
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
        'Respond with structured output only. To use tools, return tool_calls (one or more) and no final. ' +
        'When no more tool calls are needed, return final only.';
    } else if (wantsJson) {
      schema = finalSchema;
    }

    const effort = options.providerOptions?.anthropic?.effort;
    const json = await runClaude({ modelId, system: sys, user, schema, maxOutputTokens: options.maxOutputTokens, effort, abortSignal: options.abortSignal });

    const content = [];
    let unified = json.stop_reason === 'max_tokens' ? 'length' : 'stop';
    if (tools.length) {
      const s = json.structured_output;
      if (s?.tool_calls?.length) {
        s.tool_calls.forEach((c, i) => content.push({ type: 'tool-call', toolCallId: `cc-${Date.now()}-${i}`, toolName: c.name, input: JSON.stringify(c.input) }));
        unified = 'tool-calls';
      } else if (wantsJson && s?.final === undefined) {
        throw new Error('claude -p returned structured output without tool_calls or final payload');
      } else {
        content.push({ type: 'text', text: wantsJson ? JSON.stringify(s.final) : String(s?.final ?? '') });
      }
    } else {
      if (wantsJson && json.structured_output === undefined) {
        throw new Error('claude -p returned no structured_output for requested JSON schema');
      }
      content.push({ type: 'text', text: wantsJson ? JSON.stringify(json.structured_output) : String(json.result ?? '') });
    }

    const u = json.usage || {};
    const cacheRead = u.cache_read_input_tokens ?? 0, cacheWrite = u.cache_creation_input_tokens ?? 0, noCache = u.input_tokens ?? 0;
    const reasoning = u.output_tokens_details?.thinking_tokens ?? 0;
    return {
      content,
      finishReason: { unified, raw: json.stop_reason },
      usage: {
        inputTokens: { total: noCache + cacheRead + cacheWrite, noCache, cacheRead, cacheWrite },
        outputTokens: { total: u.output_tokens ?? 0, text: (u.output_tokens ?? 0) - reasoning, reasoning },
        raw: u,
      },
      warnings: [],
      response: { id: json.session_id, modelId },
      providerMetadata: { 'claude-code': { costUsd: json.total_cost_usd } },
    };
  };

  return {
    specificationVersion: 'v3',
    provider: 'claude-code',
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
