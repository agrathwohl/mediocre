import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import {
  DEFAULT_ANTIGRAVITY_MODEL,
  MAX_AGY_USER_BYTES,
  MAX_AGY_SYSTEM_BYTES,
  createAntigravityModel,
  flattenPrompt,
  partitionLargePrompt,
  resolveAgyEffort,
  buildAgentMarkdown,
  parseAgyStreamOutput,
} from '../../src/utils/antigravity-provider.js';
import { summarizeValidationMessages } from '../../src/agents/shared/tools.js';
import {
  getAnthropic,
  getModel,
  setAntigravity,
  setAnthropicConfig,
  setClaudeCode,
  supportsAnthropicSamplingParams,
  supportsContextManagement,
} from '../../src/utils/llm-client.js';

/**
 * Create a tiny executable mock `agy` script that records invocation metadata
 * (argv, cwd, stdin, agent file, schema file) into a JSON capture file and emits
 * the configured stdout/stderr/exitCode.
 */
function makeMockAgy(dir, { stdout = '', stderr = '', exitCode = 0, delayMs = 0 } = {}) {
  const capturePath = path.join(dir, 'capture.json');
  const binPath = path.join(dir, 'mock-agy.mjs');
  const script = `#!/usr/bin/env node
import fs from 'fs';
import path from 'path';

let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { stdin += chunk; });
process.stdin.on('end', () => {
  const cwd = process.cwd();
  const agentPath = path.join(cwd, '.agents', 'agents', 'call.md');
  const agentContent = fs.existsSync(agentPath) ? fs.readFileSync(agentPath, 'utf8') : null;
  const schemaIdx = process.argv.indexOf('--json-schema');
  const schemaPath = schemaIdx !== -1 ? process.argv[schemaIdx + 1] : null;
  const schemaContent = schemaPath && fs.existsSync(schemaPath) ? JSON.parse(fs.readFileSync(schemaPath, 'utf8')) : null;
  fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
    argv: process.argv.slice(2),
    cwd,
    stdin,
    agentContent,
    schemaPath,
    schemaContent,
  }));
  const finish = () => {
    if (${JSON.stringify(stdout)}) process.stdout.write(${JSON.stringify(stdout)});
    if (${JSON.stringify(stderr)}) process.stderr.write(${JSON.stringify(stderr)});
    process.exit(${Number(exitCode)});
  };
  if (${Number(delayMs)} > 0) setTimeout(finish, ${Number(delayMs)});
  else finish();
});
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  return { binPath, capturePath };
}

describe('Antigravity CLI (agy) provider', () => {
  let tmpDir;
  const origAgyBin = process.env.MEDIOCRE_AGY_BIN;
  const origTimeout = process.env.MEDIOCRE_AGY_TIMEOUT_MS;
  const origApiKey = process.env.ANTHROPIC_API_KEY;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediocre-agy-test-'));
  });

  afterEach(() => {
    if (origAgyBin === undefined) delete process.env.MEDIOCRE_AGY_BIN;
    else process.env.MEDIOCRE_AGY_BIN = origAgyBin;
    if (origTimeout === undefined) delete process.env.MEDIOCRE_AGY_TIMEOUT_MS;
    else process.env.MEDIOCRE_AGY_TIMEOUT_MS = origTimeout;
    if (origApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = origApiKey;
    setAntigravity(false);
    setClaudeCode(false);
    setAnthropicConfig({ apiKey: undefined, baseURL: undefined, model: undefined });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('pure helpers', () => {
    test('DEFAULT_ANTIGRAVITY_MODEL is gemini-4-neon', () => {
      expect(DEFAULT_ANTIGRAVITY_MODEL).toBe('gemini-4-neon');
    });

    test('flattenPrompt preserves system, user, assistant text/tool-call, and tool-result turns', () => {
      const { system, user } = flattenPrompt([
        { role: 'system', content: 'System A' },
        { role: 'system', content: 'System B' },
        { role: 'user', content: [{ type: 'text', text: 'Compose a fugue' }] },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Checking tempo' },
            { type: 'tool-call', toolName: 'get_tempo', input: { genre: 'baroque' } },
          ],
        },
        {
          role: 'tool',
          content: [{ type: 'tool-result', toolName: 'get_tempo', output: { value: { bpm: 120 } } }],
        },
      ]);
      expect(system).toBe('System A\n\nSystem B');
      expect(user).toContain('Compose a fugue');
      expect(user).toContain('[assistant]\nChecking tempo');
      expect(user).toContain('[assistant called tool get_tempo]\n{"genre":"baroque"}');
      expect(user).toContain('[tool result: get_tempo]\n{"bpm":120}');
    });

    test('resolveAgyEffort defaults gemini-4-neon/opus to medium and skips conflicting/fixed-effort slugs', () => {
      expect(resolveAgyEffort('gemini-4-neon', 'low')).toBe('low');
      expect(resolveAgyEffort('gemini-4-neon', 'high')).toBe('high');
      expect(resolveAgyEffort('gemini-4-neon', undefined)).toBe('medium');
      expect(resolveAgyEffort('claude-opus-5-5', undefined)).toBe('medium');
      expect(resolveAgyEffort('gemini-4-carbon', undefined)).toBeNull();
      expect(resolveAgyEffort('gemini-4-neon-xhigh', 'low')).toBeNull();
      expect(resolveAgyEffort('gemini-4-neon-high', 'medium')).toBeNull();
      expect(resolveAgyEffort('gemini-4-neon-high', undefined)).toBeNull();
      expect(resolveAgyEffort('claude-opus-5-5-medium', 'low')).toBeNull();
      expect(resolveAgyEffort('gemini-pro-orchestrator-neon', 'low')).toBeNull();
      expect(resolveAgyEffort('gemini-pro-orchestrator', 'medium')).toBeNull();
    });

    test('partitionLargePrompt leaves small prompts alone and moves oversized prefix into system prompt', () => {
      const small = partitionLargePrompt('sys', 'short prompt', 100);
      expect(small).toEqual({ system: 'sys', user: 'short prompt' });

      // Include multi-byte UTF-8 characters (em-dash, multiplication sign) across boundary
      const prefixBlock = 'Movement 1 — Steve Reich × Duke Ellington\n'.repeat(20);
      const tailBlock = '\n\n## YOUR TASK: SEGMENT 7 OF 12\nDo not call validate_abc.';
      const bigUser = prefixBlock + tailBlock;
      const split = partitionLargePrompt('You are a composer.', bigUser, 120);
      expect(Buffer.byteLength(split.user, 'utf8')).toBeLessThanOrEqual(120);
      expect(split.user).toContain('## YOUR TASK: SEGMENT 7 OF 12');
      expect(split.user).toContain('Do not call validate_abc.');
      expect(split.system).toContain('You are a composer.');
      expect(split.system).toContain('Movement 1 — Steve Reich × Duke Ellington');
    });

    test('buildAgentMarkdown omits default components and enables finish only for schema calls', () => {
      const plain = buildAgentMarkdown('You compose ABC music.', { hasSchema: false });
      expect(plain).toContain('excludeDefaultComponents: true');
      expect(plain).toContain('tools: []');
      expect(plain).toContain('You compose ABC music.');

      const structured = buildAgentMarkdown('', { hasSchema: true });
      expect(structured).toContain('tools:\n  - finish');
      expect(structured).toContain('You are a helpful assistant.');
    });

    test('parseAgyStreamOutput extracts terminal result event from NDJSON stream', () => {
      const ndjson = [
        JSON.stringify({ event: 'init', init: { model: 'gemini-4-neon' } }),
        JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'hi' } }),
        JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'hi\n', usage: { input_tokens: 10, output_tokens: 2 } } }),
      ].join('\n');
      expect(parseAgyStreamOutput(ndjson)).toEqual({
        status: 'SUCCESS',
        response: 'hi\n',
        usage: { input_tokens: 10, output_tokens: 2 },
      });
      expect(parseAgyStreamOutput('not json at all')).toBeNull();
    });
  });

  describe('createAntigravityModel execution', () => {
    test('plain text doGenerate sends isolated agent, stream-json stdin, maps usage, and cleans up call dir', async () => {
      const ndjson = [
        JSON.stringify({ event: 'init', conversation_id: 'conv-1', init: { model: 'gemini-4-neon' } }),
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'conv-1',
            status: 'SUCCESS',
            response: 'X:1\nT:Neon Fugue\nK:C\nCDEF|',
            duration_seconds: 1.5,
            num_turns: 1,
            usage: { input_tokens: 1000, output_tokens: 250, thinking_tokens: 200, cache_read_tokens: 400, total_tokens: 1250 },
          },
        }),
      ].join('\n') + '\n';
      const { binPath, capturePath } = makeMockAgy(tmpDir, { stdout: ndjson });
      process.env.MEDIOCRE_AGY_BIN = binPath;

      const model = createAntigravityModel();
      expect(model.provider).toBe('antigravity');
      expect(model.modelId).toBe('gemini-4-neon');

      const res = await model.doGenerate({
        prompt: [
          { role: 'system', content: 'Write ABC notation.' },
          { role: 'user', content: [{ type: 'text', text: 'Write 1 bar in C.' }] },
        ],
        providerOptions: { anthropic: { effort: 'low' } },
      });

      expect(res.content).toEqual([{ type: 'text', text: 'X:1\nT:Neon Fugue\nK:C\nCDEF|' }]);
      expect(res.finishReason).toEqual({ unified: 'stop', raw: 'SUCCESS' });
      expect(res.usage).toEqual({
        inputTokens: { total: 1000, noCache: 600, cacheRead: 400, cacheWrite: 0 },
        outputTokens: { total: 250, text: 50, reasoning: 200 },
        raw: { input_tokens: 1000, output_tokens: 250, thinking_tokens: 200, cache_read_tokens: 400, total_tokens: 1250 },
      });
      expect(res.response).toEqual({ id: 'conv-1', modelId: 'gemini-4-neon' });
      expect(res.providerMetadata).toEqual({ antigravity: { durationSeconds: 1.5, numTurns: 1 } });

      const captured = JSON.parse(fs.readFileSync(capturePath, 'utf8'));
      expect(captured.argv).toEqual(expect.arrayContaining([
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--agent', 'call',
        '--model', 'gemini-4-neon',
        '--effort', 'low',
        '--disable-slash-commands',
      ]));
      expect(captured.argv).not.toContain('--json-schema');
      expect(JSON.parse(captured.stdin.trim())).toEqual({
        event: 'user',
        message: { content: 'Write 1 bar in C.' },
      });
      expect(captured.agentContent).toContain('excludeDefaultComponents: true');
      expect(captured.agentContent).toContain('tools: []');
      expect(captured.agentContent).toContain('Write ABC notation.');
      // Isolated per-call temp dir must be cleaned up after completion
      expect(fs.existsSync(captured.cwd)).toBe(false);
    });

    test('pinned effort model suffix omits --effort flag to avoid agy conflict error', async () => {
      const ndjson = JSON.stringify({
        event: 'result',
        result: { conversation_id: 'conv-2', status: 'SUCCESS', response: 'ok', usage: {} },
      }) + '\n';
      const { binPath, capturePath } = makeMockAgy(tmpDir, { stdout: ndjson });
      process.env.MEDIOCRE_AGY_BIN = binPath;

      const model = createAntigravityModel('gemini-4-neon-xhigh');
      await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        providerOptions: { anthropic: { effort: 'low' } },
      });

      const captured = JSON.parse(fs.readFileSync(capturePath, 'utf8'));
      expect(captured.argv).toContain('gemini-4-neon-xhigh');
      expect(captured.argv).not.toContain('--effort');
    });

    test('oversized prompt (>140KB) partitions prior context into call.md while keeping tail intact in stdin', async () => {
      const ndjson = JSON.stringify({
        event: 'result',
        result: { conversation_id: 'conv-big', status: 'SUCCESS', response: 'ok', usage: {} },
      }) + '\n';
      const { binPath, capturePath } = makeMockAgy(tmpDir, { stdout: ndjson });
      process.env.MEDIOCRE_AGY_BIN = binPath;

      const bigPriorScore = 'V:1 CDEF GABc | d2 c2 B2 A2 |\n'.repeat(8000); // ~240 KB
      const taskTail = '\n\n## YOUR TASK: SEGMENT 7 OF 12\nDo not call validate_abc.';
      const model = createAntigravityModel();
      await model.doGenerate({
        prompt: [
          { role: 'system', content: 'Composer system prompt.' },
          { role: 'user', content: [{ type: 'text', text: bigPriorScore + taskTail }] },
        ],
      });

      const captured = JSON.parse(fs.readFileSync(capturePath, 'utf8'));
      const sentUser = JSON.parse(captured.stdin.trim()).message.content;
      expect(Buffer.byteLength(sentUser, 'utf8')).toBeLessThanOrEqual(MAX_AGY_USER_BYTES);
      expect(sentUser).toContain('## YOUR TASK: SEGMENT 7 OF 12');
      expect(sentUser).toContain('Do not call validate_abc.');
      expect(captured.agentContent).toContain('Composer system prompt.');
      expect(captured.agentContent).toContain('V:1 CDEF GABc |');
      expect(captured.argv).toEqual(expect.arrayContaining(['--effort', 'medium']));
    });

    test('structured JSON output enables finish tool and writes schema file without $schema', async () => {
      const ndjson = JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'conv-3',
          status: 'SUCCESS',
          response: '{"title":"Neon","bpm":128}',
          structured_output: { title: 'Neon', bpm: 128 },
          usage: { input_tokens: 50, output_tokens: 10 },
        },
      }) + '\n';
      const { binPath, capturePath } = makeMockAgy(tmpDir, { stdout: ndjson });
      process.env.MEDIOCRE_AGY_BIN = binPath;

      const model = createAntigravityModel();
      const res = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Give metadata' }] }],
        responseFormat: {
          type: 'json',
          schema: {
            $schema: 'http://json-schema.org/draft-07/schema#',
            type: 'object',
            properties: { title: { type: 'string' }, bpm: { type: 'integer' } },
            required: ['title', 'bpm'],
          },
        },
      });

      expect(res.content).toEqual([{ type: 'text', text: '{"title":"Neon","bpm":128}' }]);
      const captured = JSON.parse(fs.readFileSync(capturePath, 'utf8'));
      expect(captured.agentContent).toContain('tools:\n  - finish');
      expect(captured.schemaContent).toEqual({
        type: 'object',
        properties: { title: { type: 'string' }, bpm: { type: 'integer' } },
        required: ['title', 'bpm'],
      });
    });

    test('client-side tools emulate tool_calls and final payload via --json-schema', async () => {
      const toolCallNdjson = JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'conv-4',
          status: 'SUCCESS',
          structured_output: { tool_calls: [{ name: 'check_title', input: { title: 'Neon' } }] },
          usage: { input_tokens: 100, output_tokens: 20 },
        },
      }) + '\n';
      const { binPath, capturePath } = makeMockAgy(tmpDir, { stdout: toolCallNdjson });
      process.env.MEDIOCRE_AGY_BIN = binPath;

      const model = createAntigravityModel();
      const tools = [{
        type: 'function',
        name: 'check_title',
        description: 'Check if title exists',
        inputSchema: { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
      }];

      const step1 = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Pick a title' }] }],
        tools,
      });
      expect(step1.finishReason.unified).toBe('tool-calls');
      expect(step1.content).toHaveLength(1);
      expect(step1.content[0]).toMatchObject({
        type: 'tool-call',
        toolName: 'check_title',
        input: '{"title":"Neon"}',
      });
      const captured = JSON.parse(fs.readFileSync(capturePath, 'utf8'));
      expect(captured.schemaContent.properties.tool_calls.items.anyOf[0].properties.name).toEqual({ const: 'check_title' });
      expect(captured.agentContent).toContain('Tools you can call: check_title: Check if title exists');

      // Step 2: final response via doStream
      const finalNdjson = JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'conv-5',
          status: 'SUCCESS',
          structured_output: { final: 'Neon Nocturne' },
          usage: { input_tokens: 120, output_tokens: 15 },
        },
      }) + '\n';
      const mock2 = makeMockAgy(tmpDir, { stdout: finalNdjson });
      process.env.MEDIOCRE_AGY_BIN = mock2.binPath;

      const { stream } = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Return final title' }] }],
        tools,
      });
      const reader = stream.getReader();
      const parts = [];
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
      }
      expect(parts.map(p => p.type)).toEqual(['stream-start', 'text-start', 'text-delta', 'text-end', 'finish']);
      expect(parts[2].delta).toBe('Neon Nocturne');
    });

    test('surfaces non-zero exit / ERROR status and timeouts cleanly', async () => {
      const errNdjson = JSON.stringify({
        event: 'result',
        result: { status: 'ERROR', error: 'invalid model selection' },
      }) + '\n';
      const mockErr = makeMockAgy(tmpDir, { stdout: errNdjson, exitCode: 1 });
      process.env.MEDIOCRE_AGY_BIN = mockErr.binPath;

      const model = createAntigravityModel('bad-model');
      await expect(model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })).rejects.toThrow(/agy failed \(exit 1, ERROR\): invalid model selection/);

      const mockSlow = makeMockAgy(tmpDir, { stdout: '', delayMs: 2000 });
      process.env.MEDIOCRE_AGY_BIN = mockSlow.binPath;
      process.env.MEDIOCRE_AGY_TIMEOUT_MS = '100';
      await expect(model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })).rejects.toThrow(/agy timed out/);
    });
  });

  describe('llm-client integration', () => {
    test('setAntigravity defaults all model lookups to gemini-4-neon and respects --model override', () => {
      delete process.env.ANTHROPIC_API_KEY;
      setAntigravity();

      expect(getModel('claude-opus-5-5')).toBe('gemini-4-neon');
      expect(getModel('claude-sonnet-4-6')).toBe('gemini-4-neon');
      expect(getModel('claude-haiku-4-5')).toBe('gemini-4-neon');
      expect(supportsContextManagement()).toBe(false);
      expect(supportsAnthropicSamplingParams('claude-sonnet-4-6')).toBe(false);

      const provider = getAnthropic();
      // Even callers passing a hardcoded Claude slug get mapped to gemini-4-neon
      const wrappedDefault = provider('claude-sonnet-4-5');
      expect(wrappedDefault.provider).toBe('antigravity');
      expect(wrappedDefault.modelId).toBe('gemini-4-neon');

      setAnthropicConfig({ model: 'gemini-4-neon-xhigh' });
      expect(getModel('claude-opus-5-5')).toBe('gemini-4-neon-xhigh');
      const wrappedOverride = provider('claude-opus-5-5');
      expect(wrappedOverride.modelId).toBe('gemini-4-neon-xhigh');
    });
  });

  describe('CLI flag wiring', () => {
    const cliEntry = path.resolve(process.cwd(), 'src/index.js');

    test('help advertises --agy and --antigravity options', () => {
      const out = execFileSync(process.execPath, [cliEntry, 'help'], { encoding: 'utf8' });
      expect(out).toContain('--agy');
      expect(out).toContain('--antigravity');
      expect(out).toContain('gemini-4-neon');
    });

    test('--agy works both after and before subcommands', () => {
      const afterCmd = execFileSync(process.execPath, [cliEntry, 'genres', '--agy', '-n', '1'], { encoding: 'utf8' });
      expect(afterCmd).toContain('Generated Hybrid Genres');
      const beforeCmd = execFileSync(process.execPath, [cliEntry, '--agy', 'genres', '-n', '1'], { encoding: 'utf8' });
      expect(beforeCmd).toContain('Generated Hybrid Genres');
    });

    test('mutual-exclusion checks reject conflicting provider flags (both after and before subcommands)', () => {
      const conflictCases = [
        ['generate', '--agy', '--claude-code', '-g', 'jazz'],
        ['genres', '--agy', '--claude-code'],
        ['--agy', '--claude-code', 'genres'],
        ['--agy', '--llama-server', 'http://localhost:8001/v1', 'genres'],
        ['--antigravity', '--api-key', 'sk-test', 'genres'],
      ];
      for (const args of conflictCases) {
        let failed = false;
        let stderr = '';
        try {
          execFileSync(process.execPath, [cliEntry, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
        } catch (err) {
          failed = err.status === 1;
          stderr = err.stderr || '';
        }
        expect(failed).toBe(true);
        expect(stderr).toMatch(/cannot be combined/);
      }
    });
  });

  describe('context-overflow prevention regressions (maxMessageTokens=0 fixes)', () => {
    test('partitionLargePrompt enforces maxSystemBytes so call.md never overflows agy context window', () => {
      const baseSystem = 'SYSTEM_RULES_MUST_SURVIVE';
      const hugeOld = 'OLD_NOISE_'.repeat(5000); // ~50 KB
      const recentMid = 'RECENT_TOOL_RESULT_'.repeat(500);
      const tail = 'FINAL_USER_TASK_PROMPT';
      const user = `${hugeOld}\n\n${recentMid}\n\n${tail}`;

      const out = partitionLargePrompt(baseSystem, user, 1000, 8000);
      expect(Buffer.byteLength(out.system, 'utf8')).toBeLessThanOrEqual(8200);
      expect(out.system).toContain('SYSTEM_RULES_MUST_SURVIVE');
      expect(out.system).toContain('omitted');
      expect(out.system).toContain('RECENT_TOOL_RESULT_');
      expect(out.user).toContain('FINAL_USER_TASK_PROMPT');
      expect(MAX_AGY_SYSTEM_BYTES).toBeGreaterThanOrEqual(1_000_000);
    });

    test('summarizeValidationMessages caps 21k+ warnings, prioritizes timing warnings, and summarizes counts', () => {
      const warnings = [];
      for (let i = 0; i < 15000; i++) {
        warnings.push(`Warning in line-char ${i}-4 : instruction !marcato! ignored`);
      }
      for (let i = 0; i < 6444; i++) {
        warnings.push(`Warning in line-char ${i}-10 : instruction !>! ignored`);
      }
      warnings.push('Warning in line-char 99-1 : Bar 12 has duration mismatch (9/8 vs 4/4)');
      warnings.push('Warning in line-char 204-1 : Voice 3 short measure length');

      const pack = summarizeValidationMessages(warnings, 25);
      expect(pack.total).toBe(21446);
      expect(pack.items).toHaveLength(25);
      expect(pack.truncated).toBe(21446 - 25);
      // Timing warnings are surfaced at the top rather than buried behind 21k ignored-decoration warnings
      expect(pack.items[0]).toContain('duration mismatch');
      expect(pack.items[1]).toContain('short measure length');
      expect(pack.summary).toContain('instruction !marcato! ignored (15000x)');
      expect(pack.summary).toContain('instruction !>! ignored (6444x)');
      expect(JSON.stringify(pack).length).toBeLessThan(4000);
    });

    test('generate-abc passes mvtPostProcessInstructions (without prior raw ABC) to orchestratePostProcessing', () => {
      const src = fs.readFileSync(path.resolve(process.cwd(), 'src/commands/generate-abc.js'), 'utf8');
      expect(src).toContain('const mvtPostProcessInstructions =');
      expect(src).toContain('userInstructions: mvtPostProcessInstructions');
    });
  });
});
