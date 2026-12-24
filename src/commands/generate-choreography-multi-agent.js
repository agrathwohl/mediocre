import { streamText, Output } from 'ai';
import { z } from 'zod';
import chalk from 'chalk';
import fs from 'fs/promises';
import { getAnthropic } from '../utils/claude.js';
import { repairJSONEscapes, parseTemplatesField } from '../utils/json-repair.js';
import {
  ASCII_TRANSFORM_EFFECTS,
  SPAWN_ENTRANCE_EFFECTS,
  DESPAWN_EXIT_EFFECTS,
  MOVE_MODES,
  FORMATION_PATTERNS,
  AUDIO_MAP_PROPERTIES
} from '../utils/choreography-schema.js';

/**
 * Multi-Agent Choreography Generation
 * Breaks complex choreography into 6 specialized agents to stay under Anthropic's 24 optional param limit:
 * - Agent 0: Libretto (narrative/story synthesis)
 * - Agent 1: Metadata & Settings
 * - Agent 2: ASCII Art Templates
 * - Agent 3: Background Events (sets the stage/atmosphere)
 * - Agent 4a: Lifecycle Events (spawn/despawn choreography)
 * - Agent 4b: Operations Events (move/transform/visual choreography)
 */

// ============================================================================
// AGENT SCHEMAS (Each < 24 optional parameters)
// ============================================================================

function buildMetadataSchema() {
  return z.object({
    metadata: z.object({
      version: z.string(),
      name: z.string(),
      duration: z.number(),
      bpm: z.number().optional(),
      timeSignature: z.string(),
      fps: z.number(),
      seed: z.number().optional(),
      notes: z.string().optional()
    }),
    settings: z.object({
      background: z.object({
        mode: z.enum(["audio-reactive", "static", "content", "disabled"])
      }).optional(),
      audioReactive: z.object({
        amplitudeMultiplier: z.number().optional(),
        velocityThreshold: z.number().optional()
      }).optional(),
      collisionBehavior: z.enum(["default", "scripted", "disabled"]).optional(),
      boundaryMode: z.enum(["bounce", "wrap", "stop", "destroy"]).optional()
    }).optional()
  });
}

function buildTemplatesSchema() {
  // Templates must be string because Anthropic rejects z.record()
  return z.object({
    templates: z.string() // JSON-stringified object
  });
}

// Agent 4a - Lifecycle events (spawn/despawn with entrance & exit effects; 9 optional params < 24)
export function buildLifecycleEventSchema() {
  return z.object({
    label: z.string(),
    trigger: z.object({
      type: z.enum(["time", "beat", "onset"]),
      at: z.number().optional(),
      beat: z.number().optional()
    }),
    actions: z.array(z.union([
      // Spawn action (4 optional params)
      z.object({
        type: z.literal("spawn"),
        objectId: z.string(),
        template: z.string(),
        position: z.object({
          x: z.number(),
          y: z.number()
        }),
        track: z.string().optional(),
        effect: z.enum(SPAWN_ENTRANCE_EFFECTS).optional(),
        duration: z.number().optional(),
        delay: z.number().optional()
      }),
      // Despawn action (3 optional params)
      z.object({
        type: z.literal("despawn"),
        objectId: z.string(),
        effect: z.enum(DESPAWN_EXIT_EFFECTS).optional(),
        duration: z.number().optional(),
        delay: z.number().optional()
      })
    ]))
  });
}

// Agent 4b - Operation events (move/transform/visual/formation/audio-map; 21 optional params < 24)
export function buildOperationsEventSchema() {
  return z.object({
    label: z.string(),
    trigger: z.object({
      type: z.enum(["time", "beat", "onset"]),
      at: z.number().optional(),
      beat: z.number().optional()
    }),
    actions: z.array(z.union([
      // Move action: linear, arc, orbit, wave, shake, teleport (5 optional params)
      z.object({
        type: z.literal("move"),
        objectId: z.string(),
        to: z.object({
          x: z.number(),
          y: z.number()
        }).optional(),
        mode: z.enum(MOVE_MODES).optional(),
        radius: z.number().optional(),
        speed: z.number().optional(),
        duration: z.number(),
        delay: z.number().optional()
      }),
      // Transform action: ASCII effects, morphTo, scale, rotation, alpha (7 optional params)
      z.object({
        type: z.literal("transform"),
        objectId: z.string(),
        scale: z.number().optional(),
        rotation: z.number().optional(),
        alpha: z.number().optional(),
        effect: z.enum(ASCII_TRANSFORM_EFFECTS).optional(),
        intensity: z.number().optional(),
        morphTo: z.string().optional(),
        duration: z.number(),
        delay: z.number().optional()
      }),
      // Visual action: color, glowing borderColor, alpha (4 optional params)
      z.object({
        type: z.literal("visual"),
        objectId: z.string(),
        color: z.string().optional(),
        borderColor: z.string().optional(),
        alpha: z.number().optional(),
        duration: z.number(),
        delay: z.number().optional()
      }),
      // Formation action: arrange a group of objects geometrically (2 optional params)
      z.object({
        type: z.literal("formation"),
        objectIds: z.array(z.string()),
        pattern: z.enum(FORMATION_PATTERNS),
        center: z.object({
          x: z.number(),
          y: z.number()
        }),
        radius: z.number(),
        duration: z.number(),
        stagger: z.number().optional(),
        delay: z.number().optional()
      }),
      // Audio-map action: bind live audio amplitude/velocity to object behavior (1 optional param)
      z.object({
        type: z.literal("audio-map"),
        objectId: z.string(),
        property: z.enum(AUDIO_MAP_PROPERTIES),
        intensity: z.number(),
        delay: z.number().optional()
      })
    ]))
  });
}

function buildBackgroundSchema() {
  return z.object({
    backgroundEvents: z.array(z.object({
      label: z.string(),
      trigger: z.object({
        type: z.literal("time"),
        at: z.number()
      }),
      actions: z.array(z.object({
        type: z.literal("background"),
        mode: z.enum(["audio-reactive", "static", "content", "disabled"]),
        audioReactive: z.object({
          sensitivity: z.number().optional(),
          colorWheelOffset: z.number().optional(),
          saturation: z.object({
            min: z.number(),
            max: z.number()
          }).optional(),
          lightness: z.object({
            min: z.number(),
            max: z.number()
          }).optional(),
          updateRate: z.number().optional()
        }).optional(),
        static: z.object({
          color: z.string(),
          pattern: z.enum(["solid", "grid", "dots", "noise"]).optional()
        }).optional(),
        content: z.object({
          type: z.enum(["text", "ascii-art", "banner"]),
          text: z.string().optional(),
          asciiArt: z.string().optional(),
          banner: z.object({
            text: z.string(),
            scrollSpeed: z.number().optional(),
            repeat: z.boolean().optional()
          }).optional(),
          position: z.object({
            x: z.enum(["left", "center", "right"]),
            y: z.enum(["top", "center", "bottom"])
          }).optional(),
          color: z.string().optional(),
          opacity: z.number().optional()
        }).optional(),
        transition: z.object({
          duration: z.number(),
          easing: z.enum(["linear", "ease-in", "ease-out", "ease-in-out"])
        }).optional(),
        delay: z.number().optional()
      }))
    }))
  });
}

// ============================================================================
// PROMPT BUILDERS
// ============================================================================

function formatLibrettoContext(librettoText) {
  if (!librettoText) return '';
  return `\n\n📖 LIBRETTO (Narrative Guide):\n${librettoText}\n\nUse this narrative to inform your creative decisions and ensure your work aligns with the overall artistic vision.\n`;
}

function buildMetadataPrompt(title, duration, bpm, description, libretto = null) {
  return `Generate metadata and settings for a choreography composition.

COMPOSITION INFO:
- Title: ${title}
- Duration: ${duration}s
- BPM: ${bpm}
- Description: ${description}${formatLibrettoContext(libretto)}

Generate appropriate metadata and settings objects. Use audio-reactive background mode by default.`;
}

function buildTemplatesPrompt(description, templateInfo, libretto = null) {
  const customArtInstructions = templateInfo ?
    `\n\n🎨 CUSTOM ASCII ART AVAILABLE:\nThe composition has custom-generated ASCII art. Create templates based on these themes/shapes: ${templateInfo}\n\nYou MUST create templates that match or are inspired by these custom ASCII art pieces.` :
    '';

  return `Generate ASCII art templates for choreography following the v1.1 schema EXACTLY.

COMPOSITION: ${description}${customArtInstructions}${formatLibrettoContext(libretto)}

Create 5-10 ASCII art templates as a JSON object with this EXACT structure (v1.1 schema):
{
  "objects": {
    "template_name": {
      "shape": ["line1", "line2", ...],
      "defaultScale": 1,
      "defaultColor": "#FFFFFF",
      "bounds": {
        "width": <calculated from shape>,
        "height": <calculated from shape>
      },
      "physics": {
        "mass": 1,
        "friction": 0.8,
        "elasticity": 0.3
      },
      "description": "..."
    }
  }
}

CRITICAL REQUIREMENTS:
- Use "defaultColor" NOT "color"
- defaultScale must be integer (1, 2, 3) NOT float (1.0)
- bounds MUST be included with calculated width/height from ASCII art dimensions
- physics MUST be included with mass, friction, elasticity

Return ONLY the JSON object as a string.`;
}

function formatOnsetSummary(onsetData, duration) {
  if (!onsetData) return '';
  const raw = Array.isArray(onsetData) ? onsetData : (onsetData.onsets || []);
  const onsets = raw.map(v => typeof v === 'number' ? Number(v.toFixed(2)) : Number(parseFloat(v).toFixed(2))).filter(Number.isFinite);
  if (onsets.length === 0) return '';

  // Evenly sample up to 240 real onset timestamps spanning the entire track (instead of truncating to first 50!)
  // Plus always include isolated transients after gaps >= 2.0s (e.g., console kills & coda hammer-blows).
  const maxSamples = 240;
  let sampled;
  if (onsets.length <= maxSamples) {
    sampled = onsets;
  } else {
    const picked = new Set();
    for (let i = 0; i < maxSamples; i++) {
      const idx = Math.min(onsets.length - 1, Math.round((i * (onsets.length - 1)) / (maxSamples - 1)));
      picked.add(onsets[idx]);
    }
    for (let i = 1; i < onsets.length; i++) {
      if (onsets[i] - onsets[i - 1] >= 2.0) {
        picked.add(onsets[i - 1]);
        picked.add(onsets[i]);
      }
    }
    sampled = Array.from(picked).sort((a, b) => a - b);
  }

  // Also summarize onset density per 15s window so agents feel exact energy arcs & voids
  const dur = Math.max(1, duration || onsets[onsets.length - 1] || 1);
  const binSec = dur > 360 ? 20 : 10;
  const bins = [];
  for (let t = 0; t < dur; t += binSec) {
    const end = Math.min(dur, t + binSec);
    const cnt = onsets.filter(o => o >= t && o < end).length;
    bins.push(`${t}-${Math.round(end)}s:${cnt}`);
  }

  return `\n\nAUDIO ONSETS (extracted from 24-bit/48kHz stereo render — ${onsets.length} total onsets over ${Math.round(dur)}s):\n- Density profile (onsets per ${binSec}s window): ${bins.join(', ')}\n- Key onset timestamps spanning full work (${sampled.length} real onsets, seconds):\n${JSON.stringify(sampled)}`;
}

function buildLifecyclePrompt(metadata, templates, description, onsetData, backgroundResult, libretto = null) {
  const templateEntries = Object.entries(templates.objects || {});
  const templateList = templateEntries.length > 0
    ? templateEntries.map(([name, t]) => `- ${name}: ${t.description || 'ASCII shape'}`).join('\n')
    : '(none)';

  const onsetInfo = formatOnsetSummary(onsetData, metadata.duration);

  let backgroundInfo = '';
  if (backgroundResult && backgroundResult.backgroundEvents) {
    const bgSummary = backgroundResult.backgroundEvents.map(evt =>
      `  ${evt.trigger.at}s: ${evt.label} (${evt.actions[0]?.mode || 'unknown'})`
    ).join('\n');
    backgroundInfo = `\n\nBACKGROUND SCENE CHANGES:\nThe stage atmosphere changes at these times - coordinate your spawns with these scene shifts:\n${bgSummary}`;
  }

  return `Generate object lifecycle events (SPAWN + DESPAWN) for choreography with KALEIDOSCOPIC and GEOMETRICAL visual storytelling.

METADATA:
- Duration: ${metadata.duration}s
- BPM: ${metadata.bpm}
- Title: ${metadata.name}

AVAILABLE TEMPLATES (use these exact IDs; match each template to its narrative role from the Bible/Libretto):
${templateList}

DESCRIPTION: ${description}${formatLibrettoContext(libretto)}${onsetInfo}${backgroundInfo}

Generate 20-50 lifecycle events with TWO ACTION TYPES:

SPAWN (create object — optionally with an entrance materialization effect):
{
  "type": "spawn",
  "objectId": "unique_id",          // REQUIRED: unique identifier
  "template": "template_name",      // REQUIRED: from AVAILABLE TEMPLATES
  "position": {"x": 640, "y": 360}, // REQUIRED: screen coords (0-1280, 0-720)
  "track": "foreground",            // Optional: foreground/background/ambient
  "effect": "dissolve",             // Optional entrance reveal: none|dissolve|materialize|quantum|glitch|wormhole|shatter
  "duration": 0.9,                  // Optional entrance reveal duration in seconds
  "delay": 0                        // Optional: delay in seconds
}

DESPAWN (remove object — use exit effects instead of lifeless instant pops whenever dramatic):
{
  "type": "despawn",
  "objectId": "existing_id",        // REQUIRED: reference spawned object
  "effect": "explode",              // Optional exit effect: none|fade|dissolve|explode|melt|liquify|shatter|wormhole|singularity|vortex|glitch
  "duration": 1.2,                  // Optional exit animation duration in seconds (omit or 0 for hard instant cut)
  "delay": 0                        // Optional: delay in seconds
}

CRITICAL RULES:
- Each spawn needs unique objectId
- Despawn can only reference spawned objectIds
- template MUST be from AVAILABLE TEMPLATES
- Space events throughout ${metadata.duration}s duration
- Align to onset times when appropriate

OBJECT LIFETIME COORDINATION:
Your lifecycle decisions directly impact Agent 4b (operations agent) downstream:
- Spawned objects need sufficient lifetime for move/transform/visual operations
- Don't despawn objects too quickly after spawning (give them time to be animated)
- Consider that operations may take 2-10 seconds to complete
- If you spawn an object at time T, avoid despawning it before T+5s minimum
- Strategic despawns at composition transitions or after major events work best

VISUAL STORYTELLING & CHOREOGRAPHY AESTHETICS:
Create KALEIDOSCOPIC and GEOMETRICAL visual narratives through strategic spawning:

1. MACRO SHAPES & FORMATIONS:
   - Spawn multiple objects in geometric patterns (circles, spirals, grids, lines)
   - Position objects to form larger composite shapes on screen
   - Example: spawn 5-8 objects in a circle formation around center (640, 360)
   - Example: spawn objects in diagonal lines, triangular clusters, or symmetrical arrangements

2. NARRATIVE THROUGH MATERIALIZATION & DISSOLUTION:
   - Use entrance "effect" + "duration" on spawns (dissolve, materialize, quantum, glitch, wormhole, shatter) when objects emerge organically, or omit for crisp percussive cuts
   - Use dramatic exit "effect" + "duration" on despawns (dissolve, explode, melt, liquify, shatter, wormhole, singularity, vortex, fade) instead of popping objects out of existence — keep instant cut (no effect) strictly for hard musical breaks/cuts
   - Group spawns/despawns to tell a story (emergence → transformation → climax → dissolution)

3. SPATIAL CHOREOGRAPHY:
   - Distribute spawns across all screen regions (corners, edges, center, quadrants)
   - Create spatial contrast: dense clusters vs sparse isolation
   - Use position strategically: foreground objects at bottom, background at top
   - Screen bounds: x: 0-1280, y: 0-720 (center: 640, 360)

4. RHYTHMIC & MUSICAL ALIGNMENT:
   - Spawn objects on musical onset times for synchronization
   - Create visual rhythm through repeated spawn patterns
   - Match spawn/despawn density to musical intensity

Think of the screen as a CANVAS where object placement creates larger GEOMETRICAL COMPOSITIONS. Your spawn positions define the ARCHITECTURE that Agent 4b will animate.

Return 20-50 lifecycle events.`;
}

function buildOperationsPrompt(metadata, spawnedObjects, description, onsetData, backgroundResult, libretto = null, templates = null) {
  // Support either rich lifecycle entries { objectId, spawnAt, despawnAt, position } or plain ID strings
  const objectListText = spawnedObjects.map((entry) => {
    if (typeof entry === 'string') return `- ${entry}`;
    const start = entry.spawnAt !== undefined ? `${entry.spawnAt}s` : '0s';
    const end = entry.despawnAt !== undefined ? `${entry.despawnAt}s` : `${metadata.duration}s (end)`;
    const pos = entry.position ? ` at (${entry.position.x}, ${entry.position.y})` : '';
    const tpl = entry.template ? ` [${entry.template}]` : '';
    return `- ${entry.objectId}${tpl}: active ${start} → ${end}${pos}`;
  }).join('\n');

  let templateCatalog = '';
  if (templates && templates.objects && Object.keys(templates.objects).length > 0) {
    const entries = Object.entries(templates.objects)
      .map(([name, t]) => `- ${name}: ${t.description || 'ASCII shape'}`)
      .join('\n');
    templateCatalog = `\n\nAVAILABLE TEMPLATES FOR morphTo (use exact template IDs to morph one ASCII shape into another):\n${entries}`;
  }

  const onsetInfo = formatOnsetSummary(onsetData, metadata.duration);

  let backgroundInfo = '';
  if (backgroundResult && backgroundResult.backgroundEvents) {
    const bgSummary = backgroundResult.backgroundEvents.map(evt =>
      `  ${evt.trigger.at}s: ${evt.label} (${evt.actions[0]?.mode || 'unknown'})`
    ).join('\n');
    backgroundInfo = `\n\nBACKGROUND SCENE CHANGES:\nThe stage atmosphere changes at these times - coordinate your operations with these mood shifts:\n${bgSummary}`;
  }

  return `Generate rich, varied operation events (MOVE, TRANSFORM/EFFECT/MORPH, VISUAL, FORMATION, AUDIO-MAP) for spawned ASCII objects.

METADATA:
- Duration: ${metadata.duration}s
- BPM: ${metadata.bpm}

SPAWNED OBJECTS AND THEIR EXACT ACTIVE WINDOWS (every action on an object MUST trigger inside its active window [spawnAt, despawnAt]):
${objectListText}${templateCatalog}

DESCRIPTION: ${description}${formatLibrettoContext(libretto)}${onsetInfo}${backgroundInfo}

Generate 60-90 operation events using ALL FIVE ACTION TYPES:

1. MOVE (rich trajectories — NOT just straight lines):
{
  "type": "move",
  "objectId": "obj_id",            // REQUIRED
  "to": {"x": 800, "y": 400},      // Optional for orbit/wave/shake (destination or orbit center)
  "mode": "arc",                   // Optional: linear|arc|orbit|wave|shake|teleport (default: linear)
  "radius": 180,                   // Optional: orbit radius, arc lift height, wave amplitude, or shake magnitude (in 1280x720 px)
  "speed": 2.5,                    // Optional: orbit rad/s, wave Hz, or shake speed
  "duration": 3,                   // REQUIRED: seconds (for orbit, 0 = orbit continuously)
  "delay": 0                       // Optional
}

2. TRANSFORM (ASCII material distortions, shape-to-shape morphing, flips, echoes, scale/rotation/alpha):
{
  "type": "transform",
  "objectId": "obj_id",            // REQUIRED
  "effect": "plasma",              // Optional ASCII effect:
                                   //   Material/wave: plasma, quantum, electric, crystallize, noise, rainbow, invert
                                   //   Disruption: glitch, shatter, pixelate, corrupt, melt, liquify, dissolve, explode
                                   //   Spatial warp: vortex, wormhole, singularity, fractal, inversion
                                   //   Geometric/burst: mirror, flip, pulse, multiply (spawns fading echo copies)
                                   //   Reset: none (restores clean original ASCII art)
  "intensity": 1.0,                // Optional: 0.2-2.0 strength (default 1.0)
  "morphTo": "other_template_id",  // Optional: smoothly morphs this object's ASCII art cell-by-cell into another template!
  "scale": 1.3,                    // Optional: scale multiplier
  "rotation": 45,                  // Optional: degrees
  "alpha": 0.9,                    // Optional: 0.0-1.0
  "duration": 4,                   // REQUIRED: seconds (for timed effects, reverts cleanly after duration; 0 = persistent until effect:"none")
  "delay": 0                       // Optional
}

3. VISUAL (fill color, contrasting glowing borderColor outline, alpha):
{
  "type": "visual",
  "objectId": "obj_id",            // REQUIRED
  "color": "#ff006e",              // Optional: interior hex color
  "borderColor": "#fff3b0",        // Optional: distinct glowing outline/border hex color!
  "alpha": 1.0,                    // Optional: 0.0-1.0
  "duration": 1.5,                 // REQUIRED
  "delay": 0                       // Optional
}

4. FORMATION (choreograph 2+ active objects together into a geometric arrangement):
{
  "type": "formation",
  "objectIds": ["obj1", "obj2", "obj3", "obj4"], // REQUIRED: active object IDs
  "pattern": "circle",             // REQUIRED: circle|ring|line|vertical|grid|v|diagonal|spiral|burst|converge
  "center": {"x": 640, "y": 360},  // REQUIRED: center in 1280x720 coords
  "radius": 240,                   // REQUIRED: spread/radius in 1280x720 px
  "duration": 2.5,                 // REQUIRED: glide duration in seconds
  "stagger": 0.15,                 // Optional: stagger delay between each object in seconds
  "delay": 0                       // Optional
}

5. AUDIO-MAP (bind real-time audio amplitude/velocity directly to an object):
{
  "type": "audio-map",
  "objectId": "obj_id",            // REQUIRED
  "property": "jitter",            // REQUIRED: scale|jitter|alpha|glitch|wave|hue|none
  "intensity": 0.9,                // REQUIRED: 0.1-2.0 (use 0 with "none" to stop)
  "delay": 0                       // Optional
}

CREATIVE GUIDANCE & RULES:
- Draw freely from the entire toolkit so the visuals genuinely evolve across sections:
  * ASCII "effect" transforms (plasma/quantum/electric/crystallize for texture, glitch/shatter/corrupt/pixelate for percussion/cuts, vortex/wormhole/singularity/melt/inversion/fractal for climaxes, mirror/flip/invert/pulse/multiply for accents)
  * "morphTo" shape-to-shape morphs using exact IDs from AVAILABLE TEMPLATES at musical transformations
  * "audio-map" bindings so objects react directly to live audio amplitude and velocity (scale, jitter, glitch, wave, alpha, hue)
  * "formation" events arranging groups into circles, rings, grids, lines, verticals, Vs, diagonals, spirals, bursts, or convergences
  * Varied "move" modes (linear, arc, orbit, wave, shake, teleport) and two-tone "visual" lighting ("color" + "borderColor")
  * Scale, rotation, and alpha tweens wherever they serve the music
- Every objectId MUST reference an active spawned object strictly inside its [spawnAt, despawnAt] window.
- Space events throughout the entire ${metadata.duration}s duration and align dramatic hits to musical landmarks and onset times.

Return 60-90 operation events.`;
}

function buildBackgroundPrompt(metadata, libretto = null, imageList = []) {
  const librettoGuidance = libretto ? `

🎭 LIBRETTO PROVIDED - TEXT CONTENT STRONGLY ENCOURAGED:
Since a libretto narrative has been provided, you SHOULD use CONTENT MODE with text/banner at key moments:
- Display title or key narrative phrases from the libretto
- Use scrolling banners for repeated themes or mantras
- Show section transitions with text labels
- Include at least 2-3 content mode events that reference the libretto narrative
` : '';

  const imageGuidance = imageList.length > 0 ? `

🖼️  DOWNLOADED IMAGES AVAILABLE - IMAGE MODE STRONGLY ENCOURAGED:
${imageList.length} thematic images have been downloaded and are ready for use:
${imageList.map((img, i) => `  ${i + 1}. ${img.filename} - ${img.description || 'Downloaded image'}`).join('\n')}

IMPORTANT: You SHOULD use IMAGE MODE for at least 1-2 background events.
Reference images by their filename in the "path" field: "images/${imageList[0]?.filename}"
Images are thematically relevant to the composition and libretto.
` : '';

  return `Generate background control events for choreography with DYNAMIC visual environments that enhance the composition.

COMPOSITION:
- Duration: ${metadata.duration}s
- BPM: ${metadata.bpm}
- Time Signature: ${metadata.timeSignature}${formatLibrettoContext(libretto)}${librettoGuidance}${imageGuidance}

Generate 3-7 background action events with FIVE MODE TYPES:

1. AUDIO-REACTIVE MODE (dynamic background responding to audio):
{
  "type": "background",
  "mode": "audio-reactive",
  "audioReactive": {
    "sensitivity": 1.0,          // 0.1-5.0: how strongly background reacts
    "colorWheelOffset": 0,       // 0-360: hue rotation in degrees
    "saturation": {
      "min": 50,                 // 0-100: minimum saturation
      "max": 100                 // 0-100: maximum saturation
    },
    "lightness": {
      "min": 10,                 // 0-100: minimum lightness (darker)
      "max": 40                  // 0-100: maximum lightness (brighter)
    },
    "updateRate": 30             // Hz: updates per second (15-60)
  },
  "transition": {
    "duration": 0.5,             // Crossfade duration in seconds
    "easing": "ease-in-out"      // linear|ease-in|ease-out|ease-in-out
  },
  "delay": 0                     // Optional delay
}

2. STATIC MODE (fixed color/pattern background):
{
  "type": "background",
  "mode": "static",
  "static": {
    "color": "#1a1a2e",          // CSS color: hex, rgb, hsl, named
    "pattern": "solid"           // solid|grid|dots|noise
  },
  "transition": {
    "duration": 1.0,
    "easing": "ease-in-out"
  },
  "delay": 0
}

3. CONTENT MODE (text/ASCII art/banner backgrounds):
{
  "type": "background",
  "mode": "content",
  "content": {
    "type": "text",              // text|ascii-art|banner
    "text": "COMPOSITION TITLE", // Text to display
    "position": {
      "x": "center",             // left|center|right
      "y": "center"              // top|center|bottom
    },
    "color": "#FFFFFF",
    "opacity": 0.8               // 0.0-1.0
  },
  "transition": {
    "duration": 0.5,
    "easing": "ease-in"
  },
  "delay": 0
}

// BANNER variant (scrolling text):
{
  "type": "background",
  "mode": "content",
  "content": {
    "type": "banner",
    "banner": {
      "text": "SCROLLING MESSAGE",
      "scrollSpeed": 1.0,        // Speed multiplier
      "repeat": true             // Loop the banner
    },
    "color": "#00ffff",
    "opacity": 0.6
  },
  "transition": {
    "duration": 0.3,
    "easing": "linear"
  }
}

4. IMAGE MODE (display downloaded thematic images):
{
  "type": "background",
  "mode": "image",
  "image": {
    "path": "images/image_001.jpg",  // Relative path to downloaded image
    "fit": "cover",                  // cover|contain|fill|stretch
    "position": {
      "x": "center",                 // left|center|right
      "y": "center"                  // top|center|bottom
    },
    "opacity": 0.7,                  // 0.0-1.0 (lower = more transparent)
    "blur": 0                        // 0-20 pixels (higher = more blur)
  },
  "transition": {
    "duration": 1.5,
    "easing": "ease-in-out"
  },
  "delay": 0
}

5. DISABLED MODE (turn off background):
{
  "type": "background",
  "mode": "disabled",
  "transition": {
    "duration": 2.0,             // Fade to black duration
    "easing": "ease-out"
  }
}

BACKGROUND STORYTELLING & MOOD DESIGN:
Use background changes to create ATMOSPHERIC NARRATIVE and visual depth:

1. AUDIO-REACTIVE DYNAMICS:
   - HIGH intensity sections: high sensitivity (1.5-2.5), bright colors (colorWheelOffset for palette)
   - AMBIENT sections: low sensitivity (0.3-0.8), darker tones (lightness.max: 20-30)
   - CLIMAX moments: maximum saturation (80-100), fast update rate (45-60 Hz)
   - CALM passages: desaturated (30-60), slow update rate (15-30 Hz)
   - COLOR SHIFTS: rotate colorWheelOffset throughout piece (0° → 120° → 240° for RGB cycle)

2. STATIC COLOR PALETTE SHIFTS:
   - Use for dramatic contrast: switch to static during sudden silence or breakdown
   - DARK backgrounds (#0a0a0f, #1a1a2e) for focusing attention on objects
   - COLORED backgrounds (deep blue #1e3a5f, burgundy #4a1a2e) for mood shifts
   - PATTERNS: grid/dots for structured sections, noise for chaotic sections
   - Transition slowly (1.5-3s) for smooth palette changes

3. CONTENT & TEXT INTEGRATION:
   - Display composition title at start (text mode, fade in 2s)
   - Show section names during transitions (text mode, centered)
   - Scrolling banners for repetitive/minimalist sections
   - ASCII art backgrounds for thematic reinforcement
   - Keep opacity 0.3-0.7 to avoid overwhelming foreground objects

4. IMAGE MODE FOR THEMATIC DEPTH:
   - Use downloaded images that relate to the composition's theme or libretto narrative
   - Set opacity 0.5-0.8 to avoid overwhelming ASCII art foreground
   - Use "cover" fit for dramatic full-screen immersion
   - Use "contain" fit to preserve image aspect ratio
   - Apply blur (5-15) for dreamy/ambient sections
   - No blur (0) for sharp, clear imagery during calm moments
   - Lower opacity (0.3-0.5) when ASCII objects are complex/busy
   - Higher opacity (0.6-0.8) when ASCII objects are sparse/minimal
   - Use at key narrative moments that align with image themes

5. DISABLED MODE FOR DRAMA:
   - Fade to black for dramatic pauses or resets
   - Use before major section changes
   - Create negative space for visual impact

6. TRANSITION CHOREOGRAPHY:
   - FAST transitions (0.2-0.5s): sudden mood shifts, percussive changes
   - MEDIUM transitions (0.5-1.5s): standard palette shifts, image changes
   - SLOW transitions (2-4s): gradual atmospheric evolution, fade to black, image crossfades
   - EASING: ease-in for anticipation, ease-out for resolution, linear for mechanical feel

7. MUSICAL & STRUCTURAL ALIGNMENT:
   - Change backgrounds at major section boundaries
   - Sync colorWheelOffset shifts to harmonic modulations
   - Increase sensitivity during buildups
   - Decrease sensitivity during breakdowns

STRATEGIC PLACEMENT:
- Start (0s): Set initial atmosphere (audio-reactive or static)
- Section transitions: Change mode or palette (every 60-120s for 7-8min piece)
- Climax approach: Increase audio-reactive intensity
- Breakdown/ambient: Switch to static or low-sensitivity audio-reactive
- Finale: Dramatic shift (disabled → audio-reactive max sensitivity, or static → black)

Think of background as the EMOTIONAL FOUNDATION and ATMOSPHERIC CONTAINER for the choreography. Your mode changes create the CANVAS MOOD that objects dance within.

Return 3-7 background events strategically placed throughout ${metadata.duration}s duration.`;
}

function buildLibrettoPrompt(name, duration, description, asciiShapes) {
  const shapeDescriptions = asciiShapes.length > 0 ?
    `\n\nASCII ART ELEMENTS:\n${asciiShapes.map((s, i) => `${i + 1}. ${s.id || 'Shape'}: ${s.description || 'Visual element'} (${s.intensity} intensity)`).join('\n')}` :
    '';

  return `You are creating a LIBRETTO (narrative/story) for an audiovisual choreography piece.

COMPOSITION DETAILS:
- Title: ${name}
- Duration: ${duration} seconds
- Description: ${description}${shapeDescriptions}

Your task is to synthesize these inputs into a cohesive NARRATIVE that will guide all other agents in creating the choreography.

Write a plain text narrative that:
1. Captures the ESSENCE and MOOD of the piece
2. Describes the DRAMATIC ARC over the duration (opening, development, climax, resolution)
3. Suggests VISUAL THEMES and MOVEMENT QUALITIES
4. References the ASCII art elements if provided
5. Can be structured as:
   - One unified narrative for the entire piece, OR
   - Multiple narrative blocks for different sections/movements

Keep it concise (200-500 words), poetic, and evocative. This narrative will be shared with all other agents to ensure a unified artistic vision.

Write in present tense, as if describing the piece as it unfolds.`;
}

// ============================================================================
// MAIN MULTI-AGENT GENERATION FUNCTION
// ============================================================================

export async function generateChoreographyMultiAgent(prompt, metadata, description, options, onsetCachePath, outputPath, asciiShapes = []) {
  console.log(chalk.cyan('\n🤖 Multi-Agent Choreography Generation\n'));

  const myAnthropic = getAnthropic();
  const model = myAnthropic("claude-sonnet-4-5");

  // Convert ASCII shapes to template names/descriptions for the AI
  const templateInfo = asciiShapes.length > 0 ?
    asciiShapes.map(shape => `"${shape.id || 'shape'}": ${shape.description || shape.art.substring(0, 50)}`).join(', ') :
    null;

  if (asciiShapes.length > 0) {
    console.log(chalk.green(`🎨 Using ${asciiShapes.length} custom ASCII art shapes for templates`));
  }

  let metadataResult, templatesResult, timelineResult, backgroundResult;
  let validatedChoreography = null;

  // Output directory for agent outputs
  const baseOutputPath = outputPath.replace('.json', '');
  const agentOutputDir = `${baseOutputPath}-agent-outputs`;

  try {
    // Create agent output directory
    await fs.mkdir(agentOutputDir, { recursive: true });

    // ========================================================================
    // AGENT 0: Libretto (narrative/story synthesis)
    // ========================================================================
    let librettoText = null;

    try {
      console.log(chalk.yellow('📖 Agent 0: Generating libretto narrative...'));

      const { textStream: librettoStream } = streamText({
        model,
        prompt: buildLibrettoPrompt(metadata.name || metadata.title, metadata.duration, description, asciiShapes),
        temperature: 0.8,
        maxTokens: 2000
      });

      let librettoChunks = [];
      for await (const chunk of librettoStream) {
        librettoChunks.push(chunk);
      }
      librettoText = librettoChunks.join('');

      // Save libretto
      await fs.writeFile(
        `${agentOutputDir}/00-libretto.txt`,
        librettoText
      );
      console.log(chalk.green('✓ Libretto generated'));
      console.log(chalk.gray(`  💾 Saved: ${agentOutputDir}/00-libretto.txt`));
    } catch (librettoError) {
      console.log(chalk.yellow(`⚠️  Libretto generation failed: ${librettoError.message}`));
      console.log(chalk.gray('   Continuing without libretto...'));
      librettoText = null;
    }

    // ========================================================================
    // AGENT 1: Metadata & Settings
    // ========================================================================
    console.log(chalk.yellow('📝 Agent 1: Generating metadata and settings...'));

    const { partialOutputStream: metadataStream } = streamText({
      model,
      output: Output.object({ schema: buildMetadataSchema() }),
      prompt: buildMetadataPrompt(metadata.name || metadata.title, metadata.duration, metadata.bpm || metadata.tempo, description, librettoText),
      temperature: 0.7,
      maxTokens: 4000
    });

    for await (const partial of metadataStream) {
      metadataResult = partial;
    }

    // SAVE AGENT 1 OUTPUT
    await fs.writeFile(
      `${agentOutputDir}/01-metadata.json`,
      JSON.stringify(metadataResult, null, 2)
    );
    console.log(chalk.green('✓ Metadata generated'));
    console.log(chalk.gray(`  💾 Saved: ${agentOutputDir}/01-metadata.json`));

    // ========================================================================
    // AGENT 2: Templates
    // ========================================================================
    let templates;

    if (asciiShapes.length > 0) {
      // USE LIBRARY ASCII ART - NO LLM NEEDED
      console.log(chalk.yellow(`🎨 Agent 2: Converting ${asciiShapes.length} library ASCII art shapes to templates...`));

      // Map intensity to hex colors (matching play-choreography color scheme)
      const intensityColors = {
        'small': '#4ecdc4',    // cyan-blue
        'medium': '#ff6b35',   // orange-red
        'high': '#e63946',     // bright red
        'max': '#ff00ff'       // magenta (maximum intensity)
      };

      // Map intensity to physics properties
      const intensityPhysics = {
        'small': { mass: 1, friction: 0.8, elasticity: 0.3 },
        'medium': { mass: 2, friction: 0.8, elasticity: 0.3 },
        'high': { mass: 3, friction: 0.8, elasticity: 0.3 },
        'max': { mass: 4, friction: 0.8, elasticity: 0.3 }
      };

      templates = { objects: {} };
      asciiShapes.forEach(shape => {
        const templateName = (shape.id || `shape_${Date.now()}`).replace(/[^a-zA-Z0-9_]/g, '_');
        const shapeLines = shape.art.split('\n');

        // Calculate bounds from ASCII art
        const width = Math.max(...shapeLines.map(line => line.length));
        const height = shapeLines.length;

        templates.objects[templateName] = {
          shape: shapeLines,
          defaultScale: 1,
          defaultColor: intensityColors[shape.intensity] || "#f1faee",
          bounds: {
            width,
            height
          },
          physics: intensityPhysics[shape.intensity] || { mass: 1, friction: 0.8, elasticity: 0.3 },
          description: shape.description || "Custom ASCII art"
        };
      });

      console.log(chalk.green(`✓ Converted ${Object.keys(templates.objects).length} library shapes to templates`));
    } else {
      // NO LIBRARY ART - GENERATE WITH LLM
      console.log(chalk.yellow('🎨 Agent 2: Generating ASCII art templates with AI...'));

      const { partialOutputStream: templatesStream } = streamText({
        model,
        output: Output.object({ schema: buildTemplatesSchema() }),
        prompt: buildTemplatesPrompt(description, templateInfo, librettoText),
        temperature: 0.8,
        maxTokens: 16000
      });

      for await (const partial of templatesStream) {
        templatesResult = partial;
      }

      // SAVE AGENT 2 RAW OUTPUT (before parsing)
      await fs.writeFile(
        `${agentOutputDir}/02-templates-raw.json`,
        JSON.stringify(templatesResult, null, 2)
      );

      // Parse templates string to object with error handling and repair
      try {
        // STRIP OUTER QUOTES if Sonnet 4.5 wrapped the JSON in quotes
        let templateString = templatesResult.templates;
        if (templateString.startsWith('"{') && templateString.endsWith('}"')) {
          templateString = templateString.slice(1, -1); // Remove outer quotes
          templateString = templateString.replace(/\\"/g, '"'); // Unescape inner quotes
        }

        // Try direct parse first
        templates = JSON.parse(templateString);
      } catch (parseError) {
        console.log(chalk.yellow(`⚠️  Initial JSON parse failed: ${parseError.message}`));
        console.log(chalk.yellow('   Attempting JSON repair...'));

        try {
          // Try with JSON repair
          const repairedTemplates = repairJSONEscapes(templatesResult.templates);
          templates = JSON.parse(repairedTemplates);
          console.log(chalk.green('✓ JSON repair successful'));
        } catch (repairError) {
          console.error(chalk.red(`❌ Templates JSON repair failed: ${repairError.message}`));
          // Save failed output for debugging
          await fs.writeFile(
            `${agentOutputDir}/02-templates-FAILED.txt`,
            templatesResult.templates
          );
          throw new Error(`Templates JSON parsing failed: ${repairError.message}`);
        }
      }

      console.log(chalk.green(`✓ Templates generated: ${Object.keys(templates.objects || {}).length} objects`));
    }

    // SAVE AGENT 2 PARSED OUTPUT
    await fs.writeFile(
      `${agentOutputDir}/02-templates-parsed.json`,
      JSON.stringify(templates, null, 2)
    );
    console.log(chalk.gray(`  💾 Saved: ${agentOutputDir}/02-templates-parsed.json`));

    // Image search disabled - requires API integration (Tavily, Unsplash, or Pexels)
    const downloadedImages = [];

    // ========================================================================
    // AGENT 3: Background Events
    // ========================================================================
    if (options.ghostty) {
      console.log(chalk.yellow('🌈 Agent 3: skipped, the Ghostty shader is the background'));
      backgroundResult = {
        backgroundEvents: [{
          label: 'Ghostty shader is the background',
          trigger: { type: 'time', at: 0 },
          actions: [{ type: 'background', mode: 'disabled' }]
        }]
      };
    } else {
      console.log(chalk.yellow('🌈 Agent 3: Generating background events...'));

      const { partialOutputStream: backgroundStream } = streamText({
        model,
        output: Output.object({ schema: buildBackgroundSchema() }),
        prompt: buildBackgroundPrompt(metadataResult.metadata, librettoText, downloadedImages),
        temperature: 0.7,
        maxTokens: 8000
      });

      for await (const partial of backgroundStream) {
        backgroundResult = partial;
      }
    }

    // SAVE AGENT 3 OUTPUT
    await fs.writeFile(
      `${agentOutputDir}/03-background.json`,
      JSON.stringify(backgroundResult, null, 2)
    );
    console.log(chalk.green(`✓ Background events generated: ${backgroundResult.backgroundEvents.length} events`));
    console.log(chalk.gray(`  💾 Saved: ${agentOutputDir}/03-background.json`));

    // ========================================================================
    // AGENT 4a: Lifecycle Events (spawn/despawn)
    // ========================================================================
    console.log(chalk.yellow('⏱️  Agent 4a: Generating lifecycle events (spawn/despawn)...'));

    // Load onset data if available
    let onsetData = null;
    if (onsetCachePath) {
      try {
        const onsetContent = await fs.readFile(onsetCachePath, 'utf-8');
        onsetData = JSON.parse(onsetContent);
      } catch (err) {
        // Onset data optional
      }
    }

    const { elementStream: lifecycleStream } = streamText({
      model,
      output: Output.array({ element: buildLifecycleEventSchema() }),
      prompt: buildLifecyclePrompt(metadataResult.metadata, templates, description, onsetData, backgroundResult, librettoText),
      temperature: 0.7,
      maxTokens: 16000
    });

    const lifecycleEvents = [];
    const spawnedObjectIds = new Set();

    try {
      for await (const event of lifecycleStream) {
        lifecycleEvents.push(event);

        // Track spawned object IDs
        if (event.actions) {
          event.actions.forEach(action => {
            if (action.type === 'spawn' && action.objectId) {
              spawnedObjectIds.add(action.objectId);
            }
          });
        }

        // Debug logging
        console.log(chalk.gray(`\n  Lifecycle Event ${lifecycleEvents.length}: ${event.label}`));
        if (event.actions && event.actions.length > 0) {
          console.log(chalk.gray(`    Actions: ${event.actions.map(a => a.type).join(', ')}`));

          // Show spawn details
          const spawns = event.actions.filter(a => a.type === 'spawn');
          spawns.forEach(spawn => {
            const eff = spawn.effect ? `, effect=${spawn.effect}` : '';
            console.log(chalk.gray(`    → Spawn: id=${spawn.objectId}, template=${spawn.template}, pos=${JSON.stringify(spawn.position)}${eff}`));
          });

          // Show despawn details
          const despawns = event.actions.filter(a => a.type === 'despawn');
          despawns.forEach(despawn => {
            const eff = despawn.effect ? `, effect=${despawn.effect}` : '';
            const dur = despawn.duration !== undefined ? `, duration=${despawn.duration}s` : '';
            console.log(chalk.gray(`    → Despawn: id=${despawn.objectId}${eff}${dur}`));
          });
        }
        process.stdout.write(`\r  ${lifecycleEvents.length} lifecycle events...`);
      }
    } catch (streamError) {
      console.error(chalk.red(`\n❌ Lifecycle streaming error: ${streamError.message}`));
      console.error(chalk.gray(streamError.stack));
      throw streamError;
    }

    console.log(chalk.green(`\n✓ Lifecycle events generated: ${lifecycleEvents.length} events, ${spawnedObjectIds.size} objects spawned`));

    // SAVE AGENT 4a OUTPUT
    await fs.writeFile(
      `${agentOutputDir}/04a-lifecycle.json`,
      JSON.stringify({ lifecycle: lifecycleEvents }, null, 2)
    );
    console.log(chalk.gray(`  💾 Saved: ${agentOutputDir}/04a-lifecycle.json`));

    // ========================================================================
    // AGENT 4b: Operations Events (move/transform/visual)
    // ========================================================================
    console.log(chalk.yellow('🎬 Agent 4b: Generating operations events (move/transform/visual)...'));

    // Build exact per-object lifecycle table (spawnAt, despawnAt, spawn position) for Agent 4b
    const objectLifecycles = new Map();
    for (const evt of lifecycleEvents) {
      const evtTime = typeof evt.trigger?.at === 'number' ? evt.trigger.at : undefined;
      for (const act of (evt.actions || [])) {
        if (act.type === 'spawn' && act.objectId) {
          objectLifecycles.set(act.objectId, {
            objectId: act.objectId,
            template: act.template,
            spawnAt: evtTime !== undefined ? Number((evtTime + (act.delay || 0)).toFixed(2)) : 0,
            despawnAt: undefined,
            position: act.position || null,
          });
        } else if ((act.type === 'despawn' || act.type === 'destroy') && act.objectId && objectLifecycles.has(act.objectId)) {
          objectLifecycles.get(act.objectId).despawnAt = evtTime !== undefined
            ? Number((evtTime + (act.delay || 0)).toFixed(2))
            : undefined;
        }
      }
    }
    const spawnedObjectsList = Array.from(objectLifecycles.values());

    const { elementStream: operationsStream } = streamText({
      model,
      output: Output.array({ element: buildOperationsEventSchema() }),
      prompt: buildOperationsPrompt(metadataResult.metadata, spawnedObjectsList, description, onsetData, backgroundResult, librettoText, templates),
      temperature: 0.7,
      maxTokens: 16000
    });

    const operationsEvents = [];

    try {
      for await (const event of operationsStream) {
        operationsEvents.push(event);

        // Debug logging
        console.log(chalk.gray(`\n  Operations Event ${operationsEvents.length}: ${event.label}`));
        if (event.actions && event.actions.length > 0) {
          console.log(chalk.gray(`    Actions: ${event.actions.map(a => a.type).join(', ')}`));

          // Show operation details
          event.actions.forEach(action => {
            if (action.type === 'move') {
              const modeStr = action.mode ? ` mode=${action.mode}` : '';
              const toStr = action.to ? ` to=${JSON.stringify(action.to)}` : '';
              console.log(chalk.gray(`    → Move: id=${action.objectId}${modeStr}${toStr}, duration=${action.duration}s`));
            } else if (action.type === 'transform') {
              const props = [];
              if (action.effect) props.push(`effect=${action.effect}`);
              if (action.morphTo) props.push(`morphTo=${action.morphTo}`);
              if (action.scale !== undefined) props.push(`scale=${action.scale}`);
              if (action.rotation !== undefined) props.push(`rotation=${action.rotation}°`);
              if (action.alpha !== undefined) props.push(`alpha=${action.alpha}`);
              console.log(chalk.gray(`    → Transform: id=${action.objectId}, ${props.join(', ')}, duration=${action.duration}s`));
            } else if (action.type === 'visual') {
              const props = [];
              if (action.color) props.push(`color=${action.color}`);
              if (action.borderColor) props.push(`border=${action.borderColor}`);
              if (action.alpha !== undefined) props.push(`alpha=${action.alpha}`);
              console.log(chalk.gray(`    → Visual: id=${action.objectId}, ${props.join(', ')}, duration=${action.duration}s`));
            } else if (action.type === 'formation') {
              console.log(chalk.gray(`    → Formation: pattern=${action.pattern}, objs=[${(action.objectIds || []).join(',')}], r=${action.radius}, duration=${action.duration}s`));
            } else if (action.type === 'audio-map') {
              console.log(chalk.gray(`    → AudioMap: id=${action.objectId}, property=${action.property}, intensity=${action.intensity}`));
            }
          });
        }
        process.stdout.write(`\r  ${operationsEvents.length} operations events...`);
      }
    } catch (streamError) {
      console.error(chalk.red(`\n❌ Operations streaming error: ${streamError.message}`));
      console.error(chalk.gray(streamError.stack));
      throw streamError;
    }

    console.log(chalk.green(`\n✓ Operations events generated: ${operationsEvents.length} events`));

    // SAVE AGENT 4b OUTPUT
    await fs.writeFile(
      `${agentOutputDir}/04b-operations.json`,
      JSON.stringify({ operations: operationsEvents }, null, 2)
    );
    console.log(chalk.gray(`  💾 Saved: ${agentOutputDir}/04b-operations.json`));

    // MERGE AGENT 4a + 4b
    const timelineEvents = [...lifecycleEvents, ...operationsEvents];
    timelineResult = { timeline: timelineEvents };

    // SAVE COMBINED TIMELINE
    await fs.writeFile(
      `${agentOutputDir}/04-timeline.json`,
      JSON.stringify(timelineResult, null, 2)
    );
    console.log(chalk.green(`\n✓ Timeline generated: ${lifecycleEvents.length} lifecycle + ${operationsEvents.length} operations = ${timelineEvents.length} total events`));
    console.log(chalk.gray(`  💾 Saved: ${agentOutputDir}/04-timeline.json`));

    // ========================================================================
    // ASSEMBLY: Combine all agent outputs
    // ========================================================================
    console.log(chalk.cyan('\n🔧 Assembling choreography...'));

    // Merge background events into timeline; at identical timestamps run spawns first and despawns last
    const eventPhaseOrder = (evt) => {
      const types = (evt.actions || []).map(a => a.type);
      if (types.includes('spawn')) return 0;
      if (types.includes('background')) return 1;
      if (types.some(t => t === 'move' || t === 'transform' || t === 'visual' || t === 'formation' || t === 'audio-map')) return 2;
      if (types.includes('despawn') || types.includes('destroy')) return 3;
      return 2;
    };
    const completeTimeline = [...timelineResult.timeline, ...backgroundResult.backgroundEvents]
      .sort((a, b) => {
        const timeA = a.trigger?.at ?? a.trigger?.beat ?? 0;
        const timeB = b.trigger?.at ?? b.trigger?.beat ?? 0;
        if (timeA !== timeB) return timeA - timeB;
        return eventPhaseOrder(a) - eventPhaseOrder(b);
      });

    // Construct validated choreography
    validatedChoreography = {
      metadata: {
        ...metadataResult.metadata,
        version: "1.1",
        duration: metadata.duration // Ensure duration matches
      },
      settings: metadataResult.settings || {},
      templates,
      backgroundEvents: backgroundResult?.backgroundEvents || [],
      timeline: completeTimeline
    };

    console.log(chalk.green(`✓ Assembled: ${completeTimeline.length} total timeline events`));

    // SAVE ASSEMBLED CHOREOGRAPHY
    await fs.writeFile(
      `${agentOutputDir}/06-assembled.json`,
      JSON.stringify(validatedChoreography, null, 2)
    );
    console.log(chalk.gray(`  💾 Saved: ${agentOutputDir}/06-assembled.json`));

    // Save final output
    const validatedPath = outputPath.replace('.json', '-validated.json');
    await fs.writeFile(validatedPath, JSON.stringify(validatedChoreography, null, 2));
    console.log(chalk.green(`\n✓ Choreography generation complete!`));
    console.log(chalk.gray(`💾 Saved: ${validatedPath}`));
    console.log(chalk.cyan(`  Final: ${completeTimeline.length} timeline events, ${Object.keys(templates.objects).length} templates`));

    return validatedChoreography;

  } catch (error) {
    console.error(chalk.red(`❌ Multi-agent generation failed: ${error.message}`));

    // Save error details
    try {
      await fs.writeFile(
        `${agentOutputDir}/ERROR.txt`,
        `Error: ${error.message}\n\nStack:\n${error.stack}\n\nPartial Outputs:\n- Metadata: ${metadataResult ? 'SAVED' : 'NOT GENERATED'}\n- Templates: ${templatesResult ? 'SAVED' : 'NOT GENERATED'}\n- Timeline: ${timelineResult ? 'SAVED' : 'NOT GENERATED'}\n- Background: ${backgroundResult ? 'SAVED' : 'NOT GENERATED'}\n- Validated: ${validatedChoreography ? 'SAVED' : 'NOT GENERATED'}`
      );
      console.log(chalk.gray(`  💾 Error details saved: ${agentOutputDir}/ERROR.txt`));
    } catch (saveErr) {
      // Ignore save errors in error handler
    }

    // If we have a validated version, return it
    if (validatedChoreography) {
      console.log(chalk.yellow('   Returning partially completed choreography'));
      return validatedChoreography;
    }

    throw error;
  }
}
