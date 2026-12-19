/**
 * Choreography Manager Module
 * 
 * Main coordinator for choreography playback. Manages timeline processing,
 * background events, object lifecycle, and integrates with all other
 * playback modules.
 * 
 * @module playback/choreography/choreography-manager
 * 
 * @example
 * import { ChoreographyManager } from './choreography-manager.js';
 * 
 * const manager = new ChoreographyManager(choreographyData, renderManager);
 * 
 * // Update each frame
 * manager.update(currentTime, amplitude, velocity);
 * 
 * // Get active objects for rendering
 * const objects = manager.getObjects();
 */

import { TemplateResolver } from './template-resolver.js';
import { TriggerEvaluator } from './trigger-evaluator.js';
import { TimelineProcessor } from './timeline-processor.js';
import { ActionExecutor } from './action-executors.js';
import { ObjectPool } from '../core/object-pool.js';
import { PhysicsEngine } from '../physics/physics-engine.js';
import { MotionController } from '../physics/motion-controller.js';

/**
 * Default object pool capacity
 * @type {number}
 */
const DEFAULT_MAX_OBJECTS = 50;

/**
 * ChoreographyManager class - Main coordinator for choreography playback
 */
export class ChoreographyManager {
  /**
   * Creates a new ChoreographyManager instance
   * 
   * @param {Object} choreographyData - Complete choreography data
   * @param {Object} choreographyData.metadata - Metadata (bpm, fps, etc.)
   * @param {Object} choreographyData.templates - Object and movement templates
   * @param {Array} choreographyData.timeline - Timeline events
   * @param {Array} [choreographyData.backgroundEvents] - Background events
   * @param {Object} choreographyData.settings - Playback settings
   * @param {RenderManager} [renderManager=null] - Optional render manager for background
   * @param {number} [maxObjects=50] - Maximum number of objects
   */
  constructor(choreographyData, renderManager = null, maxObjects = DEFAULT_MAX_OBJECTS) {
    // Store choreography data
    this.data = choreographyData || {};
    this.metadata = this.data.metadata || {};
    this.settings = this.data.settings || {};
    this.tracks = this.data.tracks || [];

    // Initialize sub-modules
    this.templateResolver = new TemplateResolver(
      this.data.templates,
      this.metadata,
      this.data.timeline
    );

    this.triggerEvaluator = new TriggerEvaluator(this.metadata);

    this.timelineProcessor = new TimelineProcessor(
      this.data.timeline,
      this.data.backgroundEvents || []
    );

    this.lifecycleIndex = this.buildObjectLifecycleIndex(this.data.timeline);

    this.actionExecutor = new ActionExecutor(
      this.templateResolver,
      renderManager,
      this.lifecycleIndex
    );

    // Initialize object pool
    this.objectPool = new ObjectPool(maxObjects);

    this.physics = new PhysicsEngine();
    this.motion = new MotionController();

    // Store render manager reference
    this.renderManager = renderManager;

    // Playback state
    this.isPlaying = false;
    this.startTime = null;
    this.currentTime = 0;
    this.lastFrameTime = 0;

    // Statistics
    this.stats = {
      eventsExecuted: 0,
      objectsSpawned: 0,
      objectsDestroyed: 0
    };
  }

  /**
   * Builds a lookup index of explicit despawns/destroys and last scheduled
   * animation activity per objectId so legacy choreographies without explicit
   * despawns still expire objects automatically while explicitly despawned
   * objects survive until their choreographed removal.
   *
   * @param {Array} timeline - Timeline events
   * @returns {Object} Lifecycle index
   */
  buildObjectLifecycleIndex(timeline) {
    const despawnTimesById = new Map();
    const unscheduledDespawnIds = new Set();
    const destroyAllTimes = [];
    let hasUnscheduledDestroyAll = false;
    const lastActivityEndById = new Map();

    const resolveEventTime = (trigger) => {
      if (!trigger || !trigger.type) return null;
      if ((trigger.type === 'time' || trigger.type === 'onset') && typeof trigger.at === 'number') {
        return trigger.at;
      }
      if (trigger.type === 'beat') {
        const measure = Math.max(1, trigger.measure || 1);
        const beat = Math.max(1, trigger.beat || 1);
        return this.triggerEvaluator.getBeatTime(measure, beat);
      }
      return null;
    };

    const collectTargetIds = (action) => {
      const ids = [];
      if (typeof action.target === 'string') ids.push(action.target);
      if (typeof action.objectId === 'string') ids.push(action.objectId);
      if (Array.isArray(action.targets)) {
        for (const t of action.targets) if (typeof t === 'string') ids.push(t);
      }
      if (Array.isArray(action.objectIds)) {
        for (const t of action.objectIds) if (typeof t === 'string') ids.push(t);
      }
      if (Array.isArray(action.objects)) {
        for (const t of action.objects) if (typeof t === 'string') ids.push(t);
      }
      return ids;
    };

    for (const event of timeline || []) {
      const baseTime = resolveEventTime(event?.trigger);
      for (const action of event?.actions || []) {
        if (!action || !action.type) continue;
        const delay = typeof action.delay === 'number' && action.delay > 0 ? action.delay : 0;
        const actionTime = baseTime !== null ? baseTime + delay : null;

        if (action.type === 'despawn' || action.type === 'destroy') {
          const ids = collectTargetIds(action);
          for (const id of ids) {
            if (id === 'all') {
              if (actionTime !== null) {
                destroyAllTimes.push(actionTime);
              } else {
                hasUnscheduledDestroyAll = true;
              }
            } else if (actionTime !== null) {
              if (!despawnTimesById.has(id)) despawnTimesById.set(id, []);
              despawnTimesById.get(id).push(actionTime);
            } else {
              unscheduledDespawnIds.add(id);
            }
          }
        } else if (action.type !== 'spawn' && action.type !== 'background' && actionTime !== null) {
          const dur =
            (typeof action.duration === 'number' ? action.duration : null) ??
            (typeof action.movement?.duration === 'number' ? action.movement.duration : 0);
          const endTime = actionTime + Math.max(0, dur);
          for (const id of collectTargetIds(action)) {
            if (id === 'all') continue;
            const prev = lastActivityEndById.get(id) ?? -Infinity;
            if (endTime > prev) lastActivityEndById.set(id, endTime);
          }
        }
      }
    }

    destroyAllTimes.sort((a, b) => a - b);
    for (const arr of despawnTimesById.values()) {
      arr.sort((a, b) => a - b);
    }

    return {
      despawnTimesById,
      unscheduledDespawnIds,
      destroyAllTimes,
      hasUnscheduledDestroyAll,
      lastActivityEndById,
    };
  }

  /**
   * Starts choreography playback
   */
  start() {
    this.isPlaying = true;
    this.startTime = Date.now();
    this.lastFrameTime = this.startTime;
  }

  /**
   * Stops choreography playback
   */
  stop() {
    this.isPlaying = false;
    this.startTime = null;
  }

  /**
   * Pauses playback (maintains current state)
   */
  pause() {
    this.isPlaying = false;
  }

  /**
   * Resumes playback
   */
  resume() {
    if (this.startTime) {
      this.isPlaying = true;
      this.lastFrameTime = Date.now();
    }
  }

  /**
   * Main update method - call every frame
   * 
   * @param {number} [deltaTime] - Time since last frame (auto-calculated if not provided)
   * @param {Object} audioData - Audio analysis data { amplitude, velocity }
   * @returns {Object} Update result { objects, eventsExecuted, stats }
   */
  update(deltaTime, audioData = {}) {
    if (!this.isPlaying) {
      return this.getState();
    }

    const now = Date.now();
    
    // Calculate delta time and current time
    if (deltaTime === undefined) {
      deltaTime = (now - this.lastFrameTime) / 1000;
    }
    this.lastFrameTime = now;

    // Update current time
    if (this.startTime) {
      this.currentTime = (now - this.startTime) / 1000;
    }

    // Update object lifetimes
    this.objectPool.updateLifetimes(deltaTime);

    // Remove expired objects
    const expiredCount = this.objectPool.removeExpired(this.currentTime);
    if (expiredCount > 0) {
      this.stats.objectsDestroyed += expiredCount;
      this.cleanupActiveObjects();
    }

    // Process timeline events
    const timelineResult = this.timelineProcessor.processTimeline(
      this.currentTime,
      this.triggerEvaluator,
      this.actionExecutor,
      this.objectPool,
      audioData
    );

    // Process background events
    const backgroundResult = this.timelineProcessor.processBackgroundEvents(
      this.currentTime,
      (action) => this.actionExecutor.executeBackground(action)
    );

    for (const obj of this.objectPool.getAllObjects()) {
      this.stepMotion(obj, deltaTime, audioData);
    }

    // Update statistics
    this.stats.eventsExecuted += timelineResult.executedCount + backgroundResult.executedCount;
    this.stats.objectsSpawned = this.objectPool.getObjectCount();

    return {
      objects: this.objectPool.getAllObjects(),
      eventsExecuted: timelineResult.executedCount + backgroundResult.executedCount,
      timelineEvents: timelineResult.events,
      backgroundEvents: backgroundResult.events,
      stats: { ...this.stats },
      currentTime: this.currentTime
    };
  }

  /**
   * Advances one object for this frame: timed moves (linear/arc/wave/shake),
   * circular orbits, path animations, morphing, entrance/active/exit ASCII effects,
   * property tweens (scale/rotation/alpha/color/borderColor), and live audio-map state.
   *
   * @param {Object} obj - Object to move
   * @param {number} deltaTime - Seconds since the last frame
   * @param {number|Object} audioInput - Audio data { amplitude, velocity } or legacy audioVelocity number
   */
  stepMotion(obj, deltaTime, audioInput) {
    const dt = Math.max(0, deltaTime || 0);
    const audioVelocity = typeof audioInput === 'number' ? audioInput : (audioInput?.velocity || 0);
    const audioAmplitude = typeof audioInput === 'object' && audioInput !== null ? (audioInput.amplitude || 0) : 0;
    obj._liveAudioVelocity = audioVelocity;
    obj._liveAudioAmplitude = audioAmplitude;

    const easeInOut = (t) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);

    // 1. Move animations (linear, arc, wave, shake + optional formation stagger delay)
    const move = obj.moveAnimation;
    if (move) {
      if (typeof move.delay === 'number' && move.delay > 0) {
        move.delay -= dt;
        if (move.delay <= 0) {
          // Capture actual starting position right when staggered move begins
          move.startX = obj.x;
          move.startY = obj.y;
          move.delay = 0;
        }
      } else {
        move.elapsed += dt;
        const t = move.duration > 0 ? Math.min(1, move.elapsed / move.duration) : 1;
        const eased = easeInOut(t);
        const baseX = move.startX + (move.targetX - move.startX) * eased;
        const baseY = move.startY + (move.targetY - move.startY) * eased;

        if (move.mode === 'arc') {
          const lift = Math.sin(t * Math.PI) * (move.arcHeight || 6);
          obj.x = baseX;
          obj.y = baseY - lift;
        } else if (move.mode === 'wave') {
          const env = t >= 1 ? 0 : Math.sin(t * Math.PI);
          const wave = Math.sin(move.elapsed * (move.waveFrequency || 2) * Math.PI * 2) * (move.waveAmplitude || 3) * (0.35 + 0.65 * env);
          obj.x = baseX;
          obj.y = baseY + wave;
        } else if (move.mode === 'shake') {
          const decay = 1 - t;
          const phase = move.elapsed * (move.speed || 24);
          obj.x = baseX + Math.sin(phase) * (move.amplitudeX || 3) * decay;
          obj.y = baseY + Math.cos(phase * 1.37) * (move.amplitudeY || 1.5) * decay;
        } else {
          obj.x = baseX;
          obj.y = baseY;
        }

        if (t >= 1) {
          obj.x = move.targetX;
          obj.y = move.targetY;
          delete obj.moveAnimation;
        }
      }
    }

    // 2. Property tweens (scale with optional pulse return, rotation, alpha, color, borderColor)
    if (obj.tweens) {
      for (const prop of ['scale', 'rotation', 'alpha']) {
        const tw = obj.tweens[prop];
        if (!tw) continue;
        tw.elapsed += dt;
        const t = tw.duration > 0 ? Math.min(1, tw.elapsed / tw.duration) : 1;
        const eased = easeInOut(t);
        obj[prop] = tw.start + (tw.target - tw.start) * eased;
        if (t >= 1) {
          if (tw.returnTo !== undefined) {
            obj.tweens[prop] = {
              start: tw.target,
              target: tw.returnTo,
              duration: tw.returnDuration || tw.duration,
              elapsed: 0
            };
          } else {
            delete obj.tweens[prop];
          }
        }
      }

      for (const [tweenKey, propName] of [['color', 'color'], ['borderColor', 'borderColor']]) {
        const ctw = obj.tweens[tweenKey];
        if (!ctw) continue;
        ctw.elapsed += dt;
        const t = ctw.duration > 0 ? Math.min(1, ctw.elapsed / ctw.duration) : 1;
        const eased = easeInOut(t);
        if (t >= 1) {
          obj[propName] = ctw.targetHex;
          delete obj.tweens[tweenKey];
        } else {
          const r = Math.round(ctw.startRgb.r + (ctw.targetRgb.r - ctw.startRgb.r) * eased);
          const g = Math.round(ctw.startRgb.g + (ctw.targetRgb.g - ctw.startRgb.g) * eased);
          const b = Math.round(ctw.startRgb.b + (ctw.targetRgb.b - ctw.startRgb.b) * eased);
          obj[propName] = '#' + [r, g, b].map(v => Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0')).join('');
        }
      }
    }

    // 3. Shape-to-shape morphing progression
    if (obj.morphState) {
      obj.morphState.elapsed += dt;
      if (obj.morphState.elapsed >= obj.morphState.duration) {
        obj.art = obj.morphState.toArt;
        obj.originalArt = obj.morphState.toArt;
        delete obj.morphState;
        delete obj._effectCacheKey;
        delete obj._effectCacheArt;
      }
    }

    // 4. Entrance reveal progression
    if (obj.entranceEffect) {
      obj.entranceEffect.elapsed += dt;
      if (obj.entranceEffect.elapsed >= obj.entranceEffect.duration) {
        delete obj.entranceEffect;
      }
    }

    // 5. Active ASCII effect progression & expiry
    if (obj.activeEffect) {
      const ae = obj.activeEffect;
      ae.elapsed += dt;
      if (ae.duration > 0) {
        obj.transformProgress = Math.min(1, ae.elapsed / ae.duration);
      } else {
        obj.transformProgress = 0.5;
      }

      // Subtle motion accompaniments for exit/destructive physics effects
      if (ae.isExit && (ae.name === 'melt' || ae.name === 'liquify')) {
        obj.y += dt * 3.5 * (ae.intensity ?? 1);
      } else if (ae.name === 'shatter') {
        const phase = ae.elapsed * 30;
        obj.x += Math.sin(phase) * 0.25;
      }

      if (!ae.isExit && ae.duration > 0 && ae.elapsed >= ae.duration) {
        const ended = ae.name;
        delete obj.activeEffect;
        delete obj._effectCacheKey;
        delete obj._effectCacheArt;
        obj.transformation = null;
        obj.transformProgress = 0;
        if (ended === 'explode') obj.exploding = false;
        if (ended === 'melt' || ended === 'liquify') obj.melting = false;
        if (ended === 'glitch') obj.glitching = false;
        if (ended === 'shatter') obj.shattered = false;
        if (ended === 'pixelate') obj.pixelated = false;
        if (ended === 'rainbow') obj.rainbow = false;
        if (ended === 'invert') obj.inverted = false;
      }
    }

    // 6. Circular orbit motion (with optional timed duration expiry)
    if (obj.circularMotion) {
      this.motion.applyCircularMotion(obj, dt, undefined, undefined, process.stdout.columns || 80, process.stdout.rows || 24);
      if (obj.circularMotion.duration > 0) {
        obj.circularMotion.elapsed = (obj.circularMotion.elapsed || 0) + dt;
        if (obj.circularMotion.elapsed >= obj.circularMotion.duration) {
          delete obj.circularMotion;
        }
      }
    }

    this.motion.applyPathAnimation(obj, dt);
    this.physics.applyFriction(obj, dt);
    this.physics.updatePosition(obj, dt, audioVelocity);
    this.physics.updateRotation(obj, dt, audioVelocity);
  }

  /**
   * Gets the current playback state
   *
   * @returns {Object} Current state
   */
  getState() {
    return {
      isPlaying: this.isPlaying,
      currentTime: this.currentTime,
      objects: this.objectPool.getAllObjects(),
      stats: { ...this.stats },
      processorStats: this.timelineProcessor.getStats()
    };
  }

  /**
   * Gets all active objects for rendering
   * 
   * @returns {Array} Array of active objects
   */
  getObjects() {
    return this.objectPool.getAllObjects();
  }

  /**
   * Gets object count
   * 
   * @returns {number} Number of objects
   */
  getObjectCount() {
    return this.objectPool.getObjectCount();
  }

  /**
   * Deterministically seeks forward or backward to any timestamp by resetting
   * playback state and replaying chronological event boundaries, delayed actions,
   * object lifetimes, and motion up to targetTime.
   *
   * @param {number} targetTime - Target timestamp in seconds
   * @param {Object} [options={}]
   * @param {Function} [options.getAudioData] - Optional (timeSec) => { amplitude, velocity }
   * @param {number} [options.stepSize=0.25] - Max simulation slice (seconds) while objects are active
   * @returns {Object} Resulting playback state at targetTime
   */
  seekTo(targetTime, options = {}) {
    const { getAudioData = null, stepSize = 0.25 } = options;
    const duration = this.metadata?.duration;
    let target = Math.max(0, Number.isFinite(targetTime) ? targetTime : 0);
    if (typeof duration === 'number' && duration > 0) {
      target = Math.min(duration, target);
    }

    const wasPlaying = this.isPlaying;

    // Reset all mutable state cleanly before replay
    this.objectPool.clear();
    this.objectPool.nextId = 0;
    this.timelineProcessor.reset();
    this.triggerEvaluator.resetLoops();
    if (this.renderManager?.backgroundManager?.reset) {
      this.renderManager.backgroundManager.reset();
    }
    this.stats = {
      eventsExecuted: 0,
      objectsSpawned: 0,
      objectsDestroyed: 0
    };
    this.currentTime = 0;

    // Collect sorted unique event timestamps in (0, target]
    const checkpointSet = new Set();
    const recordTriggerTime = (trigger) => {
      if (!trigger || !trigger.type) return;
      let t = null;
      if ((trigger.type === 'time' || trigger.type === 'onset') && typeof trigger.at === 'number') {
        t = trigger.at;
      } else if (trigger.type === 'beat') {
        const measure = Math.max(1, trigger.measure || 1);
        const beat = Math.max(1, trigger.beat || 1);
        t = this.triggerEvaluator.getBeatTime(measure, beat);
      }
      if (t !== null && t > 0 && t <= target) {
        checkpointSet.add(t);
      }
    };

    for (const event of this.data.timeline || []) {
      recordTriggerTime(event?.trigger);
    }
    for (const event of this.data.backgroundEvents || []) {
      recordTriggerTime(event?.trigger);
    }
    const checkpoints = Array.from(checkpointSet).sort((a, b) => a - b);

    const sampleAudio = (simTime) =>
      getAudioData ? (getAudioData(simTime) || { amplitude: 0, velocity: 0 }) : { amplitude: 0, velocity: 0 };

    const processAt = (simTime, audioData) => {
      this.currentTime = simTime;
      const timelineResult = this.timelineProcessor.processTimeline(
        simTime,
        this.triggerEvaluator,
        this.actionExecutor,
        this.objectPool,
        audioData
      );
      const backgroundResult = this.timelineProcessor.processBackgroundEvents(
        simTime,
        (action) => this.actionExecutor.executeBackground(action)
      );
      if (this.renderManager?.backgroundManager?.commitTransition) {
        this.renderManager.backgroundManager.commitTransition();
      }
      this.stats.eventsExecuted += timelineResult.executedCount + backgroundResult.executedCount;
      this.stats.objectsSpawned = this.objectPool.getObjectCount();
    };

    const advancePhysics = (fromTime, toTime) => {
      const dt = toTime - fromTime;
      if (dt <= 0) return;
      this.currentTime = toTime;
      const audioData = sampleAudio(toTime);
      this.objectPool.updateLifetimes(dt);
      const expiredCount = this.objectPool.removeExpired(toTime);
      if (expiredCount > 0) {
        this.stats.objectsDestroyed += expiredCount;
        this.cleanupActiveObjects();
      }
      for (const obj of this.objectPool.getAllObjects()) {
        this.stepMotion(obj, dt, audioData);
      }
    };

    // Execute all t = 0 events first
    processAt(0, sampleAudio(0));

    let cursor = 0;
    let cpIdx = 0;
    const EPS = 1e-6;
    const maxSlice = Math.max(0.05, stepSize);

    while (cursor < target - EPS) {
      while (cpIdx < checkpoints.length && checkpoints[cpIdx] <= cursor + EPS) {
        cpIdx++;
      }

      // Next boundary is the earliest of: next timeline checkpoint, earliest pending delayed action, or target
      let nextStop = target;
      if (cpIdx < checkpoints.length && checkpoints[cpIdx] < nextStop) {
        nextStop = checkpoints[cpIdx];
      }
      for (const item of this.timelineProcessor.pendingActions) {
        if (item.executeAt > cursor + EPS && item.executeAt < nextStop) {
          nextStop = item.executeAt;
        }
      }

      // Advance smoothly to nextStop (jump directly when no objects exist)
      if (this.objectPool.getObjectCount() === 0) {
        cursor = nextStop;
      } else {
        while (cursor < nextStop - EPS) {
          const step = Math.min(maxSlice, nextStop - cursor);
          const nextCursor = Math.min(nextStop, cursor + step);
          advancePhysics(cursor, nextCursor);
          cursor = nextCursor;
        }
      }

      processAt(cursor, sampleAudio(cursor));
    }

    const now = Date.now();
    this.currentTime = target;
    this.isPlaying = wasPlaying;
    this.startTime = wasPlaying ? now - Math.round(target * 1000) : null;
    this.lastFrameTime = now;
    this.stats.objectsSpawned = this.objectPool.getObjectCount();

    return this.getState();
  }

  /**
   * Skips to a specific time in the choreography
   *
   * @param {number} targetTime - Time to skip to (in seconds)
   */
  skipTo(targetTime) {
    return this.seekTo(targetTime);
  }

  /**
   * Resets the choreography to initial state
   */
  reset() {
    this.stop();
    this.objectPool.clear();
    this.timelineProcessor.reset();
    this.triggerEvaluator.resetLoops();
    this.currentTime = 0;
    this.stats = {
      eventsExecuted: 0,
      objectsSpawned: 0,
      objectsDestroyed: 0
    };
  }

  /**
   * Cleans up active object references for objects that no longer exist
   */
  cleanupActiveObjects() {
    const activeObjects = this.timelineProcessor.getAllActiveObjects();
    const existingIds = new Set(
      this.objectPool.getAllObjects().map(obj => obj.id)
    );

    // Remove references to deleted objects
    for (const [choreographyId, obj] of activeObjects) {
      if (!existingIds.has(obj.id)) {
        this.timelineProcessor.unregisterActiveObject(choreographyId);
      }
    }
  }

  /**
   * Gets the next upcoming event
   * 
   * @returns {Object|null} Next event or null
   */
  getNextEvent() {
    return this.timelineProcessor.getNextEvent(this.currentTime);
  }

  /**
   * Gets time until next event
   * 
   * @returns {number|null} Time in seconds or null
   */
  getTimeUntilNextEvent() {
    return this.timelineProcessor.getTimeUntilNextEvent(this.currentTime);
  }

  /**
   * Gets comprehensive statistics
   * 
   * @returns {Object} Statistics
   */
  getStats() {
    return {
      playback: {
        isPlaying: this.isPlaying,
        currentTime: this.currentTime,
        duration: this.metadata.duration || 0
      },
      objects: this.objectPool.getStats(),
      events: this.timelineProcessor.getStats(),
      performance: { ...this.stats }
    };
  }

  /**
   * Updates choreography data (useful for live editing)
   * 
   * @param {Object} newData - New choreography data
   */
  updateChoreography(newData) {
    this.data = newData || {};
    this.metadata = this.data.metadata || {};
    this.settings = this.data.settings || {};

    // Update sub-modules
    this.templateResolver.updateTemplates(this.data.templates);
    this.triggerEvaluator.updateBpm(this.metadata.bpm || 120);
    this.timelineProcessor.updateEvents(
      this.data.timeline,
      this.data.backgroundEvents
    );
    this.lifecycleIndex = this.buildObjectLifecycleIndex(this.data.timeline);
    this.actionExecutor.setLifecycleIndex(this.lifecycleIndex);
  }

  /**
   * Gets a template by name
   * 
   * @param {string} name - Template name
   * @returns {Object} Template
   */
  getTemplate(name) {
    return this.templateResolver.getTemplate(name);
  }

  /**
   * Gets all template names
   * 
   * @returns {Array} Template names
   */
  getTemplateNames() {
    return this.templateResolver.getTemplateNames();
  }

  /**
   * Gets movement preset names
   * 
   * @returns {Array} Preset names
   */
  getMovementPresetNames() {
    return this.templateResolver.getMovementPresetNames();
  }

  /**
   * Checks if choreography is at the end
   * 
   * @returns {boolean} True if at or past end
   */
  isAtEnd() {
    const duration = this.metadata.duration;
    if (!duration) return false;
    return this.currentTime >= duration;
  }

  /**
   * Gets progress through choreography (0-1)
   * 
   * @returns {number} Progress ratio
   */
  getProgress() {
    const duration = this.metadata.duration;
    if (!duration || duration === 0) return 0;
    return Math.min(1, Math.max(0, this.currentTime / duration));
  }
}

export default {
  ChoreographyManager,
  DEFAULT_MAX_OBJECTS
};
