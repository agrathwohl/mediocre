/**
 * Agent Registry - Central export point for all AI SDK v6 agents
 * Import agents from this file for consistent access
 */

// Shared utilities and tools
export * from './shared/tools.js';
export * from './shared/utils.js';

// Individual agents will be exported as they're implemented
export { ensureUniqueTitleWithAgent } from './title/index.js';
export { compositionAgent, generateMusicWithAgent } from './composition/index.js';
export { reviewCompositionWithAgent, generateWithQA } from './qa/index.js';
export { selectSoundfontsWithAgent } from './soundfont/index.js';
export { arrangeSoundfontsAndGenerateConfig } from './timidity-config/index.js';
export { designSc3MixWithAgent } from './sc3/index.js';

/**
 * Agent availability flags
 * Used for feature detection and graceful degradation
 */
export const agentAvailability = {
  title: true, // ✅ Implemented in Phase 1
  composition: true, // ✅ Implemented in Phase 1
  qa: true, // ✅ Implemented in Phase 2.1
  soundfont: true, // ✅ Implemented in Phase 2.2
  description: false,
  ornamentation: false,
  midiExtensions: false,
  timidityConfig: true, // ✅ Implemented
  sequential: false,
  sc3: true, // ✅ Implemented (SuperCollider .scd + .sh studio workflow)
};

/**
 * Check if a specific agent is available
 * @param {string} agentName - Name of the agent to check
 * @returns {boolean} Whether the agent is available
 */
export function isAgentAvailable(agentName) {
  return agentAvailability[agentName] === true;
}
