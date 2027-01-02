#!/usr/bin/env node

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import { execa } from 'execa';
import { program } from 'commander';
import { config } from './utils/config.js';
import { parseGenreList, generateMultipleHybridGenres } from './utils/genre-generator.js';
import { generateAbc } from './commands/generate-abc.js';
import { generateMxml, runMxmlSequentialExpansion } from './commands/generate-mxml.js';
import { convertToMidi } from './commands/convert-midi.js';
import { convertToPdf } from './commands/convert-pdf.js';
import { convertToWav } from './commands/convert-wav.js';
import { processEffects } from './commands/process-effects.js';
import { buildDatasetML, validateDatasetCommand, datasetInfoCommand } from './commands/build-dataset.js';
import { listCompositions, displayCompositionInfo, createMoreLikeThis } from './commands/manage-dataset.js';
import { modifyComposition, runModifyValidationLoop } from './commands/modify-composition.js';
import { modifyMxmlComposition } from './commands/modify-mxml-composition.js';
import { combineCompositions } from './commands/combine-compositions.js';
import { generateLyrics } from './commands/generate-lyrics.js';
import { mixAndMatch } from './commands/mix-and-match.js';
import { sanitizeDrums } from './commands/sanitize-drums.js';
import { generateAsciiArt, listAsciiArt, exportAsciiArt } from './commands/generate-ascii-art.js';
import { generateChoreographyNew } from './commands/generate-choreography-new.js';
import { generateOnsets } from './commands/generate-onsets.js';
import { playChoreography } from './commands/play-choreography.js';
import { scoreTimeline } from './commands/score-timeline.js';
import { enhanceComposition } from './commands/enhance-composition.js';
import { complainCommand } from './commands/complain.js';
import { criticCommand } from './commands/critic.js';
import { runPerMovementAudioCriticLoop } from './agents/audio-critic/review-loop.js';
import { generateTimidityConfig } from './commands/generate-timidity-config.js';
import { generateSc3ForFile, runSc3WorkflowForFiles } from './commands/generate-sc3.js';
import { isSc3WorkflowEnabled, isAudioCriticEnabled } from './utils/feature-flags.js';
import { createDatasetBrowser } from './ui/index.js';
import { extractMidiStems } from './utils/stem-extractor.js';
import { validateAbcCommand } from './commands/validate-abc.js';
import { resumeSession } from './commands/resume-session.js';
import { compareIterations } from './commands/compare-iterations.js';
import { listCheckpointsForPath, CheckpointManager } from './control/checkpoint-manager.js';
import { generateTemplate } from './commands/generate-template.js';
import { compose } from './commands/compose.js';
import { resolveMirrorFile } from './utils/abc-mirror.js';
import { evolve } from './commands/evolve.js';
import { playbackCommand } from './playback-tui/cli.js';
import { startConsoleServer } from './console/server.js';
import { WebGateController } from './control/web-gate-controller.js';
import { setAnthropicConfig, setLlamaServer, setClaudeCode, setAntigravity, setAbc2midiBinary, getAbc2midiBinary } from './utils/llm-client.js';

// ES module path resolution
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/**
 * Helper to attach the standard SuperCollider post-generation CLI options to a music-output command.
 * @param {import('commander').Command} cmd
 */
function addSc3Options(cmd) {
  return cmd
    .option('--sc3', 'Run SuperCollider post-generation step at the end (.scd patch + .sh silent/audible WAV script; skips TiMidity/SoundFont lookup)')
    .option('--no-sc3', 'Disable SuperCollider post-generation step even when AGENT_SC3=true / SC3_OUTPUT=true')
    .option('--sc3-mode <mode>', 'Default capture/playback mode embedded in the generated .sh script: nrt (default unless --web), silent, or play', 'nrt')
    .option('--sc3-manifest <path>', 'Path to centralized studio sample manifest (master_studio_manifest.scd)')
    .option('--sc3-deterministic', 'Skip LLM SC3 mix agent and use fast deterministic studio mix mapping', false)
    .option('--sc3-render', 'Immediately execute the generated .sh script after creation to capture 32-bit float/48kHz WAVs', false)
    .option('--sc3-nrt', 'Render WAVs via offline scsynth -N NRT (default unless --web, --sc3-mode play, or --sc3-realtime)', true)
    .option('--no-sc3-nrt', 'Disable offline NRT rendering and use real-time Supernova + JACK2 capture')
    .option('--sc3-realtime', 'Force real-time Supernova + JACK2 capture instead of default offline NRT', false)
    .option('--sc3-elevenlabs <mode>', 'Unified ElevenLabs asset mode: auto (default when key present), tts, music, sfx, all, or off', 'auto')
    .option('--no-sc3-elevenlabs', 'Disable ElevenLabs vocal/foley generation even when an API key is present')
    .option('--sc3-voice-cast <path>', 'Path to custom ElevenLabs voice-cast-registry JSON')
    .option('--sc3-mob-stacks', 'Opt-in 4-voice Haas stereo crowd stacking for mob/chorus TTS cues', false)
    .option('--sc3-sfx-variants <n>', 'Round-robin variants per /v1/sound-generation foley bank (default: 1)', '1')
    .option('--sc3-el-concurrency <n>', 'Max parallel ElevenLabs API workers (default: 3)', '3')
    .option('--sc3-elevenlabs-strict', 'Fail hard instead of falling back cleanly when an ElevenLabs call fails', false);
}

/**
 * Build options object for `runSc3WorkflowForFiles` from parsed Commander options.
 * @param {Record<string, any>} options
 */
function buildSc3Options(options) {
  const elMode = options.sc3Elevenlabs === false ? 'off' : String(options.sc3Elevenlabs || 'auto');
  const explicitMode = options.sc3Mode === 'play' ? 'play' : options.sc3Mode === 'silent' ? 'silent' : undefined;
  return {
    mode: explicitMode || 'silent',
    nrt: options.sc3Nrt !== false && !options.sc3Realtime && explicitMode !== 'silent',
    realtime: Boolean(options.sc3Realtime) || explicitMode === 'silent',
    web: Boolean(options.web),
    manifest: options.sc3Manifest,
    deterministic: Boolean(options.sc3Deterministic),
    render: Boolean(options.sc3Render),
    elevenLabsMode: elMode,
    voiceCastPath: options.sc3VoiceCast,
    enableMobStacks: Boolean(options.sc3MobStacks),
    sfxVariants: parseInt(options.sc3SfxVariants || '1', 10),
    elConcurrency: parseInt(options.sc3ElConcurrency || '3', 10),
    elevenLabsStrict: Boolean(options.sc3ElevenlabsStrict),
    userInstructions: options.instructions || '',
  };
}

// Set up the CLI program
program
  .name('mediocre')
  .description('CLI tool for generating synthetic music compositions for AI training datasets')
  .version('0.1.2')
  .option('--model <id>', 'Custom model ID for all AI agents')
  .option('--proxy-url <url>', 'Custom base URL for Anthropic API proxy')
  .option('--api-key <key>', 'Custom API key for Anthropic')
  .option('--llama-server <url>', 'Use a local llama-server (OpenAI-compatible API) instead of Anthropic (e.g. http://localhost:8001/v1)')
  .option('--claude-code', 'Send every model call through `claude -p` (Claude Code CLI) instead of an API')
  .option('--agy', 'Send every model call through `agy` (Antigravity CLI, default: gemini-4-neon) instead of an API')
  .option('--antigravity', 'Alias for --agy')
  .option('--abc2midi <path>', 'Path to a custom abc2midi binary (e.g. for Pneuma fork)');

program.hook('preAction', (thisCommand) => {
  const { model, proxyUrl, apiKey, llamaServer, claudeCode, agy, antigravity, abc2midi } = thisCommand.opts();
  const useAgy = Boolean(agy || antigravity);
  if (abc2midi) {
    setAbc2midiBinary(abc2midi);
  }
  if (claudeCode) {
    if (useAgy || llamaServer || proxyUrl || apiKey) {
      console.error('Error: --claude-code cannot be combined with --agy, --antigravity, --llama-server, --proxy-url or --api-key.');
      process.exit(1);
    }
    setClaudeCode();
    if (model) setAnthropicConfig({ model });
    return;
  }
  if (useAgy) {
    if (llamaServer || proxyUrl || apiKey) {
      console.error('Error: --agy/--antigravity cannot be combined with --llama-server, --proxy-url or --api-key.');
      process.exit(1);
    }
    setAntigravity();
    if (model) setAnthropicConfig({ model });
    return;
  }
  if (llamaServer) {
    setLlamaServer(llamaServer);
    if (model) setAnthropicConfig({ model });
    return;
  }
  if (Boolean(proxyUrl) !== Boolean(apiKey)) {
    console.error('Error: --proxy-url and --api-key must be provided together.');
    process.exit(1);
  }
  if (model || proxyUrl) {
    setAnthropicConfig({ model, baseURL: proxyUrl, apiKey });
  }
});

// Add commands
program
  .command('genres')
  .description('Generate hybrid genre names for composition')
  .option('-c, --classical <genres>', 'Comma-separated list of classical/traditional genres')
  .option('-m, --modern <genres>', 'Comma-separated list of modern genres')
  .option('-n, --count <number>', 'Number of hybrid genres to generate', '5')
  .action((options) => {
    const classicalGenres = parseGenreList(options.classical);
    const modernGenres = parseGenreList(options.modern);
    const count = parseInt(options.count || '5', 10);
    
    const hybridGenres = generateMultipleHybridGenres(classicalGenres, modernGenres, count);
    
    console.log('\nGenerated Hybrid Genres:\n');
    
    hybridGenres.forEach((genre, index) => {
      console.log(`${index + 1}. ${genre.name}`);
      console.log(`   ${genre.description}`);
    });
  });

addSc3Options(
  program
    .command('generate')
    .description('Generate ABC notation files using Claude')
    .option('-c, --count <number>', 'Number of compositions to generate', '1')
    .option('-g, --genre <value>', 'Music genre or hybrid genre (format: classical_x_modern)')
    .option('-s, --style <value>', 'Music style')
    .option('-C, --classical <genres>', 'Comma-separated list of classical/traditional genres for hybrid generation')
    .option('-M, --modern <genres>', 'Comma-separated list of modern genres for hybrid generation')
    .option('-o, --output <directory>', 'Output directory', config.get('outputDir'))
    .option('--system-prompt <file>', 'Path to a file containing a custom system prompt for Claude')
  .option('--user-prompt <file>', 'Path to a file containing a custom user prompt for Claude')
  .option('--creative-names', '[EXPERIMENTAL] Generate creative genre names instead of standard hybrid format (may produce unpredictable results)', false)
  .option('--solo', 'Include a musical solo section for the lead instrument')
  .option('--record-label <name>', 'Make it sound like it was released on the given record label')
  .option('--producer <name>', 'Make it sound as if it was produced by the provided record producer')
  .option('--instruments <list>', 'Comma-separated list of instruments the output ABC notations must include')
  .option('--soundfonts', '[EXPERIMENTAL] Use LLM to select custom soundfonts and generate per-composition TiMidity config')
  .option('--sequential', 'Generate foundation then use orchestrated enhancement loop (requires agents enabled)')
  .option('--max-iterations <n>', 'Max enhancement iterations for sequential mode', '10')
  .option('--no-object', 'Use text output mode instead of structured object mode (default: object mode)')
  .option('--stream-text', 'Use streaming mode for API calls (helps avoid timeout errors on large generations)')
  .option('--stems', 'Also split each MIDI into per-voice stems')
  .option('--interactive', 'Enable human-in-the-loop interactive mode for sequential enhancement')
  .option('--web', 'Launch browser HITM Studio console and route interactive gates through the web UI')
  .option('--web-port <port>', 'Port for --web HITM Studio console', '3333')
  .option('--instructions <text>', 'Hard compositional requirements applied throughout the entire generation pipeline (e.g. "use only grand piano and drums")')
  .option('--movements <n>', 'Compose a long-form work as N separate movement files, focusing the agentic loop on one movement at a time (requires agents enabled; incompatible with --soundfonts)')
  .option('--resume <processJson>', 'Continue a --movements run from its _process.json: finished movements load from their files, the unfinished one continues from its _partial.abc')
  .option('--refresh-research', 'Force-regenerate and overwrite cached genre research for this run instead of using the cache')
  .option('--temperature <n>', 'Sampling temperature (default: 0.9)', parseFloat)
  .option('--midi', 'Run abc2midi on generated ABC files (enabled by default)', true)
  .option('--no-midi', 'Skip abc2midi conversion')
  .option('--no-description', 'Skip generating the markdown description document')
  .option('--audio-critic', 'Run per-movement native-audio critique (always agy gemini-4-neon high effort) with Orchestrator-owned closed-loop revision')
  .option('--no-audio-critic', 'Disable Audio Critic even when AGENT_AUDIO_CRITIC=true')
  .option('--max-audio-revisions <n>', 'Max Orchestrator-approved audio-critic revision rounds per movement (default: 2)', '2')
).action(async (options) => {
    try {
      let genres = [];
      
      // If classical and modern genres are provided, generate hybrid genres
      if (options.classical || options.modern) {
        const classicalGenres = parseGenreList(options.classical);
        const modernGenres = parseGenreList(options.modern);
        const count = parseInt(options.count || '1', 10);
        
        // Generate enough hybrid genres for the requested composition count
        genres = generateMultipleHybridGenres(classicalGenres, modernGenres, count);
        
        console.log('\nGenerated Hybrid Genres for Composition:\n');
        genres.forEach((genre, index) => {
          console.log(`${index + 1}. ${genre.name}`);
        });
      } else if (options.genre) {
        // Use a single specified genre for all compositions
        for (let i = 0; i < parseInt(options.count || '1', 10); i++) {
          genres.push({ name: options.genre });
        }
      } else {
        // Generate a single random hybrid genre
        genres = generateMultipleHybridGenres([], [], parseInt(options.count || '1', 10));
        
        console.log('\nGenerated Random Hybrid Genres for Composition:\n');
        genres.forEach((genre, index) => {
          console.log(`${index + 1}. ${genre.name}`);
        });
      }
      
      // Load custom prompts if provided
      let customSystemPrompt = null;
      let customUserPrompt = null;
      
      if (options.systemPrompt) {
        try {
          customSystemPrompt = await fs.promises.readFile(options.systemPrompt, 'utf8');
          console.log(`Loaded custom system prompt from ${options.systemPrompt}`);
        } catch (error) {
          throw new Error(`Failed to load system prompt: ${error.message}`);
        }
      }
      
      if (options.userPrompt) {
        try {
          customUserPrompt = await fs.promises.readFile(options.userPrompt, 'utf8');
          console.log(`Loaded custom user prompt from ${options.userPrompt}`);
        } catch (error) {
          throw new Error(`Failed to load user prompt: ${error.message}`);
        }
      }
      
      // Generate ABC notation for each genre
      const allFiles = [];
      const runSc3 = isSc3WorkflowEnabled(options.sc3);
      let webConsole = null;
      if (options.web) {
        webConsole = await startConsoleServer({
          port: parseInt(options.webPort || '3333', 10),
          host: '127.0.0.1',
          rootDir: process.cwd(),
          watchDir: options.output || null,
          runHere: true,
        });
        console.log(`\n✦ MEDIOCRE HITM Studio live at ${webConsole.url} (gates routed to browser)\n`);
      }

      try {
      for (const genre of genres) {
        const genreOptions = {
          genre: genre.name,
          style: options.style || 'standard',
          count: 1, // Generate one composition per genre
          output: options.output,
          systemPrompt: customSystemPrompt,
          userPrompt: customUserPrompt,
          creativeNames: options.creativeNames === true, // Default to false unless explicitly specified
          solo: options.solo || false,
          recordLabel: options.recordLabel || '',
          producer: options.producer || '',
          instruments: options.instruments || '',
          soundfonts: options.soundfonts || false,
          skipSoundfonts: runSc3 && !options.soundfonts,
          sequentialMode: options.sequential || false,
          maxIterations: parseInt(options.maxIterations || '5', 10),
          objectMode: options.object !== false,
          useStreaming: options.streamText || false,
          interactive: options.interactive || Boolean(options.web),
          web: Boolean(options.web),
          instructions: options.instructions || '',
          movements: parseInt(options.movements || '1', 10),
          resume: options.resume,
          refreshResearch: options.refreshResearch || false,
          temperature: options.temperature,
          skipDescription: options.description === false,
          sc3: runSc3,
          sc3Options: runSc3 ? buildSc3Options(options) : null,
        };

        const files = await generateAbc(genreOptions);

        allFiles.push(...files);
      }

      if (options.midi !== false && allFiles.length > 0) {
        console.log('\n🎹 Running abc2midi on generated files...');
        for (const abcFile of allFiles) {
          try {
            const midiFiles = await convertToMidi({ input: abcFile, output: options.output });
            if (midiFiles.length > 0) {
              console.log(`  ✅ ${path.basename(abcFile)} → MIDI`);
              if (options.stems) {
                const stemResult = await extractMidiStems(abcFile);
                if (!stemResult.success) {
                  console.warn(`  ⚠️ Stem extraction failed: ${stemResult.error}`);
                }
              }
            }
          } catch (midiError) {
            console.warn(`  ⚠️ abc2midi failed for ${path.basename(abcFile)}: ${midiError.message}`);
          }
        }
      }

      const runAudioCritic = isAudioCriticEnabled(options.audioCritic);
      const maxAudioRevisions = parseInt(options.maxAudioRevisions ?? '2', 10);

      if (runAudioCritic && allFiles.length > 0) {
        const sc3Opts = runSc3 ? buildSc3Options(options) : {};
        if (runSc3 && options.web) sc3Opts.gateController = new WebGateController();
        for (let i = 0; i < allFiles.length; i++) {
          try {
            const reviewRes = await runPerMovementAudioCriticLoop({
              abcPath: allFiles[i],
              sc3Enabled: runSc3,
              sc3Options: sc3Opts,
              userInstructions: options.instructions || '',
              maxAudioRevisions,
              customSystemPrompt,
              objectMode: options.object !== false,
              outputDir: options.output || null,
            });
            if (reviewRes?.finalAbcPath) {
              allFiles[i] = reviewRes.finalAbcPath;
            }
          } catch (mvtErr) {
            console.warn(`⚠️  Per-movement SC3/Audio-Critic failed for ${path.basename(allFiles[i])} (${mvtErr.message}) — continuing with remaining movements.`);
          }
        }
      } else if (runSc3 && allFiles.length > 0) {
        const sc3Opts = buildSc3Options(options);
        if (options.web) sc3Opts.gateController = new WebGateController();
        await runSc3WorkflowForFiles(allFiles, sc3Opts);
      }

      console.log(`\nGenerated ${allFiles.length} composition(s) total`);
      } finally {
        if (webConsole) await webConsole.close();
      }
    } catch (error) {
      console.error('Error generating compositions:', error);
    }
  });

program
  .command('template')
  .description('Generate a structure file from a formal template for pipeline composition')
  .requiredOption('--form <type>', 'Form type: ritual, stack-overflow, source-transfer, accumulative')
  .option('--key <key>', 'Key signature (e.g. Dmin, Ddor, Am, K:none)', 'Ddor')
  .option('--meter <meter>', 'Time signature (e.g. 7/8, 5/4, 11/8)', '7/8')
  .option('--note-len <len>', 'Base note length (e.g. 1/8, 1/16)', '1/8')
  .option('--tempo <bpm>', 'Tempo in BPM', '152')
  .option('--bars <n>', 'Total bar count', '64')
  .option('--voices <preset>', 'Voice preset: medieval, orchestral, electronic, chamber, industrial, baroque', 'orchestral')
  .option('--drumarc <arc>', 'Drum timbral arc: exploration, sparse-to-dense, skin-metal-wood, decay', 'exploration')
  .option('--exit-strategy <type>', 'Exit strategy for accumulative form: reverse, selective, collapse', 'reverse')
  .option('--entry-interval <n>', 'Bars between voice entries (accumulative form)', '8')
  .option('--source-a <desc>', 'Source A description (source-transfer form)')
  .option('--source-b <desc>', 'Source B description (source-transfer form)')
  .option('--push-bars <n>', 'Push phase bars (stack-overflow form)', '32')
  .option('--pneuma <preset>', 'Pneuma temporal humanization: none, subtle, organic, drunk, ritual, mechanical', 'organic')
  .option('--instruments <list>', 'Comma-separated list of instruments (e.g. "violin,cello,church organ,warm pad")')
  .option('--enhanced', 'Enable abc2midi-llm fork directives (ENSEMBLE, SPATIAL, ARTICULATE, TRANSFORM). Requires --abc2midi pointed at the fork.')
  .option('-o, --output <directory>', 'Output directory', config.get('outputDir'))
  .option('--filename <name>', 'Output filename')
  .action(async (options) => {
    try {
      await generateTemplate(options);
    } catch (error) {
      console.error('Error generating template:', error);
    }
  });

addSc3Options(
  program
    .command('compose <template>')
    .description('Fill a template structure file with LLM-generated content')
    .option('--dry-run', 'Parse template and show slots without generating')
    .option('--slot <n>', 'Fill only slot N (for testing)')
    .option('--skip-validation', 'Skip abc2midi validation')
    .option('--max-tokens <n>', 'Max tokens per LLM call (default: 4000)', parseInt)
    .option('--temperature <n>', 'Sampling temperature (default: 0.7)', parseFloat)
    .option('-o, --output <file>', 'Output filename (default: <template>-composed.abc)')
).action(async (templatePath, options) => {
    try {
      const outPath = await compose(templatePath, {
        dryRun: options.dryRun,
        slotNumber: options.slot ?? null,
        output: options.output,
        skipValidation: options.skipValidation,
        maxTokens: options.maxTokens ?? 4000,
        temperature: options.temperature ?? 0.7,
      });
      if (!options.dryRun && outPath && isSc3WorkflowEnabled(options.sc3)) {
        await runSc3WorkflowForFiles([outPath], buildSc3Options(options));
      }
    } catch (error) {
      console.error('Error composing:', error);
    }
  });

program
  .command('mirror <file>')
  .description('Resolve %%MIRROR directives in an ABC file (splice material from other compositions)')
  .option('-o, --output <file>', 'Output filename (default: overwrite in place)')
  .action(async (filePath, options) => {
    try {
      const { operations, errors } = await resolveMirrorFile(filePath, options.output);
      if (operations === 0) {
        console.log('No %%MIRROR directives found.');
      } else {
        console.log(`✓ Resolved ${operations} MIRROR directive(s) → ${options.output || filePath}`);
      }
      if (errors.length > 0) {
        errors.forEach(e => console.warn(`  ⚠️ ${e}`));
      }
    } catch (error) {
      console.error('Error resolving mirrors:', error);
    }
  });

addSc3Options(
  program
    .command('evolve <abc-file>')
    .description('Evolutionary selection: render N variations with different seeds, score segments via QA, assemble the best. Requires abc2midi-llm fork with -seed support.')
    .option('-n, --renders <n>', 'Number of seed variations to render', '20')
    .option('--segment-bars <n>', 'Bars per evaluation segment', '8')
    .option('--top <n>', 'Show top N results in output', '5')
    .option('--keep-renders', 'Keep individual render MIDI and ABC files')
    .option('--skip-qa', 'Skip LLM scoring — use content density as proxy (fast)')
    .option('-o, --output <file>', 'Output filename for evolved ABC')
).action(async (abcFile, options) => {
    try {
      const evoResult = await evolve(abcFile, {
        renders: parseInt(options.renders),
        segmentBars: parseInt(options.segmentBars),
        topN: parseInt(options.top),
        keepRenders: options.keepRenders,
        skipQa: options.skipQa,
        output: options.output,
      });
      if (evoResult?.evolvedPath && isSc3WorkflowEnabled(options.sc3)) {
        await runSc3WorkflowForFiles([evoResult.evolvedPath], buildSc3Options(options));
      }
    } catch (error) {
      console.error('Error in evolution:', error);
    }
  });


program
  .command('generate-mxml')
  .description('Generate MusicXML notation files using Claude Sonnet 4.5')
  .option('-c, --count <number>', 'Number of compositions to generate', '1')
  .option('-g, --genre <value>', 'Music genre or hybrid genre (format: classical_x_modern)')
  .option('-s, --style <value>', 'Music style')
  .option('-C, --classical <genres>', 'Comma-separated list of classical/traditional genres for hybrid generation')
  .option('-M, --modern <genres>', 'Comma-separated list of modern genres for hybrid generation')
  .option('-o, --output <directory>', 'Output directory', config.get('outputDir'))
  .option('--system-prompt <file>', 'Path to a file containing a custom system prompt for Claude')
  .option('--user-prompt <file>', 'Path to a file containing a custom user prompt for Claude')
  .option('--creative-names', '[EXPERIMENTAL] Generate creative genre names instead of standard hybrid format (may produce unpredictable results)', false)
  .option('--solo', 'Include a musical solo section for the lead instrument')
  .option('--record-label <name>', 'Make it sound like it was released on the given record label')
  .option('--producer <name>', 'Make it sound as if it was produced by the provided record producer')
  .option('--instruments <list>', 'Comma-separated list of instruments the output MusicXML must include')
  .option('--sequential', 'Use sequential LLM expansion to create longer, more developed compositions through chained modifications')
  .option('--stream-text', 'Use streaming mode for API calls (helps avoid timeout errors on large generations)')
  .action(async (options) => {
    try {
      let genres = [];

      // If classical and modern genres are provided, generate hybrid genres
      if (options.classical || options.modern) {
        const classicalGenres = parseGenreList(options.classical);
        const modernGenres = parseGenreList(options.modern);
        const count = parseInt(options.count || '1', 10);

        // Generate enough hybrid genres for the requested composition count
        genres = generateMultipleHybridGenres(classicalGenres, modernGenres, count);

        console.log('\nGenerated Hybrid Genres for Composition:\n');
        genres.forEach((genre, index) => {
          console.log(`${index + 1}. ${genre.name}`);
        });
      } else if (options.genre) {
        // Use a single specified genre for all compositions
        for (let i = 0; i < parseInt(options.count || '1', 10); i++) {
          genres.push({ name: options.genre });
        }
      } else {
        // Generate a single random hybrid genre
        genres = generateMultipleHybridGenres([], [], parseInt(options.count || '1', 10));

        console.log('\nGenerated Random Hybrid Genres for Composition:\n');
        genres.forEach((genre, index) => {
          console.log(`${index + 1}. ${genre.name}`);
        });
      }

      // Load custom prompts if provided
      let customSystemPrompt = null;
      let customUserPrompt = null;

      if (options.systemPrompt) {
        try {
          customSystemPrompt = await fs.promises.readFile(options.systemPrompt, 'utf8');
          console.log(`Loaded custom system prompt from ${options.systemPrompt}`);
        } catch (error) {
          throw new Error(`Failed to load system prompt: ${error.message}`);
        }
      }

      if (options.userPrompt) {
        try {
          customUserPrompt = await fs.promises.readFile(options.userPrompt, 'utf8');
          console.log(`Loaded custom user prompt from ${options.userPrompt}`);
        } catch (error) {
          throw new Error(`Failed to load user prompt: ${error.message}`);
        }
      }

      // Generate MusicXML notation for each genre
      const allFiles = [];

      for (const genre of genres) {
        const genreOptions = {
          genre: genre.name,
          style: options.style || 'standard',
          count: 1, // Generate one composition per genre
          output: options.output,
          systemPrompt: customSystemPrompt,
          userPrompt: customUserPrompt,
          creativeNames: options.creativeNames === true,
          solo: options.solo || false,
          recordLabel: options.recordLabel || '',
          producer: options.producer || '',
          instruments: options.instruments || '',
          sequentialMode: options.sequential || false,
          useStreaming: options.streamText || false
        };

        const files = await generateMxml(genreOptions);

        // If sequential mode is enabled, let the LLM decide when the composition is complete
        if (options.sequential && files.length > 0) {
          await runMxmlSequentialExpansion(files, {
            solo: options.solo || false,
            recordLabel: options.recordLabel || '',
            producer: options.producer || '',
            instruments: options.instruments || '',
            useStreaming: options.streamText || false
          });
        }

        allFiles.push(...files);
      }

      console.log(`\nGenerated ${allFiles.length} MusicXML composition(s) total`);
    } catch (error) {
      console.error('Error generating MusicXML compositions:', error);
    }
  });

program
  .command('convert')
  .description('Convert ABC files to MIDI, PDF, and WAV')
  .option('-i, --input <file>', 'Input ABC file')
  .option('-d, --directory <directory>', 'Input directory with ABC files')
  .option('-o, --output <directory>', 'Output directory', config.get('outputDir'))
  .option('--to <format>', 'Target format (midi, pdf, wav, all)', 'all')
  .action(async (options) => {
    try {
      if (options.to === 'midi' || options.to === 'all') {
        const files = await convertToMidi(options);
        console.log(`Converted ${files.length} file(s) to MIDI`);
      }
      if (options.to === 'pdf' || options.to === 'all') {
        const files = await convertToPdf(options);
        console.log(`Converted ${files.length} file(s) to PDF`);
      }
      if (options.to === 'wav' || options.to === 'all') {
        const files = await convertToWav(options);
        console.log(`Converted ${files.length} file(s) to WAV`);
      }
    } catch (error) {
      console.error('Error converting files:', error);
    }
  });

program
  .command('process')
  .description('Apply audio effects to WAV files')
  .option('-i, --input <file>', 'Input WAV file')
  .option('-d, --directory <directory>', 'Input directory with WAV files')
  .option('-o, --output <directory>', 'Output directory', config.get('outputDir'))
  .option('-e, --effect <effect>', 'Effect to apply (reverb, delay, distortion, all)', 'all')
  .action(async (options) => {
    try {
      const files = await processEffects(options);
      console.log(`Processed ${files.length} file(s) with effects`);
    } catch (error) {
      console.error('Error processing audio effects:', error);
    }
  });

const datasetCmd = program
  .command('dataset')
  .description('ML dataset operations (build, validate, info)');

datasetCmd
  .command('build')
  .description('Build ML-ready JSONL dataset from composition corpus')
  .option('-i, --input <directory>', 'Input directory with compositions', config.get('outputDir'))
  .option('-o, --output <directory>', 'Output directory for dataset', 'dataset')
  .option('-q, --quality <score>', 'Minimum QA score threshold (0-10)', '0')
  .option('--tier <tier>', 'Filter by quality tier: gold, silver, bronze')
  .option('--tasks <types>', 'Task types (comma-separated): genre_generation,description_to_music,music_to_description,parameter_generation,continuation')
  .option('--variants <n>', 'Instruction variants per task type', '1')
  .option('--no-deduplicate', 'Skip deduplication')
  .option('--train-ratio <ratio>', 'Train split ratio', '0.9')
  .option('--val-ratio <ratio>', 'Validation split ratio', '0.05')
  .option('--test-ratio <ratio>', 'Test split ratio', '0.05')
  .option('--version <version>', 'Dataset version string', '1.0.0')
  .option('--no-card', 'Skip dataset card generation')
  .option('--dry-run', 'Preview without writing files')
  .option('--max-samples <n>', 'Limit total compositions processed')
  .option('--stage <stage>', 'Prefer stage: final, modified, combined, score1')
  .option('--seed <n>', 'Random seed for splits', '42')
  .action(async (options) => {
    try {
      await buildDatasetML(options);
    } catch (error) {
      console.error('Error building dataset:', error.message);
      process.exit(1);
    }
  });

datasetCmd
  .command('validate')
  .description('Validate existing JSONL dataset for schema compliance')
  .argument('[path]', 'Dataset directory', 'dataset')
  .action(async (datasetPath) => {
    try {
      await validateDatasetCommand({ path: datasetPath });
    } catch (error) {
      console.error('Error validating dataset:', error.message);
      process.exit(1);
    }
  });

datasetCmd
  .command('info')
  .description('Display dataset statistics')
  .argument('[path]', 'Dataset directory', 'dataset')
  .action(async (datasetPath) => {
    try {
      await datasetInfoCommand({ path: datasetPath });
    } catch (error) {
      console.error('Error reading dataset info:', error.message);
      process.exit(1);
    }
  });

// Add dataset management commands
program
  .command('list')
  .description('List and sort compositions in the output directory')
  .option('-s, --sort <method>', 'Sort method (age, length, title)', 'age')
  .option('-g, --genre <genre>', 'Filter by genre')
  .option('-d, --directory <directory>', 'Directory to search in', config.get('outputDir'))
  .option('-l, --limit <number>', 'Limit the number of results')
  .action(async (options) => {
    try {
      await listCompositions(options);
    } catch (error) {
      console.error('Error listing compositions:', error);
    }
  });

program
  .command('info')
  .description('Display detailed information about a composition')
  .argument('<abcFile>', 'Direct file path to ABC notation file')
  .option('--show-full-analysis', 'Display the full composition analysis')
  .action(async (abcFile, options) => {
    try {
      displayCompositionInfo({ ...options, abcFile });
    } catch (error) {
      console.error('Error displaying composition info:', error);
    }
  });

addSc3Options(
  program
    .command('more-like-this')
    .description('Generate more compositions similar to the specified one')
    .argument('<abcFile>', 'Direct file path to ABC notation file to use as reference')
    .option('-c, --count <number>', 'Number of compositions to generate', '1')
    .option('-s, --style <value>', 'Music style to apply')
    .option('--creative-names', '[EXPERIMENTAL] Generate creative genre names instead of standard hybrid format (may produce unpredictable results)', false)
    .option('--solo', 'Include a musical solo section for the lead instrument')
    .option('--record-label <name>', 'Make it sound like it was released on the given record label')
    .option('--producer <name>', 'Make it sound as if it was produced by the provided record producer')
    .option('--instruments <list>', 'Comma-separated list of instruments the output ABC notations must include')
).action(async (abcFile, options) => {
    try {
      const newFiles = await createMoreLikeThis({ ...options, abcFile });
      if (Array.isArray(newFiles) && newFiles.length > 0 && isSc3WorkflowEnabled(options.sc3)) {
        await runSc3WorkflowForFiles(newFiles, buildSc3Options(options));
      }
    } catch (error) {
      console.error('Error generating similar compositions:', error);
    }
  });

addSc3Options(
  program
    .command('modify')
    .description('Modify an existing composition according to instructions')
    .argument('<abcFile>', 'Direct file path to ABC notation file to modify')
    .option('-i, --instructions <text>', 'Instructions for modifying the composition')
    .option('-f, --instructions-file <file>', 'File containing instructions for modifying the composition')
    .option('-o, --output <directory>', 'Output directory for the modified composition')
    .option('--solo', 'Include a musical solo section for the lead instrument')
    .option('--record-label <name>', 'Make it sound like it was released on the given record label')
    .option('--producer <name>', 'Make it sound as if it was produced by the provided record producer')
    .option('--instruments <list>', 'Comma-separated list of instruments the output ABC notations must include')
    .option('--stream-text', 'Use streaming mode for API calls (helps avoid timeout errors on large generations)')
    .option('--stems', 'Also split each MIDI into per-voice stems')
    .option('--sequential', 'Enable sequential mode: validates with abc2midi and auto-fixes issues')
    .option('--midi', 'Run abc2midi on successful output (default: true)', true)
    .option('--no-midi', 'Skip abc2midi conversion')
).action(async (abcFile, options) => {
    try {
      let instructions = options.instructions;

      // If instructions file is provided, read from it
      if (options.instructionsFile && !instructions) {
        try {
          instructions = await fs.promises.readFile(options.instructionsFile, 'utf8');
          console.log(`Loaded modification instructions from ${options.instructionsFile}`);
        } catch (error) {
          throw new Error(`Failed to load instructions file: ${error.message}`);
        }
      }

      if (!instructions) {
        throw new Error('Instructions are required. Use --instructions or --instructions-file.');
      }

      let finalModifiedFile = await modifyComposition({
        ...options,
        abcFile,
        instructions,
        useStreaming: options.streamText || false
      });

      // If sequential mode is enabled, validate with abc2midi and auto-fix
      if (options.sequential && finalModifiedFile) {
        finalModifiedFile = (await runModifyValidationLoop(finalModifiedFile, options)) || finalModifiedFile;
      }

      if (options.midi && finalModifiedFile) {
        const midiFile = finalModifiedFile.replace(/\.abc$/, '.mid');
        try {
          await execa(getAbc2midiBinary(), [finalModifiedFile, '-o', midiFile]);
          console.log(`🎵 MIDI generated: ${midiFile}`);
          if (options.stems) {
            const stemResult = await extractMidiStems(finalModifiedFile);
            if (!stemResult.success) {
              console.warn(`  ⚠️ Stem extraction failed: ${stemResult.error}`);
            }
          }
        } catch (midiError) {
          console.warn(`⚠️ abc2midi conversion failed: ${midiError.message}`);
        }
      }

      if (finalModifiedFile && isSc3WorkflowEnabled(options.sc3)) {
        await runSc3WorkflowForFiles([finalModifiedFile], buildSc3Options(options));
      }
    } catch (error) {
      console.error('Error modifying composition:', error);
    }
  });

addSc3Options(
  program
    .command('enhance')
    .description('Enhance a composition using orchestrated post-processing (ornamentation + MIDI expression)')
    .argument('<abcFile>', 'Direct file path to ABC notation file to enhance')
    .option('-o, --output <file>', 'Output path for enhanced composition (default: <input>-enhanced.abc)')
    .option('--max-iterations <number>', 'Maximum orchestration iterations', '10')
    .option('--interactive', 'Enable human-in-the-loop interactive mode')
    .option('--web', 'Route HITM gates through the browser Studio console')
    .option('--web-port <port>', 'Port for --web HITM Studio console', '3333')
    .option('--audio-critic', 'Run per-movement native-audio critique (always agy gemini-4-neon high effort) with Orchestrator-owned closed-loop revision')
    .option('--no-audio-critic', 'Disable Audio Critic even when AGENT_AUDIO_CRITIC=true')
    .option('--max-audio-revisions <n>', 'Max Orchestrator-approved audio-critic revision rounds (default: 2)', '2')
).action(async (abcFile, options) => {
    let webConsole = null;
    try {
      if (options.web) {
        webConsole = await startConsoleServer({
          port: parseInt(options.webPort || '3333', 10),
          host: '127.0.0.1',
          rootDir: process.cwd(),
          watchDir: path.dirname(path.resolve(abcFile)),
          runHere: true,
        });
        console.log(`\n✦ MEDIOCRE HITM Studio live at ${webConsole.url} (gates routed to browser)\n`);
      }
      const enhRes = await enhanceComposition({
        input: abcFile,
        output: options.output,
        maxIterations: parseInt(options.maxIterations, 10),
        interactive: options.interactive || Boolean(options.web),
        web: Boolean(options.web),
      });
      const runSc3 = isSc3WorkflowEnabled(options.sc3);
      const runAudioCritic = isAudioCriticEnabled(options.audioCritic);
      if (enhRes?.outputPath && runAudioCritic) {
        const sc3Opts = runSc3 ? buildSc3Options(options) : {};
        if (runSc3 && options.web) sc3Opts.gateController = new WebGateController();
        await runPerMovementAudioCriticLoop({
          abcPath: enhRes.outputPath,
          sc3Enabled: runSc3,
          sc3Options: sc3Opts,
          maxAudioRevisions: parseInt(options.maxAudioRevisions ?? '2', 10),
        });
      } else if (enhRes?.outputPath && runSc3) {
        const sc3Opts = buildSc3Options(options);
        if (options.web) sc3Opts.gateController = new WebGateController();
        await runSc3WorkflowForFiles([enhRes.outputPath], sc3Opts);
      }
    } catch (error) {
      console.error('Error enhancing composition:', error);
    } finally {
      if (webConsole) await webConsole.close();
    }
  });

program
  .command('complain')
  .description('Yell at the orchestrator about a prior session and force it to fix the problem')
  .argument('<sessionFile>', 'Path to _session.json from a prior run')
  .argument('<complaint>', 'Your complaint about what the orchestrator got wrong')
  .option('--max-iterations <number>', 'Maximum revision iterations', '5')
  .option('-o, --output <file>', 'Override output path for revision file')
  .option('--audio-critic', 'Run per-movement native-audio critique (always agy gemini-4-neon high effort) with Orchestrator-owned closed-loop revision')
  .option('--no-audio-critic', 'Disable Audio Critic even when AGENT_AUDIO_CRITIC=true')
  .option('--max-audio-revisions <n>', 'Max Orchestrator-approved audio-critic revision rounds (default: 2)', '2')
  .action(async (sessionFile, complaint, options) => {
    try {
      const complainRes = await complainCommand({
        sessionFile,
        complaint,
        maxIterations: parseInt(options.maxIterations, 10),
        output: options.output,
      });
      if (complainRes?.revisionPath && isAudioCriticEnabled(options.audioCritic)) {
        await runPerMovementAudioCriticLoop({
          abcPath: complainRes.revisionPath,
          sc3Enabled: false,
          userInstructions: complaint,
          maxAudioRevisions: parseInt(options.maxAudioRevisions ?? '2', 10),
        });
      }
    } catch (error) {
      console.error('Error running complaint:', error);
    }
  });

program
  .command('critic')
  .description('Listen to rendered audio (or .abc/.mid) with native audio modality — always runs via agy (gemini-4-neon, high effort) regardless of global provider flags')
  .argument('<input>', 'Path to audio file (.wav/.mp3/.flac/.ogg/.m4a), .abc score, or .mid file')
  .option('--abc <file>', 'Optional companion ABC score for score-vs-audio discrepancy auditing')
  .option('-g, --genre <text>', 'Optional genre / fusion description (auto-detected from companion files if omitted)')
  .option('--brief <text>', 'Optional creative brief / user instructions to judge the audio against')
  .option('--chunk-sec <seconds>', 'Max audio chunk length in seconds for agy read_file ingestion (default: 240)', '240')
  .option('--render-midi', 'When given an .abc file, force fast MIDI/SoundFont audition render instead of using sibling SC3 WAV', false)
  .option('-o, --output <dir>', 'Output directory for <stem>_critic.json and <stem>_critic.md (default: input directory)')
  .option('--no-save', 'Print critique without saving _critic.json / _critic.md files')
  .option('--json', 'Output raw machine-readable JSON only', false)
  .action(async (input, options) => {
    try {
      await criticCommand(input, {
        abc: options.abc || null,
        genre: options.genre || '',
        brief: options.brief || '',
        chunkSec: parseInt(options.chunkSec || '240', 10),
        forceMidiRender: Boolean(options.renderMidi),
        output: options.output || null,
        save: options.save !== false,
        json: Boolean(options.json),
      });
    } catch (error) {
      console.error('Error running audio critic:', error.message || error);
      process.exit(1);
    }
  });

addSc3Options(
  program
    .command('score-timeline')
    .description('Compose a time-locked score directly from a timeline.json, choreography.v1.1.json, or spotting-sheet.json')
    .argument('<timelineFile>', 'Path to timeline.json, choreography.v1.1.json, or spotting-sheet.json')
  .option('-g, --genre <value>', 'Music genre or hybrid genre (format: classical_x_modern)')
  .option('-C, --classical <genre>', 'Classical/traditional genre component')
  .option('-M, --modern <genre>', 'Modern genre component')
  .option('-s, --style <value>', 'Style descriptor', 'cinematic')
  .option('--instruments <list>', 'Comma-separated required instruments')
  .option('--title <title>', 'Override score title')
  .option('--profile <profile>', 'Scoring profile: underscore (narration-aware) or concert (auto-detected if omitted)')
  .option('--mode <mode>', 'Output mode: continuous (default, one connected segmented ABC) or per-cue')
  .option('--spotting-only', 'Generate spotting-sheet.json and spotting-sheet.md without composing music yet', false)
  .option('--ai-spot', 'Use LLM spotting planner to group scenes into dramatic cues and tacet spans', false)
  .option('--include-bonus', 'Include optional bonus section from timeline.json', false)
  .option('--bpm <number>', 'Preferred default BPM for deterministic bar-grid solving')
  .option('--cues <list>', 'Comma-separated cue numbers or IDs to score/re-roll in per-cue mode (e.g. 1,4,5)')
  .option('--brief <file>', 'Path to markdown/text file with musical brief, motifs, or harmonic locks')
  .option('--instructions <text>', 'Inline musical brief / hard compositional constraints')
  .option('--max-iterations <n>', 'Max QA/orchestrator iterations over the score (0 = foundation only)', '1')
  .option('--resume', 'Resume an interrupted continuous score from its _partial.abc checkpoint', false)
  .option('--no-object', 'Use text output mode instead of structured object mode')
  .option('--no-midi', 'Skip abc2midi conversion')
  .option('--render-wav', 'Opt-in: render MIDI to WAV after ABC/MIDI completes (off by default)', false)
  .option('--soundfont <sf2>', 'Optional specific .sf2 soundfont file when --render-wav is passed')
  .option('-o, --output <directory>', 'Output directory', './output/scored-timeline')
).action(async (timelineFile, options) => {
    try {
      const tlResult = await scoreTimeline({
        source: timelineFile,
        genre: options.genre,
        classical: options.classical,
        modern: options.modern,
        style: options.style,
        instruments: options.instruments,
        title: options.title,
        profile: options.profile,
        mode: options.mode,
        spottingOnly: options.spottingOnly,
        aiSpot: options.aiSpot,
        includeBonus: options.includeBonus,
        defaultBpm: options.bpm ? Number(options.bpm) : undefined,
        cues: options.cues,
        briefFile: options.brief,
        instructions: options.instructions,
        maxIterations: parseInt(options.maxIterations, 10),
        resume: options.resume,
        objectMode: options.object !== false,
        midi: options.midi !== false,
        renderWav: options.renderWav,
        soundfont: options.soundfont,
        output: options.output,
      });
      if (!options.spottingOnly && isSc3WorkflowEnabled(options.sc3)) {
        const tlAbcs = [];
        if (tlResult?.abcPath) tlAbcs.push(tlResult.abcPath);
        for (const cue of tlResult?.manifest?.cues || []) {
          if (cue.abcPath && !tlAbcs.includes(cue.abcPath)) tlAbcs.push(cue.abcPath);
        }
        if (tlAbcs.length > 0) {
          await runSc3WorkflowForFiles(tlAbcs, buildSc3Options(options));
        }
      }
    } catch (error) {
      console.error('Error scoring timeline:', error.message);
      process.exit(1);
    }
  });

program
  .command('sc3')
  .description('Generate real-time SuperCollider (.scd) patch and silent/audible WAV capture script (.sh) from an ABC file via abc2midi-llm')
  .argument('<abcFile>', 'Path to ABC notation file')
  .option('-o, --output <dir>', 'Output directory for .scd, .sh, and TSV/meta files (default: ABC directory)')
  .option('--manifest <path>', 'Path to centralized studio sample manifest (master_studio_manifest.scd)')
  .option('--mode <mode>', 'Default capture/playback mode embedded in .sh: nrt (default), silent, or play', 'nrt')
  .option('--nrt', 'Render WAVs via offline scsynth -N NRT (default unless --mode play, --mode silent, or --realtime)', true)
  .option('--no-nrt', 'Disable offline NRT rendering and use real-time Supernova + JACK2 capture')
  .option('--realtime', 'Force real-time Supernova + JACK2 capture instead of default offline NRT', false)
  .option('--agent', 'Use AI SC3 mix & Section 6 designer agent (requires LLM provider)')
  .option('--deterministic', 'Force fast deterministic SC3 mix mapping without LLM calls', false)
  .option('--seed <n>', 'Optional reproducible random seed passed to abc2midi-llm (-seed)')
  .option('--render', 'Immediately execute the generated .sh script to produce 32-bit float/48kHz WAV outputs', false)
  .option('--stereo-only', 'When --render is set, capture only the 32-bit float/48kHz stereo WAV (skip multitrack)', false)
  .option('--live-only', 'When --render is set, play live through speakers without writing WAV files', false)
  .option('--start <sec>', 'Start offset in seconds when --render is set')
  .option('--end <sec>', 'End offset in seconds when --render is set')
  .option('--elevenlabs <mode>', 'Unified ElevenLabs asset mode: auto (default when key present), import, tts, music, sfx, all, or off', 'auto')
  .option('--no-elevenlabs', 'Disable ElevenLabs vocal/foley generation even when an API key is present')
  .option('--voice-cast <path>', 'Path to custom ElevenLabs voice-cast-registry JSON')
  .option('--mob-stacks', 'Opt-in 4-voice Haas stereo crowd stacking for mob/chorus TTS cues', false)
  .option('--sfx-variants <n>', 'Round-robin variants per /v1/sound-generation foley bank (default: 1)', '1')
  .option('--el-concurrency <n>', 'Max parallel ElevenLabs API workers (default: 3)', '3')
  .option('--elevenlabs-strict', 'Fail hard instead of falling back cleanly when an ElevenLabs call fails', false)
  .option('--audio-critic', 'Run per-movement native-audio critique (always agy gemini-4-neon high effort) with Orchestrator-owned closed-loop revision')
  .option('--no-audio-critic', 'Disable Audio Critic even when AGENT_AUDIO_CRITIC=true')
  .option('--max-audio-revisions <n>', 'Max Orchestrator-approved audio-critic revision rounds (default: 2)', '2')
  .action(async (abcFile, options) => {
    try {
      const explicitMode = options.mode === 'play' ? 'play' : options.mode === 'silent' ? 'silent' : 'nrt';
      const sc3Opts = {
        output: options.output,
        manifest: options.manifest,
        mode: explicitMode === 'play' ? 'play' : 'silent',
        nrt: options.nrt !== false && !options.realtime && explicitMode !== 'silent' && explicitMode !== 'play',
        realtime: Boolean(options.realtime) || explicitMode === 'silent',
        useAgent: options.agent ? true : undefined,
        deterministic: Boolean(options.deterministic),
        seed: options.seed !== undefined ? parseInt(options.seed, 10) : undefined,
        render: Boolean(options.render),
        stereoOnly: Boolean(options.stereoOnly),
        liveOnly: Boolean(options.liveOnly),
        start: options.start,
        end: options.end,
        elevenLabsMode: options.elevenlabs === false ? 'off' : String(options.elevenlabs || 'auto'),
        voiceCastPath: options.voiceCast,
        enableMobStacks: Boolean(options.mobStacks),
        sfxVariants: parseInt(options.sfxVariants || '1', 10),
        elConcurrency: parseInt(options.elConcurrency || '3', 10),
        elevenLabsStrict: Boolean(options.elevenlabsStrict),
      };
      if (isAudioCriticEnabled(options.audioCritic)) {
        await runPerMovementAudioCriticLoop({
          abcPath: abcFile,
          sc3Enabled: true,
          sc3Options: sc3Opts,
          maxAudioRevisions: parseInt(options.maxAudioRevisions ?? '2', 10),
          outputDir: options.output || null,
        });
      } else {
        await generateSc3ForFile(abcFile, sc3Opts);
      }
    } catch (error) {
      console.error('Error generating SuperCollider patch:', error.message || error);
      process.exit(1);
    }
  });

program
  .command('plugin')
  .description('List or compile bespoke SynthDefs / FX chains from <stem>_bespoke_manifest.json into native C++ VST3 + CLAP + Standalone plugins')
  .argument('<manifestFile>', 'Path to <stem>_bespoke_manifest.json')
  .option('-l, --list', 'List all bespoke synth & FX candidates in the manifest', false)
  .option('-d, --def <defName...>', 'One or more SynthDef names (or slugs) to compile into VST3/CLAP')
  .option('--all', 'Compile every supported bespoke SynthDef & FX chain in the manifest', false)
  .option('--install', 'Install compiled .vst3 into ~/.vst3/ and .clap into ~/.clap/ for REAPER/DAWs', false)
  .option('--no-build', 'Only prepare plugin export specs without running CMake/C++ build')
  .option('--build-dir <dir>', 'Custom CMake build directory')
  .option('--exports-dir <dir>', 'Custom export staging directory (defaults to <build-dir>/exports)')
  .option('--samples-root <dir>', 'Optional studio_samples root directory for hybrid sample+DSP voices')
  .action(async (manifestFile, options) => {
    try {
      const { execFileSync } = await import('child_process');
      const { fileURLToPath } = await import('url');
      const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'plugins', 'build-from-manifest.mjs');
      const args = [script, '--manifest', manifestFile];
      if (options.list) args.push('--list');
      if (options.all) args.push('--all');
      if (options.install) args.push('--install');
      if (options.build === false) args.push('--no-build');
      if (options.buildDir) args.push('--build-dir', options.buildDir);
      if (options.exportsDir) args.push('--exports-dir', options.exportsDir);
      if (options.samplesRoot) args.push('--samples-root', options.samplesRoot);
      for (const d of options.def || []) args.push('--def', d);
      execFileSync(process.execPath, args, { stdio: 'inherit' });
    } catch (error) {
      console.error('Error building bespoke plugin:', error.message || error);
      process.exit(1);
    }
  });

program
  .command('timidity-config')
  .description('Generate TiMidity config for an existing ABC file')
  .argument('<abcFile>', 'Path to ABC notation file')
  .option('-g, --genre <name>', 'Genre name (e.g., "baroque_x_synthwave")')
  .option('-c, --classical-genre <name>', 'Classical genre component')
  .option('-m, --modern-genre <name>', 'Modern genre component')
  .option('-o, --output <dir>', 'Output directory for config file')
  .action(async (abcFile, options) => {
    try {
      await generateTimidityConfig(abcFile, {
        genre: options.genre,
        classicalGenre: options.classicalGenre,
        modernGenre: options.modernGenre,
        output: options.output,
      });
    } catch (error) {
      console.error('Error generating TiMidity config:', error);
      process.exit(1);
    }
  });

program
  .command('modify-mxml')
  .description('Modify an existing MusicXML composition according to instructions')
  .argument('<mxmlFile>', 'Direct file path to MusicXML notation file to modify')
  .option('-i, --instructions <text>', 'Instructions for modifying the composition')
  .option('-f, --instructions-file <file>', 'File containing instructions for modifying the composition')
  .option('-o, --output <directory>', 'Output directory for the modified composition')
  .option('--solo', 'Include a musical solo section for the lead instrument')
  .option('--record-label <name>', 'Make it sound like it was released on the given record label')
  .option('--producer <name>', 'Make it sound as if it was produced by the provided record producer')
  .option('--instruments <list>', 'Comma-separated list of instruments the output MusicXML must include')
  .option('--stream-text', 'Use streaming mode for API calls (helps avoid timeout errors on large generations)')
  .action(async (mxmlFile, options) => {
    try {
      let instructions = options.instructions;

      // If instructions file is provided, read from it
      if (options.instructionsFile && !instructions) {
        try {
          instructions = await fs.promises.readFile(options.instructionsFile, 'utf8');
          console.log(`Loaded modification instructions from ${options.instructionsFile}`);
        } catch (error) {
          throw new Error(`Failed to load instructions file: ${error.message}`);
        }
      }

      if (!instructions) {
        throw new Error('Instructions are required. Use --instructions or --instructions-file.');
      }

      const modifiedFile = await modifyMxmlComposition({
        ...options,
        mxmlFile,
        instructions,
        useStreaming: options.streamText || false
      });

      console.log(`Modified MusicXML composition saved to: ${modifiedFile}`);
    } catch (error) {
      console.error('Error modifying MusicXML composition:', error);
    }
  });

program
  .command('browse')
  .description('Launch interactive browser for the music dataset')
  .option('-d, --directory <directory>', 'Directory to browse', config.get('outputDir'))
  .action(async (options) => {
    try {
      console.log('Launching interactive browser...');
      await createDatasetBrowser(options);
    } catch (error) {
      console.error('Error in interactive browser:', error);
    }
  });

addSc3Options(
  program
    .command('combine')
    .description('Find short compositions and combine them into new pieces')
  .option('-l, --duration-limit <seconds>', 'Maximum duration in seconds for pieces to combine', '60')
  .option('-f, --date-from <date>', 'Filter pieces created after this date (ISO format)')
  .option('-t, --date-to <date>', 'Filter pieces created before this date (ISO format)')
  .option('-g, --genres <genres>', 'Comma-separated list of genres to include')
  .option('-o, --output <directory>', 'Output directory for new compositions', config.get('outputDir'))
  .option('-d, --directory <directory>', 'Directory to search for compositions', config.get('outputDir'))
  .option('--solo', 'Include a musical solo section for the lead instrument')
  .option('--record-label <name>', 'Make it sound like it was released on the given record label')
  .option('--producer <name>', 'Make it sound as if it was produced by the provided record producer')
  .option('--instruments <list>', 'Comma-separated list of instruments the output ABC notations must include')
  .option('--sequential', 'Enable sequential mode: validates with abc2midi and auto-fixes issues')
  .option('--stream-text', 'Use streaming mode for API calls (helps avoid timeout errors on large generations)')
  .option('--stems', 'Also split each MIDI into per-voice stems')
  .option('--midi', 'Run abc2midi on generated ABC files (enabled by default)', true)
  .option('--no-midi', 'Skip abc2midi conversion')
).action(async (options) => {
    try {
      const files = await combineCompositions({
        ...options,
        useStreaming: options.streamText || false
      });

      // ABC validation happens inside combineCompositions - all returned files are valid
      // Run abc2midi to generate MIDI files
      if (options.midi !== false && files.length > 0) {
        console.log('\n🎹 Running abc2midi on generated files...');
        for (const abcFile of files) {
          try {
            const midiFile = abcFile.replace(/\.abc$/, '.mid');
            await execa(getAbc2midiBinary(), [abcFile, '-o', midiFile]);
            console.log(`  ✅ ${path.basename(abcFile)} → MIDI`);
            if (options.stems) {
              const stemResult = await extractMidiStems(abcFile);
              if (!stemResult.success) {
                console.warn(`  ⚠️ Stem extraction failed: ${stemResult.error}`);
              }
            }
          } catch (midiError) {
            console.warn(`  ⚠️ abc2midi failed for ${path.basename(abcFile)}: ${midiError.message}`);
          }
        }
      }

      if (files.length > 0 && isSc3WorkflowEnabled(options.sc3)) {
        await runSc3WorkflowForFiles(files, buildSc3Options(options));
      }

      console.log(`\nGenerated ${files.length} combined composition(s)`);
    } catch (error) {
      console.error('Error combining compositions:', error);
    }
  });

program
  .command('lyrics')
  .description('Add lyrics to an existing composition using Claude')
  .requiredOption('-m, --midi-file <file>', 'Path to MIDI file to add lyrics to')
  .requiredOption('-a, --abc-file <file>', 'Direct file path to ABC notation file')
  .requiredOption('-p, --lyrics-prompt <text>', 'Prompt describing what the lyrics should be about')
  .option('-o, --output <directory>', 'Output directory for the file with lyrics')
  .option('--solo', 'Include a musical solo section for the lead instrument')
  .option('--record-label <name>', 'Make it sound like it was released on the given record label')
  .option('--producer <name>', 'Make it sound as if it was produced by the provided record producer')
  .option('--instruments <list>', 'Comma-separated list of instruments the output ABC notations must include')
  .action(async (options) => {
    try {
      const abcFile = await generateLyrics(options);
      console.log(`ABC notation with lyrics saved to: ${abcFile}`);
      console.log('Convert to PDF to see the score with lyrics using:');
      console.log(`mediocre convert --input ${abcFile} --to pdf`);
    } catch (error) {
      console.error('Error adding lyrics:', error);
    }
  });

addSc3Options(
  program
    .command('mix-and-match')
    .description('Create a new composition by mixing and matching segments from multiple ABC files')
    .requiredOption('-f, --files <files...>', 'List of direct file paths to ABC notation files')
    .option('-o, --output <directory>', 'Output directory for the mixed composition')
    .option('--solo', 'Include a musical solo section for the lead instrument')
    .option('--record-label <name>', 'Make it sound like it was released on the given record label')
    .option('--producer <name>', 'Make it sound as if it was produced by the provided record producer')
    .option('--instruments <list>', 'Comma-separated list of instruments the output ABC notations must include')
).action(async (options) => {
    try {
      const mixedFile = await mixAndMatch(options);
      console.log(`Mixed composition saved to: ${mixedFile}`);
      if (mixedFile && isSc3WorkflowEnabled(options.sc3)) {
        await runSc3WorkflowForFiles([mixedFile], buildSc3Options(options));
      } else {
        console.log('Convert to MIDI for playback using:');
        console.log(`mediocre convert --input ${mixedFile} --to midi`);
      }
    } catch (error) {
      console.error('Error mixing compositions:', error);
    }
  });

program
  .command('sanitize')
  .description('Find and replace banned drum sounds in ABC files')
  .argument('<pattern>', 'Glob pattern to match ABC files (e.g., "output/*.abc")')
  .option('--llm', 'Use LLM for intelligent replacement (REQUIRED for non-standard drum programs)')
  .option('--dry-run', 'Report what would be changed without modifying files')
  .action(async (pattern, options) => {
    try {
      await sanitizeDrums(pattern, {
        useLLM: options.llm || false,
        dryRun: options.dryRun || false,
      });
    } catch (error) {
      console.error('Error sanitizing ABC files:', error);
    }
  });

program
  .command('generate-ascii-art')
  .description('Generate, list, or export ASCII art for musical compositions')
  .option('-a, --abc <file>', 'ABC file to generate ASCII art for')
  .option('-c, --count <number>', 'Number of ASCII art shapes to generate', '8')
  .option('-s, --style <value>', 'Style hint for ASCII art generation')
  .option('-b, --bible <file>', 'Path to a story/art/choreography Bible markdown file to guide shape design')
  .option('--desc <file>', 'Alias for --bible: path to a description or Bible markdown file')
  .option('--also-register <files...>', 'Additional ABC file paths (or basenames) to register the same unified shape library under')
  .option('-l, --list', 'List all ABC notations with saved ASCII art')
  .option('-e, --export <basename>', 'Export ASCII art for a specific ABC basename')
  .action(async (options) => {
    try {
      if (options.list) {
        await listAsciiArt();
      } else if (options.export) {
        await exportAsciiArt(options.export);
      } else if (options.abc) {
        await generateAsciiArt(options);
      } else {
        throw new Error('Please specify --abc, --list, or --export.\n\nUsage:\n  mediocre generate-ascii-art --abc <file.abc> [--count 8] [--style "retro"]\n  mediocre generate-ascii-art --list\n  mediocre generate-ascii-art --export <basename>');
      }
    } catch (error) {
      console.error('Error with ASCII art command:', error);
      throw error;
    }
  });

program
  .command('generate-choreography')
  .description('Generate choreography JSON for audio visualization with iterative improvement')
  .option('-d, --description <text>', 'Music description', 'An experimental musical composition')
  .option('--desc <path>', 'Path to file containing description')
  .option('-a, --abc <path>', 'Path to ABC notation file')
  .option('-o, --output <path>', 'Output directory', './output')
  .option('--sequential', 'Use iterative expansion to reach target density (0.18 events/s, 0.80 actions/s)')
  .option('-v, --verbose', 'Show detailed progress')
  .option('--ghostty', 'Also have the LLM compose Ghostty shaders and a music-synced config timeline for play-choreography --ghostty')
    .action(async (options) => {
      try {
        await generateChoreographyNew(options);
      } catch (error) {
        console.error(`Error generating choreography: ${error.message}`);
        process.exitCode = 1;
      }
    });

// Hidden alias for generate-choreography-new (undocumented)
program
  .command('generate-choreography-new', { hidden: true })
  .description('Generate choreography JSON for audio visualization (alias)')
  .option('-d, --description <text>', 'Music description', 'An experimental musical composition')
  .option('--desc <path>', 'Path to file containing description')
  .option('-a, --abc <path>', 'Path to ABC notation file')
  .option('-o, --output <path>', 'Output directory', './output')
  .option('--sequential', 'Use iterative expansion to reach target density (0.18 events/s, 0.80 actions/s)')
  .option('-v, --verbose', 'Show detailed progress')
  .option('--ghostty', 'Also have the LLM compose Ghostty shaders and a music-synced config timeline for play-choreography --ghostty')
  .action(async (options) => {
    await generateChoreographyNew(options);
  });

program
  .command('generate-onsets')
  .description('Extract and save onset timing data from audio file')
  .option('-a, --abc <path>', 'Path to ABC notation file')
  .action(async (options) => {
    try {
      await generateOnsets(options);
    } catch (error) {
      console.error(`Error generating onsets: ${error.message}`);
      process.exitCode = 1;
    }
  });

program
  .command('play-choreography')
  .description('Play audio with choreographed ASCII art visualization')
  .argument('<audio>', 'Path to audio file (WAV)')
  .argument('[choreography]', 'Path to choreography JSON file (optional)')
  .option('--osd', 'Show on-screen display with playback info')
  .option('--no-title', 'Skip title card and ASCII art starring displays')
  .option('--no-descript', 'Skip subtitle/descript text overlay')
  .option('--record', 'Record screen to video file using gpu-screen-recorder')
  .option('--ghostty', 'Switch Ghostty shaders and colors in time with the music (ignored outside Ghostty)')
  .action(async (audio, choreography, options) => {
    await playChoreography({
      audio,
      choreography,
      osd: options.osd,
      noTitle: options.noTitle,
      noDescript: options.noDescript,
      record: options.record,
      ghostty: options.ghostty
    });
  });

program
  .command('validate-abc')
  .description('Validate and fix formatting issues in ABC notation files')
  .option('-i, --input <file>', 'Input ABC file to validate and fix')
  .option('-o, --output <file>', 'Output file path (defaults to overwriting input)')
  .action(async (options) => {
    await validateAbcCommand(options);
  });


program
  .command('resume')
  .description('Resume a previously paused orchestration session')
  .argument('<sessionFile>', 'Path to session JSON file')
  .option('--max-iterations <number>', 'Additional iterations to run', '5')
  .option('--no-interactive', 'Disable interactive gating')
  .action(async (sessionFile, options) => {
    try {
      await resumeSession({
        sessionFile,
        maxIterations: parseInt(options.maxIterations, 10),
        interactive: options.interactive !== false,
      });
    } catch (error) {
      console.error('Error resuming session:', error.message);
      process.exit(1);
    }
  });

program
  .command('compare')
  .description('A/B comparison of two ABC iterations')
  .argument('<fileA>', 'Path to first ABC file')
  .argument('<fileB>', 'Path to second ABC file')
  .action(async (fileA, fileB) => {
    try {
      await compareIterations({ fileA, fileB });
    } catch (error) {
      console.error('Error comparing iterations:', error.message);
      process.exit(1);
    }
  });

program
  .command('checkpoints')
  .description('List all checkpoints and branches for a composition')
  .argument('<target>', 'Path to composition directory or ABC file')
  .action(async (target) => {
    try {
      const info = await listCheckpointsForPath(target);
      console.log(`\n📁 Checkpoints for: ${path.basename(target)}`);
      console.log('');
      if (info.iterations.length > 0) {
        console.log('  Iterations:');
        for (const iter of info.iterations) {
          console.log(`    ${iter.iteration}. ${path.basename(iter.path)} (${(iter.size / 1024).toFixed(1)} KB)`);
        }
      } else {
        console.log('  No iterations found.');
      }
      console.log('');
      if (info.branches.length > 0) {
        console.log('  Branches:');
        for (const branch of info.branches) {
          console.log(`    • ${branch.name} ${branch.hasJson ? '(+json)' : ''}`);
        }
      } else {
        console.log('  No branches found.');
      }
      if (info.sessionFile) {
        console.log(`\n  Session: ${path.basename(info.sessionFile)}`);
      }
      console.log('');
    } catch (error) {
      console.error('Error listing checkpoints:', error.message);
      process.exit(1);
    }
  });

program
  .command('branch')
  .description('Create a branch from a specific iteration')
  .argument('<abcFile>', 'Path to the composition ABC file')
  .option('--from <iteration>', 'Iteration number to branch from (default: latest)')
  .action(async (abcFile, options) => {
    try {
      const mgr = new CheckpointManager(abcFile);
      const iterations = await mgr.listIterations();
      let sourceAbc;
      let iterNum;
      if (options.from) {
        iterNum = parseInt(options.from, 10);
        const match = iterations.find(i => i.iteration === iterNum);
        if (!match) {
          console.error(`Iteration ${iterNum} not found. Available: ${iterations.map(i => i.iteration).join(', ')}`);
          process.exit(1);
        }
        sourceAbc = await fs.promises.readFile(match.path, 'utf-8');
      } else if (iterations.length > 0) {
        const latest = iterations[iterations.length - 1];
        iterNum = latest.iteration;
        sourceAbc = await fs.promises.readFile(latest.path, 'utf-8');
      } else {
        iterNum = 0;
        sourceAbc = await fs.promises.readFile(abcFile, 'utf-8');
      }
      const branchPath = await mgr.createBranch(sourceAbc, iterNum);
      console.log(`\n✅ Branch created: ${path.basename(branchPath)}`);
      console.log(`   To explore: mediocre enhance "${branchPath}" --interactive`);
    } catch (error) {
      console.error('Error creating branch:', error.message);
      process.exit(1);
    }
  });
program
  .command('playback')
  .description('TUI playback of an ABC file: draws/highlights the notes and surfaces every note, comment, and %%directive in time with fluidsynth audio')
  .argument('<abcFile>', 'Path to ABC notation file to play')
  .action(async (abcFile) => {
    try {
      await playbackCommand(abcFile);
    } catch (error) {
      console.error('Error in playback:', error.message);
      process.exit(1);
    }
  });

program
  .command('console')
  .description('Launch localhost Web Mission Control console visualizing the live CLI agentic workflow, logs, HITL gates, and SC3 24-bit/48kHz pipeline')
  .option('-p, --port <port>', 'Port for localhost web console', '3333')
  .option('--host <host>', 'Host interface to bind', '127.0.0.1')
  .option('-d, --dir <path>', 'Optional run/output directory to prioritize watching')
  .option('--poll <ms>', 'Live log/artifact poll interval in ms', '500')
  .action(async (options) => {
    try {
      const { url, close } = await startConsoleServer({
        port: parseInt(options.port || '3333', 10),
        host: options.host || '127.0.0.1',
        rootDir: process.cwd(),
        watchDir: options.dir || null,
        pollMs: parseInt(options.poll || '500', 10),
      });
      console.log(`\n✦ MEDIOCRE // Mission Control live at ${url}`);
      console.log(`  Watching workspace: ${process.cwd()}${options.dir ? ` (priority dir: ${options.dir})` : ''}`);
      console.log(`  Press Ctrl+C to stop.\n`);
      const shutdown = async () => {
        await close();
        process.exit(0);
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    } catch (error) {
      console.error('Error starting Mission Control console:', error.message);
      process.exit(1);
    }
  });

// Default help message
// Handle default command behavior
if (process.argv.length === 2) {
  // No arguments at all - default to generate command
  process.argv.push('generate');
  program.parse();
} else if (process.argv.length === 3 && (process.argv[2] === '--help' || process.argv[2] === '-h')) {
  // Just --help flag - show custom help menu
  console.log(`
  🎵 Mediocre - Music Generation Tool 🎵

  Generate synthetic music compositions for AI training.

  Commands:
    genres         Generate hybrid genre names by combining classical and modern genres
    generate       Generate ABC notation files using Claude (default)
    generate-mxml  Generate MusicXML notation files using Claude Sonnet 4.5
    convert        Convert ABC files to MIDI, PDF, and WAV
    process        Apply audio effects to WAV files
    dataset        Build dataset from generated files
    list           List and sort compositions in the output directory
    info           Display detailed information about a composition
    more-like-this Generate more compositions similar to the specified one
    modify         Modify an existing ABC composition according to instructions
    modify-mxml    Modify an existing MusicXML composition according to instructions
    combine        Find short compositions and combine them into new pieces
    mix-and-match  Create a new composition by mixing and matching segments from multiple ABC files
    lyrics         Add lyrics to an existing composition using Claude
    browse         Launch interactive TUI browser for the music dataset
    sanitize       Find and replace banned drum sounds in ABC files
    generate-ascii-art  Generate, list, or export ASCII art for musical compositions
    generate-choreography  Generate choreography JSON with iterative improvement
    play-choreography      Play audio with choreographed ASCII art visualization
    generate-onsets        Extract and save onset timing data from audio file
    validate-abc   Validate and fix formatting issues in ABC notation files
    enhance        Enhance a composition using orchestrated post-processing (ornamentation + MIDI expression)
    complain       Yell at the orchestrator about a prior session and force it to fix the problem
    sc3            Generate SuperCollider (.scd) patch + silent/audible WAV capture script (.sh) via abc2midi-llm
    timidity-config Generate TiMidity config for an existing ABC file

  Examples:
    mediocre -g "baroque_x_jazz"                          # Defaults to generate command
    mediocre genres -c "baroque,classical,romantic" -m "techno,ambient,glitch" -n 5
    mediocre generate -C "baroque,classical" -M "techno,ambient" -c 3
    mediocre generate-mxml -g "baroque_x_jazz" --sequential --stream-text
    mediocre modify-mxml "/path/to/composition.musicxml" -i "Add a dramatic climax section" --stream-text
    mediocre generate -g "baroque_x_jazz" --system-prompt my-prompt.txt --solo
    mediocre generate -g "baroque_x_jazz" --record-label "Merge Records"
    mediocre generate -g "baroque_x_jazz" --producer "Phil Spector"
    mediocre generate -g "baroque_x_jazz" --instruments "Violin,Piano,Trumpet"
    mediocre generate -g "baroque_x_jazz" --sequential    # LLM evaluates and expands until complete
    mediocre generate -g "baroque_x_jazz" --creative-names # EXPERIMENTAL FEATURE
    mediocre list --sort length --limit 10
    mediocre info "/path/to/baroque_x_grunge-score1-1744572129572.abc"
    mediocre more-like-this "/path/to/baroque_x_grunge-score1-1744572129572.abc" -c 2 -s "minimalist" --record-label "Warp Records" --solo --instruments "Cello,Synthesizer"
    mediocre modify "/home/user/music/baroque_x_grunge-score1-1744572129572.abc" -i "Make it longer with a breakdown section" --solo --instruments "Guitar,Drums,Bass"
    mediocre enhance "/path/to/baroque_x_synthwave-score1.abc"  # Orchestrated post-processing with ornamentation + MIDI expression
    mediocre timidity-config "/path/to/baroque_x_synthwave-score1.abc"  # Generate TiMidity config with soundfont selection
    mediocre combine --duration-limit 45 --genres "baroque,romantic" --record-label "Raster Noton" --instruments "Synthesizer,Piano,Violin"
    mediocre mix-and-match -f "/home/user/music/fugue.abc" "/home/user/music/serialism.abc" --instruments "Piano,Violin,Synthesizer"
    mediocre lyrics -m "/path/to/baroque_x_jazz-score1.mid" -a "/path/to/baroque_x_jazz-score1.abc" -p "A song about the beauty of nature" --solo --instruments "Piano,Vocals"
    mediocre sanitize "/home/user/music/*.abc"            # Quick regex replacement of banned drum sounds
    mediocre sanitize "/home/user/music/**/*.abc" --llm   # Use LLM for intelligent drum sound replacement
    mediocre sanitize "output/*.abc" --dry-run            # Preview what would be changed without modifying
    mediocre generate-ascii-art --abc "/path/to/baroque_x_jazz-score1.abc" --count 8 --style "retro"
    mediocre generate-ascii-art --list                    # List all saved ASCII art
    mediocre generate-ascii-art --export baroque_x_jazz-score1  # Export ASCII art for specific composition
    mediocre validate-abc                                 # Process and fix all ABC files in output dir
    mediocre validate-abc -i "/path/to/baroque_x_jazz-score1.abc" -o "/path/to/fixed.abc"  # Process a single file
    mediocre browse

  For more information, run: mediocre <command> --help
  `);
} else if (process.argv[2] && process.argv[2].startsWith('-')) {
  // Only default to `generate` if no known subcommand (and no top-level help/version flag) is present.
  // Otherwise global flags like `mediocre --claude-code enhance foo.abc` or `mediocre --agy enhance foo.abc` would wrongly inject `generate`.
  const knownCommands = new Set(program.commands.flatMap(c => [c.name(), ...c.aliases()]));
  const args = process.argv.slice(2);
  const isTopLevelMeta = args.length === 1 && ['-h', '--help', '-V', '--version'].includes(args[0]);
  const hasSubcommand = args.some(arg => !arg.startsWith('-') && knownCommands.has(arg));
  if (!isTopLevelMeta && !hasSubcommand) {
    process.argv.splice(2, 0, 'generate');
  }
  program.parse();
} else {
  // Normal parsing with explicit command
  program.parse();
}