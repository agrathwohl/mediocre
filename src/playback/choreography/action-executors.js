/**
 * Action Executors Module
 * 
 * Executes choreography actions for timeline events.
 * Supports spawn, move, transform, destroy, visual, formation, 
 * audio-map, and background action types.
 * 
 * @module playback/choreography/action-executors
 * 
 * @example
 * import { ActionExecutor } from './action-executors.js';
 * import { TemplateResolver } from './template-resolver.js';
 * 
 * const executor = new ActionExecutor(templateResolver, renderManager);
 * 
 * // Execute spawn action
 * executor.executeSpawn(action, objectPool, activeObjects, audioData);
 * 
 * // Execute move action
 * executor.executeMove(action, objectPool, activeObjects);
 */

import { SCREEN_RESOLUTION } from '../../utils/constants.js';

/**
 * Default screen resolution for coordinate scaling
 * @type {Object}
 */
const DEFAULT_RESOLUTION = SCREEN_RESOLUTION || { width: 1920, height: 1080 };

/**
 * Parse a #RGB or #RRGGBB hex string into { r, g, b }
 * @param {string} hex
 * @returns {{ r: number, g: number, b: number } | null}
 */
function parseHexRgb(hex) {
  if (typeof hex !== 'string' || !hex.startsWith('#')) return null;
  const raw = hex.slice(1);
  if (raw.length === 3) {
    const r = parseInt(raw[0] + raw[0], 16);
    const g = parseInt(raw[1] + raw[1], 16);
    const b = parseInt(raw[2] + raw[2], 16);
    return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? null : { r, g, b };
  }
  if (raw.length === 6) {
    const r = parseInt(raw.slice(0, 2), 16);
    const g = parseInt(raw.slice(2, 4), 16);
    const b = parseInt(raw.slice(4, 6), 16);
    return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? null : { r, g, b };
  }
  return null;
}

/**
 * Resolve a choreography position specification into terminal cell coordinates
 * using the template resolver's unified reference resolution (1280x720 or 1920x1080).
 */
function resolveTerminalCoords(templateResolver, position, termCols, termRows) {
  if (templateResolver && typeof templateResolver.resolvePosition === 'function') {
    return templateResolver.resolvePosition(position, termCols, termRows);
  }
  const ref = templateResolver?.referenceResolution || DEFAULT_RESOLUTION;
  return {
    x: typeof position.x === 'number' ? (position.x / ref.width) * termCols : 0,
    y: typeof position.y === 'number' ? (position.y / ref.height) * termRows : 0,
  };
}

/**
 * ActionExecutor class for executing choreography actions
 */
export class ActionExecutor {
  /**
   * Creates a new ActionExecutor instance
   * @param {TemplateResolver} templateResolver - Template resolver for lookups
   * @param {RenderManager} [renderManager=null] - Optional render manager for background updates
   * @param {Object} [lifecycleIndex=null] - Pre-scanned timeline lifecycle index
   */
  constructor(templateResolver, renderManager = null, lifecycleIndex = null) {
    this.templateResolver = templateResolver;
    this.renderManager = renderManager;
    this.lifecycleIndex = lifecycleIndex;
  }

  /**
   * Updates the pre-scanned timeline lifecycle index
   * @param {Object|null} lifecycleIndex
   */
  setLifecycleIndex(lifecycleIndex) {
    this.lifecycleIndex = lifecycleIndex;
  }

  /**
   * Determines whether a spawned object has a scheduled explicit despawn/destroy
   * at or after spawnTime.
   * @private
   */
  _hasExplicitRemoval(objectId, spawnTime) {
    const idx = this.lifecycleIndex;
    if (!idx) return false;
    const t = typeof spawnTime === 'number' ? spawnTime : 0;

    if (idx.hasUnscheduledDestroyAll) return true;
    if (Array.isArray(idx.destroyAllTimes) && idx.destroyAllTimes.some(dt => dt > t + 1e-6)) {
      return true;
    }

    if (!objectId) return false;
    if (idx.unscheduledDespawnIds?.has(objectId)) return true;
    const times = idx.despawnTimesById?.get(objectId);
    if (Array.isArray(times) && times.some(dt => dt >= t - 1e-6)) {
      return true;
    }
    return false;
  }

  /**
   * Dispatches action execution based on action type
   * 
   * @param {Object} action - Action configuration
   * @param {ObjectPool} objectPool - Object pool for managing objects
   * @param {Map} activeObjects - Map of choreography ID to active objects
   * @param {Object} audioData - Audio analysis data { amplitude, velocity }
   * @param {number} [currentTime=0] - Current choreography time in seconds
   */
  executeAction(action, objectPool, activeObjects, audioData, currentTime = 0) {
    if (!action || !action.type) {
      return;
    }

    switch (action.type) {
      case 'spawn':
        this.executeSpawn(action, objectPool, activeObjects, audioData, currentTime);
        break;
      case 'move':
        this.executeMove(action, objectPool, activeObjects);
        break;
      case 'transform':
        this.executeTransform(action, objectPool, activeObjects);
        break;
      case 'despawn':
      case 'destroy':
        this.executeDestroy(action, objectPool, activeObjects);
        break;
      case 'visual':
        this.executeVisual(action, objectPool, activeObjects);
        break;
      case 'formation':
        this.executeFormation(action, objectPool, activeObjects);
        break;
      case 'audio-map':
        this.executeAudioMap(action, objectPool, activeObjects, audioData);
        break;
      case 'background':
        this.executeBackground(action);
        break;
      default:
        console.warn(`Unknown action type: ${action.type}`);
    }
  }

  /**
   * Gets target objects based on target specification
   * 
   * @param {string} targetId - Target ID ('all' or choreography object ID)
   * @param {ObjectPool} objectPool - Object pool
   * @param {Map} activeObjects - Active objects map
   * @returns {Array} Array of target objects
   */
  getTargets(targetId, objectPool, activeObjects) {
    if (targetId === 'all') {
      return objectPool.getAllObjects();
    } else if (activeObjects.has(targetId)) {
      const obj = activeObjects.get(targetId);
      return obj ? [obj] : [];
    }
    return [];
  }

  /**
   * Executes a spawn action - creates a new object
   * 
   * @param {Object} action - Spawn action configuration
   * @param {ObjectPool} objectPool - Object pool
   * @param {Map} activeObjects - Active objects map
   * @param {Object} audioData - Audio analysis data
   */
  executeSpawn(action, objectPool, activeObjects, audioData, currentTime = 0) {
    if (!action.template) {
      console.warn('Spawn action missing template');
      return;
    }

    // If an object with the same choreography objectId is already alive, remove it
    // before spawning the replacement so it is never orphaned on screen.
    if (action.objectId && activeObjects.has(action.objectId)) {
      const existing = activeObjects.get(action.objectId);
      if (existing && existing.id !== undefined) {
        objectPool.removeObject(existing.id);
      }
      activeObjects.delete(action.objectId);
    }

    const template = this.templateResolver.getTemplate(action.template);
    const artObj = this.templateResolver.convertShapeToArt(template.shape);
    const { amplitude = 0, velocity = 0 } = audioData || {};

    // Determine position using the same unified coordinate space as executeMove
    let x = 0, y = 0;
    if (action.position) {
      const termCols = process.stdout.columns || 80;
      const termRows = process.stdout.rows || 24;
      const resolved = resolveTerminalCoords(this.templateResolver, action.position, termCols, termRows);
      x = resolved.x;
      y = resolved.y;
    }

    // Add object to pool
    const id = objectPool.addObject({
      art: artObj.art,
      x,
      y,
      scale: template.defaultScale || 1,
      rotation: 0,
      amplitude,
      velocity,
      template
    });

    // Track the spawned object
    const newObj = objectPool.getObject(id);
    if (newObj) {
      if (typeof action.maxLifetime === 'number') {
        newObj.maxLifetime = action.maxLifetime;
      } else if (typeof action.lifetime === 'number') {
        newObj.maxLifetime = action.lifetime;
      } else if (this._hasExplicitRemoval(action.objectId, currentTime)) {
        // Choreography explicitly despawns/destroys this object later
        newObj.maxLifetime = Infinity;
      } else {
        // Legacy / unmanaged spawn (no explicit despawn in timeline):
        // Keep finite auto-expiry, extended only enough to finish any later
        // scheduled animations targeting this objectId.
        const baseLifetime = newObj.maxLifetime;
        const lastEnd = action.objectId
          ? this.lifecycleIndex?.lastActivityEndById?.get(action.objectId)
          : undefined;
        if (typeof lastEnd === 'number' && lastEnd > currentTime) {
          newObj.maxLifetime = Math.max(baseLifetime, (lastEnd - currentTime) + 3);
        }
      }
      newObj.alpha = 1;
      newObj.tweens = {};
      newObj.mirrorX = false;
      newObj.flipY = false;
      newObj.borderColor = template?.borderColor || null;
      // Optional entrance reveal effect on spawn
      if (action.effect && String(action.effect).toLowerCase() !== 'none') {
        const entDur = typeof action.duration === 'number' && action.duration > 0 ? action.duration : 0.8;
        newObj.entranceEffect = {
          name: String(action.effect).toLowerCase(),
          duration: entDur,
          elapsed: 0
        };
      }
      // Keep choreographed spawns anchored to their choreographed positions until moved
      newObj.velocityX = 0;
      newObj.velocityY = 0;
      newObj.rotationSpeed = 0;
    }
    if (action.objectId && newObj) {
      activeObjects.set(action.objectId, newObj);
      newObj.choreographyId = action.objectId;
    }
  }

  /**
   * Executes a move action - updates object motion
   * 
   * @param {Object} action - Move action configuration
   * @param {ObjectPool} objectPool - Object pool
   * @param {Map} activeObjects - Active objects map
   */
  executeMove(action, objectPool, activeObjects) {
    // Support objectId as alternative to target
    const targetId = action.target || action.objectId;
    const targets = this.getTargets(targetId, objectPool, activeObjects);

    if (targets.length === 0) {
      return;
    }

    const termCols = process.stdout.columns || 80;
    const termRows = process.stdout.rows || 24;
    const ref = this.templateResolver?.referenceResolution || DEFAULT_RESOLUTION;
    const mode = typeof action.mode === 'string' ? action.mode.toLowerCase() : 'linear';
    const duration = typeof action.duration === 'number' ? action.duration : 1;

    // Rich flat motion modes: linear, arc, orbit, wave, shake, teleport
    if (action.to || action.mode) {
      const dest = action.to ? resolveTerminalCoords(this.templateResolver, action.to, termCols, termRows) : null;
      const scaledRadiusX = typeof action.radius === 'number' ? (action.radius / ref.width) * termCols : null;
      const scaledRadiusY = typeof action.radius === 'number' ? (action.radius / ref.height) * termRows : null;

      for (const obj of targets) {
        // Clear any prior orbit/shake/move when starting a new explicit move
        delete obj.circularMotion;

        if (mode === 'teleport') {
          if (dest) {
            obj.x = dest.x;
            obj.y = dest.y;
          }
          delete obj.moveAnimation;
          continue;
        }

        if (mode === 'orbit') {
          const cx = dest ? dest.x : termCols / 2;
          const cy = dest ? dest.y : termRows / 2;
          const dx = obj.x - cx;
          const dy = (obj.y - cy) * 2; // compensate 2:1 terminal cell aspect
          const currentDist = Math.sqrt(dx * dx + dy * dy);
          const radius = scaledRadiusX ?? (currentDist > 1 ? currentDist : Math.max(6, termCols * 0.15));
          const initialAngle = currentDist > 0.1 ? Math.atan2(dy, dx) : 0;
          const speed = typeof action.speed === 'number' ? action.speed : 2.0;
          delete obj.moveAnimation;
          obj.circularMotion = {
            centerX: cx,
            centerY: cy,
            radius,
            speed,
            angle: initialAngle,
            duration: duration > 0 ? duration : 0,
            elapsed: 0
          };
          continue;
        }

        if (mode === 'shake' || mode === 'jitter') {
          const shakeAmp = scaledRadiusX ?? 3;
          const shakeSpeed = typeof action.speed === 'number' ? action.speed : 24;
          obj.moveAnimation = {
            mode: 'shake',
            startX: obj.x,
            startY: obj.y,
            targetX: dest ? dest.x : obj.x,
            targetY: dest ? dest.y : obj.y,
            amplitudeX: Math.max(1, shakeAmp),
            amplitudeY: Math.max(0.5, (scaledRadiusY ?? shakeAmp * 0.5)),
            speed: shakeSpeed,
            duration: duration > 0 ? duration : 0.6,
            elapsed: 0
          };
          continue;
        }

        if (mode === 'wave') {
          const waveAmp = scaledRadiusY ?? Math.max(2, termRows * 0.08);
          const waveFreq = typeof action.speed === 'number' ? action.speed : 2.0;
          obj.moveAnimation = {
            mode: 'wave',
            startX: obj.x,
            startY: obj.y,
            targetX: dest ? dest.x : obj.x,
            targetY: dest ? dest.y : obj.y,
            waveAmplitude: waveAmp,
            waveFrequency: waveFreq,
            duration: duration > 0 ? duration : 2,
            elapsed: 0
          };
          continue;
        }

        if (mode === 'arc' && dest) {
          const arcLift = scaledRadiusY ?? Math.max(4, termRows * 0.18);
          if (duration <= 0) {
            obj.x = dest.x;
            obj.y = dest.y;
            delete obj.moveAnimation;
          } else {
            obj.moveAnimation = {
              mode: 'arc',
              startX: obj.x,
              startY: obj.y,
              targetX: dest.x,
              targetY: dest.y,
              arcHeight: arcLift,
              duration,
              elapsed: 0
            };
          }
          continue;
        }

        // Default 'linear' glide to destination
        if (dest) {
          if (duration <= 0) {
            obj.x = dest.x;
            obj.y = dest.y;
            delete obj.moveAnimation;
          } else {
            obj.moveAnimation = {
              mode: 'linear',
              startX: obj.x,
              startY: obj.y,
              targetX: dest.x,
              targetY: dest.y,
              duration,
              elapsed: 0
            };
          }
        }
      }
      return;
    }

    // Alternative schema fallback: movement preset or velocity
    if (!action.movement) {
      return;
    }

    for (const obj of targets) {
      if (action.movement.preset) {
        const preset = this.templateResolver.getMovementPreset(action.movement.preset);
        if (preset && preset.type === 'linear') {
          const speed = preset.parameters?.speed || 0.5;
          obj.velocityX = (Math.random() - 0.5) * speed * 10;
          obj.velocityY = (Math.random() - 0.5) * speed * 10;
        } else if (preset && preset.type === 'circular') {
          obj.circularMotion = {
            radius: preset.parameters?.radius || 10,
            speed: preset.parameters?.speed || 1,
            angle: 0
          };
        }
      } else if (action.movement.velocity) {
        obj.velocityX = action.movement.velocity.x || 0;
        obj.velocityY = action.movement.velocity.y || 0;
        if (action.movement.acceleration) {
          obj.accelerationX = action.movement.acceleration.x || 0;
          obj.accelerationY = action.movement.acceleration.y || 0;
        }
      } else if (action.movement.path) {
        const path = action.movement.path;
        if (path && path.length > 0) {
          obj.pathAnimation = {
            points: path,
            startTime: Date.now(),
            currentIndex: 0,
            totalDuration: path[path.length - 1]?.time || 1
          };
        }
      }
    }
  }

  /**
   * Executes a transform action - applies visual transformations
   * 
   * @param {Object} action - Transform action configuration
   * @param {ObjectPool} objectPool - Object pool
   * @param {Map} activeObjects - Active objects map
   */
  executeTransform(action, objectPool, activeObjects) {
    // Support objectId as alternative to target
    const targetId = action.target || action.objectId;
    const targets = this.getTargets(targetId, objectPool, activeObjects);

    if (targets.length === 0) {
      return;
    }

    const duration = typeof action.duration === 'number' ? action.duration : 0;

    // 1. Direct scale/rotation/alpha properties (tweened smoothly over action.duration)
    if (action.scale !== undefined || action.rotation !== undefined || action.alpha !== undefined) {
      for (const obj of targets) {
        obj.tweens = obj.tweens || {};
        if (action.scale !== undefined) {
          if (duration > 0) {
            obj.tweens.scale = {
              start: obj.scale ?? 1,
              target: action.scale,
              duration,
              elapsed: 0
            };
          } else {
            obj.scale = action.scale;
            delete obj.tweens.scale;
          }
        }
        if (action.rotation !== undefined) {
          const targetRad = (action.rotation * Math.PI) / 180; // degrees to radians
          if (duration > 0) {
            obj.tweens.rotation = {
              start: obj.rotation ?? 0,
              target: targetRad,
              duration,
              elapsed: 0
            };
          } else {
            obj.rotation = targetRad;
            delete obj.tweens.rotation;
          }
        }
        if (action.alpha !== undefined) {
          if (duration > 0) {
            obj.tweens.alpha = {
              start: obj.alpha ?? 1,
              target: action.alpha,
              duration,
              elapsed: 0
            };
          } else {
            obj.alpha = action.alpha;
            delete obj.tweens.alpha;
          }
        }
      }
    }

    // 2. Shape-to-shape morphing (morphTo: template name)
    if (typeof action.morphTo === 'string' && action.morphTo.length > 0 && this.templateResolver.hasTemplate(action.morphTo)) {
      const targetTemplate = this.templateResolver.getTemplate(action.morphTo);
      const targetArtObj = this.templateResolver.convertShapeToArt(targetTemplate.shape);
      const morphDur = duration > 0 ? duration : 1.0;
      for (const obj of targets) {
        obj.morphState = {
          fromArt: typeof obj.art === 'string' ? obj.art : (obj.art?.art || ''),
          toArt: targetArtObj.art,
          duration: morphDur,
          elapsed: 0
        };
      }
    }

    // 3. Named ASCII distortion / visual / geometric effect (can combine with scale/rot/alpha/morphTo!)
    if (typeof action.effect === 'string' && action.effect.length > 0) {
      const intensity = typeof action.intensity === 'number' ? action.intensity : 1;
      for (const obj of targets) {
        this.applyTransformationType(obj, action.effect, duration, intensity, objectPool);
      }
    }
  }

  /**
   * Applies a named ASCII transformation / visual effect to an object.
   *
   * @param {Object} obj - Object to transform
   * @param {string} effect - Effect name (case-insensitive)
   * @param {number} [duration=0] - Duration in seconds (0 = persistent until cleared)
   * @param {number} [intensity=1] - Strength multiplier (0.1..2.5)
   * @param {ObjectPool} [objectPool=null] - Pool used by 'multiply' effect
   */
  applyTransformationType(obj, effect, duration = 0, intensity = 1, objectPool = null) {
    const name = String(effect || '').trim().toLowerCase();
    if (!name) return;

    // Clear all active effects and restore original art
    if (name === 'none' || name === 'clear' || name === 'reset') {
      delete obj.activeEffect;
      delete obj._effectCacheKey;
      delete obj._effectCacheArt;
      obj.transformation = null;
      obj.transformProgress = 0;
      obj.exploding = false;
      obj.melting = false;
      obj.glitching = false;
      obj.shattered = false;
      obj.pixelated = false;
      obj.rainbow = false;
      obj.inverted = false;
      obj.mirrorX = false;
      obj.flipY = false;
      if (obj.originalArt) obj.art = obj.originalArt;
      return;
    }

    // Persistent geometric flips (toggle cleanly)
    if (name === 'mirror') {
      obj.mirrorX = !obj.mirrorX;
      return;
    }
    if (name === 'flip') {
      obj.flipY = !obj.flipY;
      return;
    }

    // Echo multiplication: spawn 2-3 drifting translucent afterimages that auto-expire
    if (name === 'multiply') {
      obj.willMultiply = true;
      if (objectPool && obj.id !== undefined) {
        const count = Math.max(1, Math.min(4, Math.round(intensity * 2)));
        const copyDur = duration > 0 ? duration : 2.5;
        const copyIds = objectPool.multiplyObject(obj.id, count, {
          randomPosition: true,
          randomVelocity: false
        });
        copyIds.forEach((cid, idx) => {
          const copy = objectPool.getObject(cid);
          if (!copy) return;
          const angle = (idx / Math.max(1, copyIds.length)) * Math.PI * 2;
          const distX = 6 + idx * 3;
          const distY = 3 + idx * 1.5;
          copy.alpha = (obj.alpha ?? 1) * 0.7;
          copy.maxLifetime = copyDur;
          copy.velocityX = 0;
          copy.velocityY = 0;
          copy.rotationSpeed = 0;
          copy.moveAnimation = {
            mode: 'linear',
            startX: obj.x,
            startY: obj.y,
            targetX: obj.x + Math.cos(angle) * distX,
            targetY: obj.y + Math.sin(angle) * distY,
            duration: copyDur,
            elapsed: 0
          };
          copy.tweens = {
            alpha: { start: copy.alpha, target: 0, duration: copyDur, elapsed: 0 }
          };
        });
      }
      return;
    }

    // Pulse: brief scale punch & return (uses tweens so it's immediately visible)
    if (name === 'pulse') {
      obj.pulsePhase = 0;
      const pulseDur = duration > 0 ? duration : 0.45;
      const baseScale = obj.scale ?? 1;
      obj.tweens = obj.tweens || {};
      obj.tweens.scale = {
        start: baseScale,
        target: Math.min(6, baseScale * (1 + 0.35 * intensity)),
        duration: pulseDur * 0.4,
        elapsed: 0,
        returnTo: baseScale,
        returnDuration: pulseDur * 0.6
      };
      return;
    }

    // Reset per-object stochastic cache so new effect shows immediately
    delete obj._effectCacheKey;
    delete obj._effectCacheArt;

    // Color / hybrid effects
    if (name === 'rainbow') {
      obj.rainbow = true;
      obj.activeEffect = { name: 'rainbow', duration, elapsed: 0, intensity, isExit: false };
      return;
    }
    if (name === 'invert') {
      obj.inverted = !obj.inverted;
      if (obj.inverted && duration > 0) {
        obj.activeEffect = { name: 'invert', duration, elapsed: 0, intensity, isExit: false };
      } else if (!obj.inverted && obj.activeEffect?.name === 'invert') {
        delete obj.activeEffect;
      }
      return;
    }

    // All ASCII distortion effects (timed if duration > 0, persistent if duration <= 0)
    const supported = new Set([
      'explode', 'melt', 'liquify', 'glitch', 'shatter', 'pixelate',
      'corrupt', 'dissolve', 'noise', 'vortex', 'wormhole', 'singularity',
      'plasma', 'quantum', 'electric', 'crystallize', 'fractal',
      'inversion', 'inside-out'
    ]);
    if (!supported.has(name)) {
      return;
    }

    obj.transformation = name;
    obj.transformProgress = 0;
    obj.exploding = name === 'explode';
    obj.melting = name === 'melt' || name === 'liquify';
    obj.glitching = name === 'glitch';
    obj.shattered = name === 'shatter';
    obj.pixelated = name === 'pixelate';
    obj.activeEffect = {
      name,
      duration: duration > 0 ? duration : 0,
      elapsed: 0,
      intensity,
      isExit: false
    };
  }

  /**
   * Executes a destroy/despawn action - removes objects, optionally with dramatic exit effect
   *
   * @param {Object} action - Destroy action configuration
   * @param {ObjectPool} objectPool - Object pool
   * @param {Map} activeObjects - Active objects map
   */
  executeDestroy(action, objectPool, activeObjects) {
    const targetIds = [];
    if (typeof action.target === 'string') targetIds.push(action.target);
    if (typeof action.objectId === 'string') targetIds.push(action.objectId);
    if (Array.isArray(action.targets)) {
      for (const t of action.targets) if (typeof t === 'string') targetIds.push(t);
    }
    if (Array.isArray(action.objectIds)) {
      for (const t of action.objectIds) if (typeof t === 'string') targetIds.push(t);
    }

    const effectName = typeof action.effect === 'string' ? action.effect.trim().toLowerCase() : '';
    const hasExitEffect = effectName.length > 0 && effectName !== 'none';
    const duration = typeof action.duration === 'number'
      ? Math.max(0, action.duration)
      : (hasExitEffect ? 1.0 : 0);

    const removeOrFade = (obj, choreographyId) => {
      if (!obj) return;
      if (duration > 0) {
        obj.tweens = obj.tweens || {};
        obj.tweens.alpha = {
          start: obj.alpha ?? 1,
          target: 0,
          duration,
          elapsed: 0
        };
        if (hasExitEffect && effectName !== 'fade') {
          delete obj._effectCacheKey;
          delete obj._effectCacheArt;
          obj.activeEffect = {
            name: effectName,
            duration,
            elapsed: 0,
            intensity: typeof action.intensity === 'number' ? action.intensity : 1,
            isExit: true
          };
          obj.exploding = effectName === 'explode';
          obj.melting = effectName === 'melt' || effectName === 'liquify';
          obj.shattered = effectName === 'shatter';
          obj.glitching = effectName === 'glitch';
        }
        obj.maxLifetime = (obj.lifetime || 0) + duration;
        if (choreographyId) activeObjects.delete(choreographyId);
      } else {
        if (obj.id !== undefined) {
          objectPool.removeObject(obj.id);
        }
        if (choreographyId) activeObjects.delete(choreographyId);
      }
    };

    if (targetIds.includes('all')) {
      const allObjects = [...objectPool.getAllObjects()];
      if (duration > 0) {
        for (const obj of allObjects) {
          removeOrFade(obj, obj.choreographyId);
        }
      } else {
        for (const obj of allObjects) {
          if (obj.choreographyId) {
            activeObjects.delete(obj.choreographyId);
          }
        }
        objectPool.clear();
      }
      return;
    }

    for (const tid of targetIds) {
      if (activeObjects.has(tid)) {
        const obj = activeObjects.get(tid);
        removeOrFade(obj, tid);
      }
    }
  }

  /**
   * Executes a visual action - updates color, borderColor/glow, and alpha
   *
   * @param {Object} action - Visual action configuration
   * @param {ObjectPool} objectPool - Object pool
   * @param {Map} activeObjects - Active objects map
   */
  executeVisual(action, objectPool, activeObjects) {
    // Support objectId as alternative to target
    const targetId = action.target || action.objectId;
    const targets = this.getTargets(targetId, objectPool, activeObjects);

    if (targets.length === 0) {
      return;
    }

    const duration = typeof action.duration === 'number' ? action.duration : 0;

    const applyColorProp = (obj, prop, tweenKey, hexColor) => {
      const targetRgb = parseHexRgb(hexColor);
      const startRgb = obj[prop] ? parseHexRgb(obj[prop]) : null;
      if (duration > 0 && startRgb && targetRgb) {
        obj.tweens[tweenKey] = {
          startRgb,
          targetRgb,
          targetHex: hexColor,
          duration,
          elapsed: 0
        };
      } else {
        obj[prop] = hexColor;
        delete obj.tweens[tweenKey];
      }
    };

    // Flat color / borderColor / alpha properties (tweened smoothly over action.duration)
    if (action.color || action.borderColor || action.alpha !== undefined) {
      for (const obj of targets) {
        obj.tweens = obj.tweens || {};
        if (action.color) {
          applyColorProp(obj, 'color', 'color', action.color);
        }
        if (action.borderColor) {
          applyColorProp(obj, 'borderColor', 'borderColor', action.borderColor);
        }
        if (action.alpha !== undefined) {
          if (duration > 0) {
            obj.tweens.alpha = {
              start: obj.alpha ?? 1,
              target: action.alpha,
              duration,
              elapsed: 0
            };
          } else {
            obj.alpha = action.alpha;
            delete obj.tweens.alpha;
          }
        }
      }
      return;
    }

    // Alternative schema fallback: changes object
    if (action.changes) {
      for (const obj of targets) {
        obj.tweens = obj.tweens || {};
        if (action.changes.color) {
          applyColorProp(obj, 'color', 'color', action.changes.color);
        }
        const glowHex = action.changes.borderColor || action.changes.glow?.color;
        if (glowHex) {
          applyColorProp(obj, 'borderColor', 'borderColor', glowHex);
        }
        if (action.changes.scale !== undefined) {
          if (duration > 0) {
            obj.tweens.scale = { start: obj.scale ?? 1, target: action.changes.scale, duration, elapsed: 0 };
          } else {
            obj.scale = action.changes.scale;
            delete obj.tweens.scale;
          }
        }
        if (action.changes.rotation !== undefined) {
          const targetRad = (action.changes.rotation * Math.PI) / 180;
          if (duration > 0) {
            obj.tweens.rotation = { start: obj.rotation ?? 0, target: targetRad, duration, elapsed: 0 };
          } else {
            obj.rotation = targetRad;
            delete obj.tweens.rotation;
          }
        }
        if (action.changes.opacity !== undefined) {
          if (duration > 0) {
            obj.tweens.alpha = { start: obj.alpha ?? 1, target: action.changes.opacity, duration, elapsed: 0 };
          } else {
            obj.alpha = action.changes.opacity;
            delete obj.tweens.alpha;
          }
        }
      }
    }
  }

  /**
   * Executes a formation action - arranges multiple objects into geometric patterns
   * with optional stagger delay.
   *
   * Supported patterns: circle, ring, line, horizontal, vertical, column,
   * grid, v, chevron, diagonal, spiral, burst, scatter, converge.
   *
   * @param {Object} action - Formation action configuration
   * @param {ObjectPool} objectPool - Object pool
   * @param {Map} activeObjects - Active objects map
   */
  executeFormation(action, objectPool, activeObjects) {
    const rawIds = Array.isArray(action.objectIds)
      ? action.objectIds
      : (Array.isArray(action.objects) ? action.objects : []);
    const targets = [];
    for (const id of rawIds) {
      if (id === 'all') {
        targets.push(...objectPool.getAllObjects());
      } else if (activeObjects.has(id)) {
        const o = activeObjects.get(id);
        if (o) targets.push(o);
      }
    }
    if (targets.length === 0) return;

    const termCols = process.stdout.columns || 80;
    const termRows = process.stdout.rows || 24;
    const ref = this.templateResolver?.referenceResolution || DEFAULT_RESOLUTION;
    const center = action.center
      ? resolveTerminalCoords(this.templateResolver, action.center, termCols, termRows)
      : { x: termCols / 2, y: termRows / 2 };

    const rawRadius = typeof action.radius === 'number' && action.radius > 0 ? action.radius : 240;
    const rx = (rawRadius / ref.width) * termCols;
    const ry = rx * 0.5; // 2:1 terminal cell aspect ratio so circles look circular
    const duration = typeof action.duration === 'number' ? Math.max(0, action.duration) : 1.5;
    const stagger = typeof action.stagger === 'number' && action.stagger > 0 ? action.stagger : 0;
    const pattern = String(action.pattern || 'circle').trim().toLowerCase();
    const n = targets.length;

    const computePos = (i) => {
      const frac = n > 1 ? i / (n - 1) : 0.5;
      const centered = frac - 0.5; // -0.5 .. +0.5
      switch (pattern) {
        case 'circle':
        case 'ring': {
          const angle = (i / n) * Math.PI * 2 - Math.PI / 2;
          return { x: center.x + Math.cos(angle) * rx, y: center.y + Math.sin(angle) * ry };
        }
        case 'line':
        case 'horizontal':
          return { x: center.x + centered * rx * 2, y: center.y };
        case 'vertical':
        case 'column':
          return { x: center.x, y: center.y + centered * ry * 2 };
        case 'diagonal':
          return { x: center.x + centered * rx * 2, y: center.y + centered * ry * 2 };
        case 'v':
        case 'chevron': {
          const offset = centered * 2; // -1 .. +1
          return {
            x: center.x + offset * rx,
            y: center.y + (Math.abs(offset) - 0.5) * ry * 1.4
          };
        }
        case 'grid': {
          const cols = Math.ceil(Math.sqrt(n));
          const rows = Math.ceil(n / cols);
          const col = i % cols;
          const row = Math.floor(i / cols);
          const gx = cols > 1 ? (col / (cols - 1) - 0.5) * rx * 1.8 : 0;
          const gy = rows > 1 ? (row / (rows - 1) - 0.5) * ry * 1.8 : 0;
          return { x: center.x + gx, y: center.y + gy };
        }
        case 'spiral': {
          const angle = i * 1.15;
          const scale = 0.25 + (i / Math.max(1, n - 1)) * 0.95;
          return {
            x: center.x + Math.cos(angle) * rx * scale,
            y: center.y + Math.sin(angle) * ry * scale
          };
        }
        case 'burst':
        case 'scatter': {
          const angle = (i / n) * Math.PI * 2 + 0.35;
          const boost = 1.25 + ((i % 3) * 0.2);
          return {
            x: center.x + Math.cos(angle) * rx * boost,
            y: center.y + Math.sin(angle) * ry * boost
          };
        }
        case 'converge': {
          const angle = (i / n) * Math.PI * 2;
          return {
            x: center.x + Math.cos(angle) * rx * 0.18,
            y: center.y + Math.sin(angle) * ry * 0.18
          };
        }
        default: {
          const angle = (i / n) * Math.PI * 2;
          return { x: center.x + Math.cos(angle) * rx, y: center.y + Math.sin(angle) * ry };
        }
      }
    };

    targets.forEach((obj, i) => {
      const dest = computePos(i);
      const clampedX = Math.max(2, Math.min(termCols - 2, dest.x));
      const clampedY = Math.max(1, Math.min(termRows - 2, dest.y));
      delete obj.circularMotion;

      if (duration <= 0 && stagger <= 0) {
        obj.x = clampedX;
        obj.y = clampedY;
        delete obj.moveAnimation;
      } else {
        obj.moveAnimation = {
          mode: 'linear',
          startX: obj.x,
          startY: obj.y,
          targetX: clampedX,
          targetY: clampedY,
          duration: Math.max(0.05, duration),
          elapsed: 0,
          delay: i * stagger
        };
      }
    });
  }

  /**
   * Executes an audio-map action - links real-time audio amplitude/velocity
   * to an object's visual/spatial behavior (scale, jitter, alpha, glitch, wave, hue, none).
   *
   * @param {Object} action - Audio-map action configuration
   * @param {ObjectPool} objectPool - Object pool
   * @param {Map} activeObjects - Active objects map
   * @param {Object} audioData - Audio analysis data
   */
  executeAudioMap(action, objectPool, activeObjects, audioData) {
    const targetId = action.target || action.objectId;
    const targets = this.getTargets(targetId, objectPool, activeObjects);
    if (targets.length === 0) return;

    // Support both flat schema { property, intensity } and nested v1.1 { mapping: { amplitude: { property, range } } }
    let prop = typeof action.property === 'string' ? action.property.trim().toLowerCase() : '';
    let intensity = typeof action.intensity === 'number' ? action.intensity : 1;

    if (!prop && action.mapping) {
      const src = action.mapping.amplitude || action.mapping.frequency;
      if (src?.property) {
        prop = String(src.property).trim().toLowerCase();
        if (Array.isArray(src.range) && src.range.length >= 2 && typeof src.range[1] === 'number') {
          intensity = Math.max(0.1, Math.min(2.5, src.range[1]));
        }
      }
    }

    if (!prop) return;
    if (prop === 'color-shift' || prop === 'color') prop = 'hue';

    const validProps = new Set(['scale', 'jitter', 'alpha', 'glitch', 'wave', 'hue', 'none']);
    if (!validProps.has(prop)) return;

    for (const obj of targets) {
      if (prop === 'none' || intensity <= 0) {
        delete obj.audioMap;
      } else {
        obj.audioMap = {
          property: prop,
          intensity: Math.max(0.1, Math.min(2.5, intensity))
        };
      }
    }
  }

  /**
   * Executes a background action - updates background settings
   * 
   * @param {Object} action - Background action configuration
   */
  executeBackground(action) {
    if (!this.renderManager || !this.renderManager.backgroundManager) {
      return; // No render manager available
    }

    // Extract background configuration from action
    const mode = action.mode || this.renderManager.backgroundManager.currentMode;

    // Extract mode-specific config
    let config = {};
    if (mode === 'static' && action.static) {
      config = { ...action.static };
    } else if (mode === 'audio-reactive' && action.audioReactive) {
      config = { ...action.audioReactive };
    } else if (mode === 'content' && action.content) {
      config = { ...action.content };
    }

    // Get transition settings
    const transition = action.transition || { duration: 0.5, easing: 'ease-in-out' };

    // Update background through RenderManager's BackgroundManager
    this.renderManager.backgroundManager.updateBackground(mode, config, transition);
  }
}

export default {
  ActionExecutor
};
