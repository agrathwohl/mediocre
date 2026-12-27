import { describe, test, expect } from '@jest/globals';
import { GateBridge, WebGateController } from '../../src/control/web-gate-controller.js';

describe('WebGateController & GateBridge Autonomy Modes', () => {
  test('autopilot auto-approves gates without blocking unless pauseAtNextBoundary is armed', async () => {
    const bridge = new GateBridge();
    bridge.setAutonomyMode('autopilot');
    const ctrl = new WebGateController({ bridge });

    const r1 = await ctrl.onBlueprint({ movement: 1 });
    expect(r1.action).toBe('approve');

    bridge.setPauseAtNextBoundary(true);
    const pendingPromise = ctrl.onSegment({ segIndex: 1, totalSegments: 4, segName: 'Intro', partialAbc: '' });
    const status = bridge.getStatus();
    expect(status.pendingGate).not.toBeNull();
    expect(status.pendingGate.gateType).toBe('segment');
    expect(status.pauseAtNextBoundary).toBe(false);

    bridge.resolveGate(status.pendingGate.id, { action: 'direct', directive: 'More bass' });
    const r2 = await pendingPromise;
    expect(r2.action).toBe('direct');
    expect(r2.directive).toBe('More bass');
    expect(ctrl.getDirectives()).toHaveLength(1);
  });

  test('copilot pauses on blueprint & agent_output, skips decision & segment', async () => {
    const bridge = new GateBridge();
    bridge.setAutonomyMode('copilot');
    const ctrl = new WebGateController({ bridge });

    const decRes = await ctrl.onDecision({ action: 'invoke', agent: 'dynamics' }, { iteration: 0, maxIterations: 3 });
    expect(decRes.action).toBe('approve');

    const bpPromise = ctrl.onBlueprint({ movement: 1 });
    const gate = bridge.getStatus().pendingGate;
    expect(gate.gateType).toBe('blueprint');

    // Switching to autopilot mid-pause automatically resolves pending gates cleanly
    bridge.setAutonomyMode('autopilot');
    const bpRes = await bpPromise;
    expect(bpRes.action).toBe('approve');
    expect(bridge.getStatus().pendingGate).toBeNull();
  });

  test('step mode pauses on every single gate including decision and sc3_mix', async () => {
    const bridge = new GateBridge();
    bridge.setAutonomyMode('step');
    const ctrl = new WebGateController({ bridge });

    const sc3Promise = ctrl.onSc3Mix({
      parsedData: { title: 'Test', numVoices: 4, durationSec: 90 },
      mixPlan: { voices: [], globalProfile: { fxStyle: 'hall' }, timeCues: [] },
      companionCtx: { section6Text: 'Add shimmer reverb at bar 16' },
    });
    const gate = bridge.getStatus().pendingGate;
    expect(gate.gateType).toBe('sc3_mix');
    bridge.resolveGate(gate.id, { action: 'approve' });
    const res = await sc3Promise;
    expect(res.action).toBe('approve');
  });
});
