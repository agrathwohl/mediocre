/**
 * WebGateController — Browser-driven Human-in-the-Middle (HITM) Gate Controller.
 *
 * Drop-in sibling to `GateController` (same 4 async orchestrator methods + close())
 * PLUS 3 extended studio hooks:
 *   - `onBlueprint({ research, drumPrescription, movementPlan, segmentPlan, movement })`
 *   - `onSegment({ segIndex, totalSegments, partialAbc, segmentPlan })`
 *   - `onSc3Mix({ parsedData, mixPlan, companionCtx })`
 *
 * Publishes `pendingGate` over a shared `GateBridge` (wired into `src/console/server.js`)
 * and resolves when the browser UI POSTs to `/api/gate/:id/resolve`.
 */

import fs from 'fs';
import { EventEmitter } from 'events';
import { CheckpointManager } from './checkpoint-manager.js';
import { wishes as runWishes } from '../utils/wishes.js';

/**
 * Shared bridge between CLI pipeline and localhost Web Console SSE/REST server.
 */
export class GateBridge extends EventEmitter {
  constructor() {
    super();
    /** @type {'autopilot' | 'copilot' | 'step'} */
    this.autonomyMode = 'copilot';
    this.pauseAtNextBoundary = false;
    /** @type {Map<string, { gate: any, resolve: Function }>} */
    this.pending = new Map();
  }

  setAutonomyMode(mode) {
    if (['autopilot', 'copilot', 'step'].includes(mode)) {
      this.autonomyMode = mode;
      this.emit('mode', this.getStatus());
      // If user switches to autopilot while paused, auto-approve pending gates cleanly
      if (mode === 'autopilot') {
        for (const [id, entry] of this.pending.entries()) {
          this.pending.delete(id);
          entry.resolve({ action: 'approve' });
        }
        this.emit('gate_cleared', { reason: 'autopilot' });
      }
    }
    return this.getStatus();
  }

  setPauseAtNextBoundary(flag) {
    this.pauseAtNextBoundary = Boolean(flag);
    this.emit('mode', this.getStatus());
    return this.getStatus();
  }

  getStatus() {
    const activeGates = [...this.pending.values()].map((e) => e.gate);
    return {
      autonomyMode: this.autonomyMode,
      pauseAtNextBoundary: this.pauseAtNextBoundary,
      pendingGate: activeGates[0] || null,
      pendingCount: activeGates.length,
    };
  }

  /**
   * Pause the CLI until resolved by the browser UI.
   */
  waitForHuman(gatePayload) {
    const id = `gate-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const gate = { id, createdAt: new Date().toISOString(), ...gatePayload };
    this.pauseAtNextBoundary = false;
    return new Promise((resolve) => {
      this.pending.set(id, { gate, resolve });
      this.emit('gate_opened', gate);
    });
  }

  resolveGate(gateId, resolution) {
    const entry = this.pending.get(gateId);
    if (!entry) return false;
    this.pending.delete(gateId);
    this.emit('gate_resolved', { id: gateId, resolution });
    entry.resolve(resolution || { action: 'approve' });
    return true;
  }

  cancelAll(action = 'approve') {
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      entry.resolve({ action });
    }
    this.emit('gate_cleared', { reason: action });
  }
}

export const sharedGateBridge = new GateBridge();

export class WebGateController {
  /**
   * @param {Object} [options]
   * @param {string} [options.abcFilePath]
   * @param {GateBridge} [options.bridge]
   */
  constructor({ abcFilePath = null, bridge = sharedGateBridge, wishes = runWishes } = {}) {
    this.wishes = wishes;
    this.abcFilePath = abcFilePath;
    this.bridge = bridge;
    this.checkpointManager = abcFilePath ? new CheckpointManager(abcFilePath) : null;
    this.checkpoints = [];
    this.humanDirectives = [];
  }

  /** The file that holds the score after `pass` review passes, so the browser can open the version a gate is about */
  _version(pass) {
    if (!this.abcFilePath) return null;
    const file = pass > 0 ? this.abcFilePath.replace(/\.abc$/, `_iter${pass}.abc`) : this.abcFilePath;
    return fs.existsSync(file) ? file : this.abcFilePath;
  }

  /** Asked by the listener about this movement, and not given to the composer yet */
  _asked() {
    return this.wishes.waiting('review', Number(/_mvt(\d+)-/.exec(this.abcFilePath || '')?.[1]) || null).length;
  }

  _shouldPause(gateType) {
    if (this.bridge.pauseAtNextBoundary) return true;
    if (this.bridge.autonomyMode === 'autopilot') return false;
    if (this.bridge.autonomyMode === 'step') return true;
    // Co-Pilot pauses at high-leverage studio gates: Blueprint, Agent Output (QA), Done, Max Iters, SC3 Mix
    return ['blueprint', 'agent_output', 'done', 'max_iterations', 'sc3_mix'].includes(gateType);
  }

  async onBlueprint({ research = null, drumPrescription = null, movementPlan = null, segmentPlan = null, movement = 1 }) {
    if (!this._shouldPause('blueprint')) return { action: 'approve' };
    const res = await this.bridge.waitForHuman({
      gateType: 'blueprint',
      title: `Gate A · Blueprint Review (Movement ${movement})`,
      movement,
      summary: segmentPlan
        ? `${segmentPlan.title || `Movement ${movement}`} — ${segmentPlan.voices?.length || 0} voices × ${segmentPlan.segments?.length || 0} segments`
        : 'Review movement arc, drum kit, voice roster, and segment plan before composing',
      payload: { drumPrescription, movementPlan, segmentPlan, hasResearch: Boolean(research) },
    });
    if (res.directive) {
      this.humanDirectives.push({ type: 'blueprint_edit', iteration: 0, directive: res.directive, timestamp: Date.now() });
    }
    return res;
  }

  async onSegment({ segIndex, totalSegments, segName, partialAbc, segmentPlan }) {
    if (!this._shouldPause('segment')) return { action: 'approve' };
    const res = await this.bridge.waitForHuman({
      gateType: 'segment',
      title: `Gate B · Segment ${segIndex}/${totalSegments} Check-In`,
      summary: `Completed "${segName}" — inspect engraved bars or redirect before Segment ${segIndex + 1}`,
      payload: { segIndex, totalSegments, segName, barCount: segmentPlan?.segments?.[segIndex - 1]?.bars || null, abcLength: partialAbc?.length || 0, versionPath: this.abcFilePath?.replace(/\.abc$/, '_partial.abc') || null },
    });
    if (res.directive) {
      this.humanDirectives.push({ type: 'segment_redirect', iteration: segIndex, directive: res.directive, timestamp: Date.now() });
    }
    return res;
  }

  async onDecision(decision, context) {
    if (!this._shouldPause('decision')) return { action: 'approve' };
    const res = await this.bridge.waitForHuman({
      gateType: 'decision',
      title: `Gate C1 · Orchestrator Decision (Iter ${context.iteration + 1}/${context.maxIterations})`,
      summary: decision.action === 'done'
        ? 'Orchestrator recommends finishing refinement'
        : `Invoke ${decision.agent} — ${(decision.directive || '').slice(0, 160)}`,
      payload: {
        decision,
        iteration: context.iteration,
        maxIterations: context.maxIterations,
        lastQaResult: context.lastQaResult || null,
        abcFilePath: this.abcFilePath,
        versionPath: this._version(context.iteration),
      },
    });
    if (res.directive) {
      this.humanDirectives.push({ type: 'decision_redirect', iteration: context.iteration, directive: res.directive, timestamp: Date.now() });
    }
    return res;
  }

  async onDone(finalAbc, qaResult, iterations) {
    if (!this._shouldPause('done')) return this._asked() ? { action: 'reject' } : { action: 'approve' };   // the next decision gets the wishes
    const res = await this.bridge.waitForHuman({
      gateType: 'done',
      title: `Gate C2 · Orchestrator Claims Done (After ${iterations} Iter)`,
      summary: qaResult?.summary || 'Approve final score or push for another refinement pass',
      payload: { iterations, qaResult, abcFilePath: this.abcFilePath, versionPath: this._version(iterations) },
    });
    if (res.action === 'reject' || res.action === 'direct') {
      this.humanDirectives.push({ type: 'override_done', iteration: iterations, directive: res.directive || 'Continue improving', timestamp: Date.now() });
    }
    return res;
  }

  async onAgentOutput(newAbc, qaResult, iteration, context) {
    this.checkpoints.push({
      iteration,
      qaScores: qaResult?.scores || null,
      verdict: qaResult?.verdict || null,
      timestamp: Date.now(),
    });
    if (!this._shouldPause('agent_output')) return { action: 'approve' };
    const res = await this.bridge.waitForHuman({
      gateType: 'agent_output',
      title: `Gate C3 · Review Iteration ${iteration + 1} Output & QA`,
      summary: qaResult?.summary || `Review ${context?.decision?.agent || 'worker'} pass`,
      payload: {
        iteration,
        decision: context?.decision || null,
        qaResult,
        abcFilePath: this.abcFilePath,
        versionPath: this._version(iteration + 1),
      },
    });
    if (res.directive) {
      this.humanDirectives.push({ type: 'agent_feedback', iteration, directive: res.directive, timestamp: Date.now() });
    }
    return res;
  }

  async onMaxIterations(currentAbc, qaResult, iterations) {
    if (!this._shouldPause('max_iterations')) return this._asked() ? { action: 'approve', extend: 1 } : { action: 'approve' };
    const res = await this.bridge.waitForHuman({
      gateType: 'max_iterations',
      title: `Gate C4 · Max Iterations Reached (${iterations})`,
      summary: 'Accept best iteration, extend iteration budget, or redirect',
      payload: { iterations, qaResult, abcFilePath: this.abcFilePath, versionPath: this._version(iterations) },
    });
    if (res.directive) {
      this.humanDirectives.push({ type: 'max_iterations_feedback', iteration: iterations, directive: res.directive, timestamp: Date.now() });
    }
    return res;
  }

  async onSc3Mix({ parsedData, mixPlan, companionCtx }) {
    if (!this._shouldPause('sc3_mix')) return { action: 'approve' };
    const res = await this.bridge.waitForHuman({
      gateType: 'sc3_mix',
      title: `Gate D · SuperCollider 24-bit Mixing Desk (${parsedData.title})`,
      summary: `${mixPlan.voices?.length || 0} channels · ${mixPlan.globalProfile?.fxStyle} · ${mixPlan.timeCues?.length || 0} Sec. 6 cues`,
      payload: {
        stem: parsedData.title,
        numVoices: parsedData.numVoices,
        durationSec: parsedData.durationSec,
        mixPlan,
        section6Text: companionCtx?.section6Text || '',
      },
    });
    if (res.directive) {
      this.humanDirectives.push({ type: 'sc3_mix_feedback', iteration: 0, directive: res.directive, timestamp: Date.now() });
    }
    return res;
  }

  getDirectives() { return this.humanDirectives; }
  getCheckpoints() { return this.checkpoints; }
  close() {
    // Keep server alive across movements; only cancel stale gates on explicit teardown
  }
}
