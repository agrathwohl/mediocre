import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { modifyCompositionWithClaude, generateDescription, validateAbcNotation, cleanAbcNotation, validateWithAbc2Midi } from '../utils/claude.js';
import { getMusicPieceInfo } from '../utils/dataset-utils.js';
import { config } from '../utils/config.js';
import { extractInstruments } from './generate-abc.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Modify an existing composition according to user instructions
 * @param {Object} options - Command options
 * @param {string} options.abcFile - Direct file path to ABC notation file
 * @param {string} options.instructions - Instructions for modifying the composition
 * @param {string} [options.output] - Output directory for the modified composition
 * @returns {Promise<string>} Path to the modified composition file
 */
export async function modifyComposition(options) {
  const outputDir = options.output || config.get('outputDir');
  const abcFile = options.abcFile;
  const instructions = options.instructions;
  
  if (!abcFile) {
    throw new Error('ABC file path is required');
  }
  
  if (!instructions) {
    throw new Error('Modification instructions are required');
  }
  
  try {
    await fs.promises.access(abcFile);
  } catch {
    throw new Error(`ABC file not found: ${abcFile}`);
  }
  
  if (!abcFile.endsWith('.abc')) {
    throw new Error(`File is not an ABC notation file: ${abcFile}`);
  }
  
  console.log(`Loading composition "${abcFile}"...`);
  
  // Read the ABC content directly
  const originalAbc = await fs.promises.readFile(abcFile, 'utf8');
  
  // Get the base filename without extension
  const baseFilename = path.basename(abcFile, '.abc');
  
  // Try to find associated description file
  let genre = 'Unknown';
  let classicalGenre = 'Classical';
  let modernGenre = 'Contemporary';
  
  // Look for genre in description file if it exists
  const descPath = path.join(path.dirname(abcFile), `${baseFilename}_description.json`);
  try {
    const descContent = JSON.parse(await fs.promises.readFile(descPath, 'utf8'));
    if (descContent.genre) {
      genre = descContent.genre;
      // Parse the hybrid genre if applicable
      const genreComponents = genre.split('_x_');
      classicalGenre = genreComponents.length === 2 ? genreComponents[0] : 'Classical';
      modernGenre = genreComponents.length === 2 ? genreComponents[1] : 'Contemporary';
    }
  } catch (descError) {
    if (descError.code !== 'ENOENT') {
      console.warn(`Warning: Error reading description file: ${descError.message}`);
    }
  }
  
  // If no genre from description, try to extract from filename
  if (genre === 'Unknown' && baseFilename.toLowerCase().includes('_x_')) {
    genre = baseFilename.split('-score')[0];
    const genreComponents = genre.split('_x_');
    classicalGenre = genreComponents.length === 2 ? genreComponents[0] : 'Classical';
    modernGenre = genreComponents.length === 2 ? genreComponents[1] : 'Contemporary';
  }
  
  console.log(`Modifying ${genre} composition...`);
  console.log(`Applying instructions: "${instructions}"`);
  
  // Generate the modified composition
  let modifiedAbc = await modifyCompositionWithClaude({
    abcNotation: originalAbc,
    instructions,
    genre,
    classicalGenre,
    modernGenre,
    temperature: 0.7,
    solo: options.solo || false,
    recordLabel: options.recordLabel || '',
    producer: options.producer || '',
    instruments: options.instruments || '',
    useStreaming: options.useStreaming || false
  });

  // First pass: clean the notation (must match generate-abc.js behavior)
  modifiedAbc = cleanAbcNotation(modifiedAbc);

  // Validate the ABC notation
  const validation = await validateAbcNotation(modifiedAbc);
  
  // If there are issues, log and use the fixed version
  if (!validation.isValid) {
    console.warn(`⚠️ WARNING: ABC notation validation issues found:`);
    validation.issues.forEach(issue => console.warn(`  - ${issue}`));
    console.warn(`Auto-fixing ${validation.issues.length} issues...`);
    modifiedAbc = validation.fixedNotation;
  } else {
    console.log(`✅ ABC notation validation passed`);
  }
  
  // Extract the instruments used in the modified composition
  const instruments = extractInstruments(modifiedAbc);
  const instrumentString = instruments.length > 0 
    ? instruments.join(', ') 
    : 'Default Instrument';
  
  console.log(`Using instruments: ${instrumentString}`);
  
  // Generate a filename for the modified composition
  const timestamp = Date.now();
  const modifiedFilename = `${genre}-modified-${timestamp}`;
  
  // Save the modified ABC notation to a file
  await fs.promises.mkdir(outputDir, { recursive: true });
  const abcFilePath = path.join(outputDir, `${modifiedFilename}.abc`);
  await fs.promises.writeFile(abcFilePath, modifiedAbc);
  
  // Generate and save the description for the modified composition
  console.log('Generating description document...');
  const description = await generateDescription({
    abcNotation: modifiedAbc,
    genre,
    classicalGenre,
    modernGenre
  });
  
  // Save the description as JSON
  const descriptionFilePath = path.join(outputDir, `${modifiedFilename}_description.json`);
  await fs.promises.writeFile(descriptionFilePath, JSON.stringify(description, null, 2));
  
  // Create a markdown file with both the ABC notation, modification instructions, and description
  const mdContent = `# Modified ${genre} Composition

## Original Composition
- Source: ${abcFile}

## Modification Instructions
${instructions}

## Instruments
${instrumentString}

## ABC Notation

\`\`\`
${modifiedAbc}
\`\`\`

## Analysis

${description.analysis}`;
  const mdFilePath = path.join(outputDir, `${modifiedFilename}.md`);
  await fs.promises.writeFile(mdFilePath, mdContent);
  
  console.log(`Successfully modified composition: ${abcFilePath}`);
  
  return abcFilePath;
}


export async function runModifyValidationLoop(modifiedFile, options) {
  console.log('\n🔗 Sequential mode enabled - validating with abc2midi...\n');

  let currentFile = modifiedFile;
  let validation = await validateWithAbc2Midi(currentFile);
  const MAX_FIX_ATTEMPTS = 3;
  let fixAttempt = 0;

  while (!validation.valid && fixAttempt < MAX_FIX_ATTEMPTS) {
    fixAttempt++;
    console.warn(`  ⚠️ abc2midi validation failed: ${validation.error}`);
    console.log(`  🔧 Fix attempt ${fixAttempt}/${MAX_FIX_ATTEMPTS}...`);

    try {
      const fixedFile = await modifyComposition({
        abcFile: currentFile,
        instructions: `FIX THIS ABC NOTATION - IT FAILED abc2midi VALIDATION WITH ERROR: "${validation.error}".\nDO NOT EXPAND OR MODIFY THE MUSIC. ONLY FIX THE TECHNICAL ERRORS IN THE ABC NOTATION.\nReturn the FIXED ABC notation that will pass abc2midi without errors.`,
        output: options.output,
        solo: options.solo || false,
        recordLabel: options.recordLabel || '',
        producer: options.producer || '',
        instruments: options.instruments || '',
        useStreaming: options.streamText || false
      });

      currentFile = fixedFile;
      validation = await validateWithAbc2Midi(currentFile);

      if (validation.valid) {
        console.log(`  ✅ ABC notation fixed on attempt ${fixAttempt}!`);
      }
    } catch (fixError) {
      console.error(`  ❌ Fix attempt ${fixAttempt} failed: ${fixError.message}`);
    }
  }

  if (validation.valid) {
    // Rename the final file to indicate it's the completed sequential output
    const finalFilename = currentFile.replace(/-modified-(\d+)\.abc$/, '-modified-final-$1.abc');
    if (finalFilename !== currentFile) {
      try {
        await fs.promises.rename(currentFile, finalFilename);
        console.log(`  📦 Renamed final output: ${path.basename(finalFilename)}`);
        currentFile = finalFilename;
      } catch (e) {
        // file doesn't exist, skip rename
      }
    }
    console.log(`\n✅ Final validation passed: ${currentFile}`);
  } else {
    console.error(`\n❌ Could not fix ABC notation after ${MAX_FIX_ATTEMPTS} attempts.`);
    console.error(`   Last error: ${validation.error}`);
  }
  return currentFile;
}
// If called directly from the command line
if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const options = {
    abcFile: args[0],
    instructions: args[1],
    directory: args[2] || config.get('outputDir'),
    output: args[3] || config.get('outputDir')
  };
  
  (async () => {
    try {
      const file = await modifyComposition(options);
      console.log(`Modified composition saved to: ${file}`);
      process.exit(0);
    } catch (error) {
      console.error('Error:', error);
      process.exit(1);
    }
  })();
}