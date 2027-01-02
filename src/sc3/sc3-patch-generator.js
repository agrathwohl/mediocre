/**
 * Real-Time Multi-Channel SuperCollider (.scd) Patch Generator.
 *
 * Emits a self-contained, 100% core-UGen SuperCollider patch (`Server.supernova` + `ParGroup`)
 * consuming the compiled `abc2midi-llm` TSV streams (`_sc3_events.tsv`, `_sc3_cc.tsv`, `_sc3_pb.tsv`),
 * centralized 48 kHz / 24-bit studio WAV banks (`master_studio_manifest.scd`, ZERO SF2!),
 * optional ElevenLabs vocal stem manifest (`vocal_manifest.scd` if present, else free studio vocal
 * samples / core SC3 synthesis), and piece-isolated Section 6 Audio Processing automation cues.
 */

import path from 'path';

/**
 * Escape a JS string for safe inclusion inside a SuperCollider double-quoted string literal.
 * @param {string} s
 */
function scStr(s) {
  return String(s ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, ' ');
}

/**
 * Format a JS number cleanly for SC3 source.
 * @param {number} n
 * @param {number} [digits=4]
 */
function scNum(n, digits = 4) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '0.0';
  return Number(v.toFixed(digits)).toString();
}

/**
 * Resolve a target control bus expression for `automationRamps`.
 */
function resolveRampBusExpr(r) {
  if (r.targetKind === 'fx') {
    const k = r.param === 'amt' ? 'amt' : r.param === 'paramA' ? 'paramA' : r.param === 'paramB' ? 'paramB' : null;
    if (!k) return null;
    return `e[\\ctrl][\\fxCustom][\\${r.targetId}][\\${k}]`;
  }
  if (r.targetKind === 'voiceMacro') {
    const vi = Number(r.vi ?? r.targetId);
    if (!Number.isInteger(vi) || vi < 0) return null;
    const k = r.param === 'macroA' ? 'vMacroA' : r.param === 'macroB' ? 'vMacroB' : null;
    if (!k) return null;
    return `e[\\ctrl][\\${k}][${vi}]`;
  }
  if (r.targetKind === 'strip') {
    const vi = Number(r.vi ?? r.targetId);
    if (!Number.isInteger(vi) || vi < 0) return null;
    const map = { hpf: 'vHpf', lpf: 'vSecLpf', trim: 'vTrim', pan: 'vCcPan', fxSend: 'vCcRev', dynEq: 'vDynEq', detune: 'vDetune' };
    const k = map[r.param];
    return k ? `e[\\ctrl][\\${k}][${vi}]` : null;
  }
  if (r.targetKind === 'global') {
    if (r.param === 'hardGate') return '__HARD_GATE__';
    const map = { fxAmt: 'fxAmt', fxDecay: 'fxDecay', glueAmt: 'glueAmt', mbSubDepth: 'mbSubDepth' };
    const k = map[r.param];
    return k ? `e[\\ctrl][\\${k}]` : null;
  }
  return null;
}

/**
 * Convert Section 6 timeCues AND bar-locked automationRamps into chronological SC3 `[timeSec, { |e| ... }]` actions.
 * @param {Array<any>} timeCues
 * @param {Array<any>} [automationRamps]
 */
function buildScTimeCueLines(timeCues, automationRamps = []) {
  const hasCues = Array.isArray(timeCues) && timeCues.length > 0;
  const hasRamps = Array.isArray(automationRamps) && automationRamps.length > 0;
  if (!hasCues && !hasRamps) return [];
  /** @type {Array<{ t: number, code: string, comment: string }>} */
  const flat = [];

  for (const cue of timeCues || []) {
    const vi = cue.vi;
    const t0 = Math.max(0, Number(cue.t0 || 0));
    const t1 = cue.t1 !== undefined && cue.t1 !== null ? Number(cue.t1) : null;
    const comment = scStr(cue.reason || `${cue.action} cue`);

    if (cue.action === 'hpf' && vi >= 0) {
      flat.push({ t: t0, code: `e[\\ctrl][\\vHpf][${vi}].set(${scNum(cue.value, 1)});`, comment: `ON: ${comment}` });
      if (t1 !== null && cue.resetValue !== undefined) {
        flat.push({ t: t1, code: `e[\\ctrl][\\vHpf][${vi}].set(${scNum(cue.resetValue, 1)});`, comment: `OFF: ${comment}` });
      }
    } else if (cue.action === 'lpf' && vi >= 0) {
      flat.push({ t: t0, code: `e[\\ctrl][\\vSecLpf][${vi}].set(${scNum(cue.value, 1)});`, comment: `ON: ${comment}` });
      if (t1 !== null && cue.resetValue !== undefined) {
        flat.push({ t: t1, code: `e[\\ctrl][\\vSecLpf][${vi}].set(${scNum(cue.resetValue, 1)});`, comment: `OFF: ${comment}` });
      }
    } else if (cue.action === 'dynEq' && vi >= 0) {
      flat.push({ t: t0, code: `e[\\ctrl][\\vDynEq][${vi}].set(${scNum(cue.value, 3)});`, comment: `ON: ${comment}` });
      if (t1 !== null && cue.resetValue !== undefined) {
        flat.push({ t: t1, code: `e[\\ctrl][\\vDynEq][${vi}].set(${scNum(cue.resetValue, 3)});`, comment: `OFF: ${comment}` });
      }
    } else if (cue.action === 'trim' && vi >= 0) {
      flat.push({ t: t0, code: `e[\\ctrl][\\vTrim][${vi}].set(${scNum(cue.value, 3)});`, comment: `ON: ${comment}` });
      if (t1 !== null && cue.resetValue !== undefined) {
        flat.push({ t: t1, code: `e[\\ctrl][\\vTrim][${vi}].set(${scNum(cue.resetValue, 3)});`, comment: `OFF: ${comment}` });
      }
    } else if (cue.action === 'fxSend' && vi >= 0) {
      flat.push({ t: t0, code: `e[\\ctrl][\\vCcRev][${vi}].set(${scNum(cue.value, 3)});`, comment: `ON: ${comment}` });
      if (t1 !== null && cue.resetValue !== undefined) {
        flat.push({ t: t1, code: `e[\\ctrl][\\vCcRev][${vi}].set(${scNum(cue.resetValue, 3)});`, comment: `OFF: ${comment}` });
      }
    } else if (cue.action === 'detune' && vi >= 0) {
      const semis = Math.max(-36.0, Math.min(36.0, Number(cue.value)));
      flat.push({ t: t0, code: `e[\\ctrl][\\vDetune][${vi}].set(${scNum(semis, 4)});`, comment: `DETUNE ${scNum(semis, 2)}st: ${comment}` });
      if (t1 !== null) {
        const resetSemis = cue.resetValue !== undefined && cue.resetValue !== null ? Math.max(-36.0, Math.min(36.0, Number(cue.resetValue))) : 0.0;
        flat.push({ t: t1, code: `e[\\ctrl][\\vDetune][${vi}].set(${scNum(resetSemis, 4)});`, comment: `DETUNE RESET: ${comment}` });
      }
    } else if (cue.action === 'gateScale' && vi >= 0) {
      const gs = Math.max(0.1, Math.min(2.5, Number(cue.value)));
      flat.push({ t: t0, code: `e[\\curGateScale][${vi}] = ${scNum(gs, 3)};`, comment: `GATE x${scNum(gs, 2)}: ${comment}` });
      if (t1 !== null) {
        const rgs = cue.resetValue !== undefined && cue.resetValue !== null ? Math.max(0.1, Math.min(2.5, Number(cue.resetValue))) : 1.0;
        flat.push({ t: t1, code: `e[\\curGateScale][${vi}] = ${scNum(rgs, 3)};`, comment: `GATE RESET: ${comment}` });
      }
    } else if (cue.action === 'bankSwitch' && vi >= 0 && cue.bank) {
      const safeBk = String(cue.bank).replace(/^\\/, '').replace(/[^a-zA-Z0-9_]/g, '');
      if (safeBk && safeBk !== 'harmonium') {
        flat.push({ t: t0, code: `e[\\activeBank][${vi}] = \\${safeBk};`, comment: `BANK -> ${safeBk}: ${comment}` });
        if (t1 !== null) {
          const resetBk = cue.resetBank ? String(cue.resetBank).replace(/^\\/, '').replace(/[^a-zA-Z0-9_]/g, '') : null;
          const resetExpr = resetBk && resetBk !== 'harmonium' ? `\\${resetBk}` : `e[\\initBanks][${vi}]`;
          flat.push({ t: t1, code: `e[\\activeBank][${vi}] = ${resetExpr};`, comment: `BANK RESET: ${comment}` });
        }
      }
    } else if (cue.action === 'sirenSoften') {
      flat.push({ t: t0, code: `e[\\ctrl][\\sirenSoften].set(${scNum(cue.value, 3)});`, comment: `ON: ${comment}` });
      if (t1 !== null && cue.resetValue !== undefined) {
        flat.push({ t: t1, code: `e[\\ctrl][\\sirenSoften].set(${scNum(cue.resetValue, 3)});`, comment: `OFF: ${comment}` });
      }
    } else if (cue.action === 'anvilDecay') {
      flat.push({ t: t0, code: `e[\\ctrl][\\anvilDecay].set(${scNum(cue.value, 3)});`, comment: `ON: ${comment}` });
      if (t1 !== null && cue.resetValue !== undefined) {
        flat.push({ t: t1, code: `e[\\ctrl][\\anvilDecay].set(${scNum(cue.resetValue, 3)});`, comment: `OFF: ${comment}` });
      }
    } else if (cue.action === 'mbSubDepth') {
      flat.push({ t: t0, code: `e[\\ctrl][\\mbSubDepth].set(${scNum(cue.value, 3)});`, comment: `ON: ${comment}` });
      if (t1 !== null && cue.resetValue !== undefined) {
        flat.push({ t: t1, code: `e[\\ctrl][\\mbSubDepth].set(${scNum(cue.resetValue, 3)});`, comment: `OFF: ${comment}` });
      }
    } else if (cue.action === 'hardGate') {
      flat.push({
        t: t0,
        code: `e[\\ctrl][\\masterGate].set(0.0); e[\\ctrl][\\fxGate].set(0.0);`,
        comment: `HARD-GATE CLOSE: ${comment}`,
      });
      if (t1 !== null) {
        flat.push({
          t: t1,
          code: `e[\\ctrl][\\masterGate].set(1.0); e[\\ctrl][\\fxGate].set(1.0);`,
          comment: `HARD-GATE OPEN: ${comment}`,
        });
      }
    }
  }

  for (const r of automationRamps || []) {
    const busExpr = resolveRampBusExpr(r);
    if (!busExpr) continue;
    const t0 = Math.max(0, Number(r.t0 || 0));
    const t1 = Math.max(t0 + 0.05, Number(r.t1 || t0 + 0.5));
    const dur = Number((t1 - t0).toFixed(4));
    const comment = scStr(r.reason || `${r.targetKind}:${r.targetId}.${r.param}`);

    if (busExpr === '__HARD_GATE__') {
      const v0 = Number(r.startVal) <= 0.5 ? 0.0 : 1.0;
      flat.push({
        t: t0,
        code: `e[\\ctrl][\\masterGate].set(${scNum(v0, 1)}); e[\\ctrl][\\fxGate].set(${scNum(v0, 1)});`,
        comment: `RAMP GATE: ${comment}`,
      });
      if (r.resetVal !== null && r.resetVal !== undefined) {
        const vr = Number(r.resetVal) <= 0.5 ? 0.0 : 1.0;
        flat.push({
          t: t1,
          code: `e[\\ctrl][\\masterGate].set(${scNum(vr, 1)}); e[\\ctrl][\\fxGate].set(${scNum(vr, 1)});`,
          comment: `RAMP GATE RESET: ${comment}`,
        });
      }
      continue;
    }

    const v0 = Number(r.startVal);
    const v1 = Number(r.endVal);
    if (!Number.isFinite(v0) || !Number.isFinite(v1)) continue;
    if (Math.abs(v1 - v0) > 1e-4 && dur > 0.05) {
      const crv = r.curve === 'exp' ? 2.5 : 0.0;
      flat.push({
        t: t0,
        code: `Synth(\\mcCtrlRamp, [\\bus, ${busExpr}.index, \\startVal, ${scNum(v0, 4)}, \\endVal, ${scNum(v1, 4)}, \\dur, ${scNum(dur, 4)}, \\curve, ${scNum(crv, 2)}], e[\\srcGrp]);`,
        comment: `RAMP ${scNum(v0, 3)}->${scNum(v1, 3)}: ${comment}`,
      });
    } else {
      flat.push({
        t: t0,
        code: `${busExpr}.set(${scNum(v0, 4)});`,
        comment: `SET ${scNum(v0, 3)}: ${comment}`,
      });
    }
    if (r.resetVal !== null && r.resetVal !== undefined && Number.isFinite(Number(r.resetVal))) {
      flat.push({
        t: t1 + 0.015,
        code: `${busExpr}.set(${scNum(r.resetVal, 4)});`,
        comment: `RESET ${scNum(r.resetVal, 3)}: ${comment}`,
      });
    }
  }

  flat.sort((a, b) => a.t - b.t);
  return flat.map((item) => `\t\t[${scNum(item.t, 4)}, { |e| ${item.code} }], // ${item.comment}`);
}

/**
 * Generate the complete SuperCollider `.scd` source code for a composition.
 *
 * @param {Object} params
 * @param {string} params.stem
 * @param {any} params.parsedData
 * @param {any} params.mixPlan
 * @param {any} params.companionCtx
 * @param {{ evPath: string, ccPath: string, pbPath: string, metaPath: string }} params.dataFiles
 * @returns {string}
 */
export function generateSc3PatchSource({ stem, parsedData, mixPlan, companionCtx, dataFiles, elevenLabsAssets = null }) {
  const nV = mixPlan.voices.length;
  const reqOuts = 2 + nV + 2;
  const fxOutCh = 2 + nV;
  const gp = mixPlan.globalProfile;
  const isAgentMix = mixPlan.source === 'agent';

  // Deterministic fallback only: auto-spread duplicate centered percussion voices (never override the SC3 agent's pans!)
  const autoPanByVi = new Map();
  if (!isAgentMix) {
    const taikoIndices = mixPlan.voices
      .filter((v) => !v.isSub && v.archetype !== 'drums' && /taiko|tom|woodblock|conga|bongo/i.test(`${v.id} ${v.name} ${v.bank || ''}`) && Math.abs(v.pan ?? 0) < 0.05)
      .map((v) => v.vi);
    if (taikoIndices.length >= 2) {
      taikoIndices.forEach((vi, i) => {
        const spread = -0.34 + (0.68 * i) / (taikoIndices.length - 1);
        autoPanByVi.set(vi, Number(spread.toFixed(3)));
      });
    }
  }

  const voiceIdsSc = mixPlan.voices.map((v) => `\\${v.id}`).join(', ');
  const voiceTrimsSc = mixPlan.voices
    .map((v) => {
      if (isAgentMix) return scNum(v.trim ?? 1.0, 3);
      const isShortWood = /woodblock|claves/i.test(`${v.bank || ''} ${v.id} ${v.name}`);
      const effTrim = isShortWood ? Math.max(v.trim ?? 1.0, 2.2) : (v.trim ?? 1.0);
      return scNum(effTrim, 3);
    })
    .join(', ');
  const voicePansSc = mixPlan.voices.map((v) => scNum(autoPanByVi.get(v.vi) ?? v.pan ?? 0.0, 3)).join(', ');
  const voiceFxSc = mixPlan.voices.map((v) => scNum(v.fxSend, 3)).join(', ');
  const voiceHpfSc = mixPlan.voices.map((v) => scNum(v.hpf, 1)).join(', ');
  const voiceDynFreqSc = mixPlan.voices.map((v) => scNum(v.dynEqFreq ?? 3600, 1)).join(', ');
  const voiceDynMaxSc = mixPlan.voices.map((v) => scNum(v.dynEqMaxCut ?? 7.0, 2)).join(', ');
  const voiceIsSubSc = mixPlan.voices.map((v) => (v.isSub ? '1.0' : '0.0')).join(', ');
  const voiceIsDrumSc = mixPlan.voices.map((v) => (v.archetype === 'drums' ? '1.0' : '0.0')).join(', ');
  const voiceInitBanksSc = mixPlan.voices
    .map((v) => {
      const b = v.customUsesBank || v.bank;
      const safe = b ? String(b).replace(/^\\/, '').replace(/[^a-zA-Z0-9_]/g, '') : '';
      return safe && safe !== 'harmonium' ? `\\${safe}` : 'nil';
    })
    .join(', ');
  const allNeededBankSet = new Set((mixPlan.neededBanks || []).filter((b) => b && b !== 'harmonium'));
  for (const v of mixPlan.voices || []) {
    if (v.drumBankMap) {
      for (const db of Object.values(v.drumBankMap)) {
        const clean = db ? String(db).replace(/^\\/, '').replace(/[^a-zA-Z0-9_]/g, '') : '';
        if (clean && clean !== 'harmonium') allNeededBankSet.add(clean);
      }
    }
  }
  for (const cue of mixPlan.timeCues || []) {
    if (cue.action === 'bankSwitch') {
      const b1 = cue.bank ? String(cue.bank).replace(/^\\/, '').replace(/[^a-zA-Z0-9_]/g, '') : '';
      const b2 = cue.resetBank ? String(cue.resetBank).replace(/^\\/, '').replace(/[^a-zA-Z0-9_]/g, '') : '';
      if (b1 && b1 !== 'harmonium') allNeededBankSet.add(b1);
      if (b2 && b2 !== 'harmonium') allNeededBankSet.add(b2);
    }
  }
  const neededBanksSc = [...allNeededBankSet].map((b) => `\\${b}`).join(', ');

  // Track which fallback stock archetypes are actually referenced by non-custom voices so unused stock SynthDefs are omitted
  const usedArchetypes = new Set();
  for (const v of mixPlan.voices) {
    if (!v.customDef) {
      usedArchetypes.add(v.archetype || 'acousticSus');
    }
  }
  const emitIf = (arch, code) => (usedArchetypes.has(arch) ? `${code}\n` : '');

  // Build per-voice trigger dispatch cases (fallback when no bespoke customDef is assigned to the voice)
  const voiceDispatchBlocks = mixPlan.voices.map((v) => {
    const idx = v.vi;
    const arch = v.archetype;
    if (arch === 'drums') {
      const dmMap = v.drumBankMap || {};
      const customCases = Object.entries(dmMap)
        .filter(([k, bk]) => Number.isFinite(Number(k)) && bk && bk !== 'harmonium')
        .map(([k, bk]) => {
          const note = Math.round(Number(k));
          const isKick = note === 35 || note === 36;
          return `\t\t\t{ dm == ${note} } { bPick = \\${bk}; rateP = rrand(0.98, 1.02); scFire = ${isKick ? '1.0' : '0.0'}; maxDP = ${isKick ? '0.60' : '0.75'}; }`;
        })
        .join('\n');
      return `\t\t{ vi == ${idx} } { // ${scStr(v.name)} [drums — pure studio WAV playback]
\t\t\tdm = midi.round(1).asInteger;
\t\t\tbPick = \\snare_elec; rateP = 1.0; panP = 0.0; hpfP = 24; lpfP = 18000;
\t\t\tmaxDP = 0.75; scFire = 0.0;
\t\t\tcase
${customCases ? `${customCases}\n` : ''}\t\t\t{ dm == 36 } { bPick = if(0.65.coin) { \\kick_elec } { \\kick_virt }; rateP = rrand(0.98, 1.02); maxDP = 0.55; scFire = 1.0; }
\t\t\t{ dm == 35 } { bPick = if(0.60.coin) { \\kick_virt } { \\kick_elec }; rateP = rrand(0.97, 1.02); maxDP = 0.65; scFire = 0.90; }
\t\t\t{ dm == 40 } { bPick = \\snare_elec; rateP = rrand(0.97, 1.03); panP = rrand(-0.08, 0.08); maxDP = 0.48; }
\t\t\t{ dm == 38 } { bPick = if(0.55.coin) { \\snare_mod } { \\snare_elec }; rateP = rrand(0.97, 1.03); panP = -0.10; maxDP = 0.45; }
\t\t\t{ dm == 39 } { bPick = if(0.60.coin) { \\clap_elec } { \\clap_studio }; rateP = rrand(0.97, 1.03); panP = rrand(-0.18, 0.18); maxDP = 0.40; }
\t\t\t{ dm == 37 } { bPick = \\rim_elec; rateP = rrand(0.97, 1.04); panP = 0.20; maxDP = 0.25; }
\t\t\t{ dm == 42 } { bPick = \\hh_cl_elec; rateP = rrand(0.97, 1.04); panP = 0.30; maxDP = 0.18; }
\t\t\t{ dm == 44 } { bPick = \\hh_pedal; rateP = rrand(0.97, 1.03); panP = 0.28; maxDP = 0.22; }
\t\t\t{ dm == 46 } { bPick = if(0.65.coin) { \\hh_op_elec } { \\hh_op_vcsl }; rateP = rrand(0.97, 1.03); panP = 0.36; maxDP = 0.55; }
\t\t\t{ (dm == 41) or: { dm == 43 } } { bPick = \\perc_tom_lo; rateP = if(dm == 41) { 0.90 } { 1.02 }; panP = -0.26; maxDP = 0.65; scFire = 0.35; }
\t\t\t{ (dm == 45) or: { dm == 47 } or: { dm == 48 } or: { dm == 50 } } { bPick = \\rust_tom; rateP = ((dm - 45) * 0.6).midiratio; panP = 0.22; maxDP = 0.55; }
\t\t\t{ (dm == 49) or: { dm == 57 } } { bPick = \\rust_crash; rateP = if(dm == 57) { 1.08 } { 0.96 }; panP = if(dm == 57) { 0.42 } { -0.42 }; maxDP = 2.0; }
\t\t\t{ (dm == 51) or: { dm == 59 } } { bPick = \\ride_flat; rateP = rrand(0.97, 1.03); panP = 0.36; maxDP = 1.1; }
\t\t\t{ dm == 52 } { bPick = \\rust_china; rateP = rrand(0.97, 1.03); panP = -0.44; maxDP = 1.5; }
\t\t\t{ dm == 53 } { bPick = \\ride_bell; rateP = rrand(0.97, 1.04); panP = -0.32; maxDP = 0.70; }
\t\t\t{ dm == 55 } { bPick = \\splash_cymb; panP = 0.40; maxDP = 0.85; }
\t\t\t{ dm == 56 } { bPick = \\cowbell; panP = -0.24; maxDP = 0.38; }
\t\t\t{ dm == 58 } { bPick = \\vibraslap; panP = 0.38; maxDP = 0.95; }
\t\t\t{ dm == 65 } { bPick = \\timbale_hi; rateP = rrand(0.97, 1.04); panP = 0.32; maxDP = 0.50; }
\t\t\t{ dm == 66 } { bPick = \\timbale_lo; rateP = rrand(0.97, 1.04); panP = 0.18; maxDP = 0.55; }
\t\t\t{ dm == 70 } { bPick = \\perc_shaker; panP = 0.36; maxDP = 0.30; }
\t\t\t{ dm == 75 } { bPick = \\claves; panP = -0.30; maxDP = 0.22; }
\t\t\t{ dm == 76 } { bPick = \\woodblock_hi; panP = -0.28; maxDP = 0.24; }
\t\t\t{ dm == 77 } { bPick = \\woodblock_lo; panP = -0.20; maxDP = 0.28; }
\t\t\t{ dm == 80 } { bPick = \\tri_mute; panP = -0.40; maxDP = 0.26; }
\t\t\t{ dm == 81 } { bPick = \\tri_open; panP = 0.40; maxDP = 1.0; }
\t\t\t{ true }     { bPick = if(dm < 42) { \\perc_tom_lo } { \\rim_elec }; panP = rrand(-0.28, 0.28); maxDP = 0.35; };
\t\t\tz = p[\\pickRand].value(bPick);
\t\t\tif(z.isNil) { z = p[\\pickRand].value(\\snare_elec) ? p[\\pickRand].value(\\kick_elec) };
\t\t\tif(z.notNil) {
\t\t\t\tp[\\emitBundle].value({
\t\t\t\t\tSynth(\\mcStudioDrum, [
\t\t\t\t\t\t\\out, busIx, \\kickScOut, p[\\kickScBus].index, \\buf, z[\\buf].bufnum, \\gain, z[\\gain],
\t\t\t\t\t\t\\startOffsetSec, z[\\onsetSec] ? 0.0,
\t\t\t\t\t\t\\amp, amp, \\pan, panP, \\rate, rateP, \\hpf, hpfP, \\lpf, lpfP,
\t\t\t\t\t\t\\maxDur, maxDP, \\firesKickSc, scFire
\t\t\t\t\t], p[\\srcGrp]);
\t\t\t\t});
\t\t\t};
\t\t}`;
    }

    if (arch === 'subBass') {
      return `\t\t{ vi == ${idx} } { // ${scStr(v.name)} [subBass]
\t\t\tp[\\emitBundle].value({
\t\t\t\tSynth(\\mcSubReese, [
\t\t\t\t\t\\out, busIx, \\pbBus, pbIx, \\cutBus, cutIx, \\midinote, midi.clip(24, 64),
\t\t\t\t\t\\sustain, dur, \\amp, amp, \\isAcc, isAcc, \\reeseAmt, ${scNum(v.reeseAmt ?? 0.0, 2)}
\t\t\t\t], p[\\srcGrp]);
\t\t\t});
\t\t}`;
    }
    if (arch === 'acid303') {
      return `\t\t{ vi == ${idx} } { // ${scStr(v.name)} [acid303]
\t\t\tp[\\emitBundle].value({
\t\t\t\tSynth(\\mcTB303, [
\t\t\t\t\t\\out, busIx, \\pbBus, pbIx, \\cutBus, cutIx, \\resBus, resIx,
\t\t\t\t\t\\midinote, midi.clip(28, 96), \\sustain, dur, \\amp, amp,
\t\t\t\t\t\\isAcc, isAcc, \\isStac, stac.asFloat
\t\t\t\t], p[\\srcGrp]);
\t\t\t});
\t\t}`;
    }
    if (arch === 'buchlaFm') {
      return `\t\t{ vi == ${idx} } { // ${scStr(v.name)} [buchlaFm]
\t\t\tp[\\emitBundle].value({
\t\t\t\tSynth(\\mcBuchlaFM, [
\t\t\t\t\t\\out, busIx, \\pbBus, pbIx, \\modBus, modIx, \\midinote, midi.clip(36, 108),
\t\t\t\t\t\\sustain, dur, \\amp, amp, \\isAcc, isAcc
\t\t\t\t], p[\\srcGrp]);
\t\t\t});
\t\t}`;
    }
    if (arch === 'pitchSnare') {
      const defBk = v.bank || 'snare_elec';
      return `\t\t{ vi == ${idx} } { // ${scStr(v.name)} [pitchSnare]
\t\t\tbk = p[\\activeBank][${idx}] ? \\${defBk};
\t\t\tz = p[\\pickRand].value(bk) ? p[\\pickRand].value(\\${defBk});
\t\t\tif(z.notNil) {
\t\t\t\tp[\\emitBundle].value({
\t\t\t\t\tSynth(\\mcPitchSnare, [
\t\t\t\t\t\t\\out, busIx, \\pbBus, pbIx, \\buf, z[\\buf].bufnum, \\gain, z[\\gain],
\t\t\t\t\t\t\\midinote, midi.clip(48, 108), \\sustain, dur,
\t\t\t\t\t\t\\amp, (amp * if(dur < 0.045) { rrand(0.86, 1.0) } { 1.0 }), \\isAcc, isAcc
\t\t\t\t\t], p[\\srcGrp]);
\t\t\t\t});
\t\t\t};
\t\t}`;
    }
    if (arch === 'tunedKick') {
      const defBk = v.bank || 'kick_elec';
      return `\t\t{ vi == ${idx} } { // ${scStr(v.name)} [tunedKick]
\t\t\tbk = p[\\activeBank][${idx}] ? \\${defBk};
\t\t\tz = p[\\pickRand].value(bk) ? p[\\pickRand].value(\\${defBk});
\t\t\tif(z.notNil) {
\t\t\t\tp[\\emitBundle].value({
\t\t\t\t\tSynth(\\mcTunedKick, [
\t\t\t\t\t\t\\out, busIx, \\kickScOut, p[\\kickScBus].index, \\pbBus, pbIx,
\t\t\t\t\t\t\\buf, z[\\buf].bufnum, \\gain, z[\\gain],
\t\t\t\t\t\t\\midinote, midi.clip(28, 64), \\sustain, dur, \\amp, amp, \\isAcc, isAcc
\t\t\t\t\t], p[\\srcGrp]);
\t\t\t\t});
\t\t\t};
\t\t}`;
    }
    if (arch === 'dubSiren') {
      return `\t\t{ vi == ${idx} } { // ${scStr(v.name)} [dubSiren]
\t\t\tp[\\emitBundle].value({
\t\t\t\tSynth(\\mcDubSiren, [
\t\t\t\t\t\\out, busIx, \\pbBus, pbIx, \\modBus, modIx, \\softenBus, p[\\ctrl][\\sirenSoften].index,
\t\t\t\t\t\\midinote, midi.clip(48, 104), \\sustain, dur, \\amp, amp, \\isAcc, isAcc
\t\t\t\t], p[\\srcGrp]);
\t\t\t});
\t\t}`;
    }
    if (arch === 'rottingEcho') {
      return `\t\t{ vi == ${idx} } { // ${scStr(v.name)} [rottingEcho]
\t\t\tp[\\emitBundle].value({
\t\t\t\tSynth(\\mcRottingEcho, [
\t\t\t\t\t\\out, busIx, \\pbBus, pbIx, \\modBus, modIx, \\midinote, midi.clip(28, 96),
\t\t\t\t\t\\sustain, dur, \\amp, amp, \\isAcc, isAcc
\t\t\t\t], p[\\srcGrp]);
\t\t\t});
\t\t}`;
    }
    if (arch === 'growlBass') {
      const defBk = v.bank || 'emily_guitar';
      return `\t\t{ vi == ${idx} } { // ${scStr(v.name)} [growlBass]
\t\t\tbk = if(p[\\activeBank][${idx}].notNil and: { p[\\activeBank][${idx}] != \\${defBk} }) { p[\\activeBank][${idx}] } { if(midi < 44) { \\ebass_pizz } { \\${defBk} } };
\t\t\tz = p[\\pickZone].value(bk, midi.clip(28, 84), wantV) ? p[\\pickZone].value(\\${defBk}, midi.clip(28, 84), wantV);
\t\t\tif(z.notNil) {
\t\t\t\tp[\\emitBundle].value({
\t\t\t\t\tSynth(\\mcGrowlBass, [
\t\t\t\t\t\t\\out, busIx, \\pbBus, pbIx, \\modBus, modIx, \\buf, z[\\buf].bufnum, \\root, z[\\rootMidi], \\gain, z[\\gain],
\t\t\t\t\t\t\\midinote, midi.clip(28, 84), \\sustain, dur, \\amp, amp, \\isAcc, isAcc
\t\t\t\t\t], p[\\srcGrp]);
\t\t\t\t});
\t\t\t};
\t\t}`;
    }
    if (arch === 'anvil') {
      const defBk = v.bank || 'anvil';
      return `\t\t{ vi == ${idx} } { // ${scStr(v.name)} [anvil]
\t\t\tbk = p[\\activeBank][${idx}] ? \\${defBk};
\t\t\tz = p[\\pickRand].value(bk) ? p[\\pickRand].value(\\${defBk});
\t\t\tif(z.notNil) {
\t\t\t\tp[\\emitBundle].value({
\t\t\t\t\tSynth(\\mcAnvil, [
\t\t\t\t\t\t\\out, busIx, \\decayBus, p[\\ctrl][\\anvilDecay].index, \\buf, z[\\buf].bufnum, \\gain, z[\\gain],
\t\t\t\t\t\t\\midinote, midi.clip(48, 96), \\sustain, dur, \\amp, amp, \\isAcc, isAcc
\t\t\t\t\t], p[\\srcGrp]);
\t\t\t\t});
\t\t\t};
\t\t}`;
    }
    if (arch === 'contrabassReed') {
      const defBk = v.bank || 'bari_sax';
      return `\t\t{ vi == ${idx} } { // ${scStr(v.name)} [contrabassReed]
\t\t\tbk = p[\\activeBank][${idx}] ? \\${defBk};
\t\t\tz = p[\\pickZone].value(bk, midi.clip(32, 72), wantV) ? p[\\pickZone].value(\\${defBk}, midi.clip(32, 72), wantV);
\t\t\tif(z.notNil) {
\t\t\t\tp[\\emitBundle].value({
\t\t\t\t\tSynth(\\mcContrabassReed, [
\t\t\t\t\t\t\\out, busIx, \\pbBus, pbIx, \\modBus, modIx, \\buf, z[\\buf].bufnum, \\root, z[\\rootMidi], \\gain, z[\\gain],
\t\t\t\t\t\t\\midinote, midi.clip(28, 72), \\sustain, dur, \\amp, amp,
\t\t\t\t\t\t\\isStac, stac.asFloat, \\isAcc, isAcc
\t\t\t\t\t], p[\\srcGrp]);
\t\t\t\t});
\t\t\t};
\t\t}`;
    }
    if (arch === 'feedback') {
      return `\t\t{ vi == ${idx} } { // ${scStr(v.name)} [feedback]
\t\t\tp[\\emitBundle].value({
\t\t\t\tSynth(\\mcFeedbackChain, [
\t\t\t\t\t\\out, busIx, \\pbBus, pbIx, \\cutBus, cutIx, \\resBus, resIx,
\t\t\t\t\t\\midinote, midi.clip(24, 108), \\sustain, dur, \\amp, amp, \\isAcc, isAcc
\t\t\t\t], p[\\srcGrp]);
\t\t\t});
\t\t}`;
    }
    if (arch === 'pad') {
      return `\t\t{ vi == ${idx} } { // ${scStr(v.name)} [pad]
\t\t\tp[\\emitBundle].value({
\t\t\t\tSynth(\\mcLushPad, [
\t\t\t\t\t\\out, busIx, \\pbBus, pbIx, \\cutBus, cutIx, \\modBus, modIx,
\t\t\t\t\t\\midinote, midi.clip(28, 96), \\sustain, dur, \\amp, amp,
\t\t\t\t\t\\atk, ${scNum(v.atk ?? 0.12, 3)}, \\rel, ${scNum(v.rel ?? 0.55, 3)}
\t\t\t\t], p[\\srcGrp]);
\t\t\t});
\t\t}`;
    }
    if (arch === 'pluckedMallet') {
      const defBk = v.bank || 'piano_grand';
      const isShortWood = /woodblock|claves/i.test(`${v.bank || ''} ${v.id} ${v.name}`);
      const minM = isShortWood ? 50 : 21;
      const maxM = isShortWood ? 76 : 108;
      const startOffExpr = isShortWood ? '0.0' : 'z[\\onsetSec] ? 0.0';
      const ampExpr = isShortWood ? '(amp * 1.40).clip(0.12, 1.35)' : 'amp';
      const durExpr = isShortWood ? 'dur.max(0.12)' : 'dur';
      return `\t\t{ vi == ${idx} } { // ${scStr(v.name)} [pluckedMallet -> ${defBk}]
\t\t\tbk = p[\\activeBank][${idx}] ? \\${defBk};
\t\t\tz = p[\\pickZone].value(bk, midi.clip(${minM}, ${maxM}), wantV) ? p[\\pickZone].value(\\${defBk}, midi.clip(${minM}, ${maxM}), wantV);
\t\t\tif(z.notNil) {
\t\t\t\tp[\\emitBundle].value({
\t\t\t\t\tSynth(\\mcStudioPluck, [
\t\t\t\t\t\t\\out, busIx, \\pbBus, pbIx, \\buf, z[\\buf].bufnum, \\root, z[\\rootMidi], \\gain, z[\\gain],
\t\t\t\t\t\t\\startOffsetSec, ${startOffExpr},
\t\t\t\t\t\t\\midinote, midi.clip(${minM}, ${maxM}), \\sustain, ${durExpr}, \\amp, ${ampExpr},
\t\t\t\t\t\t\\rel, ${scNum(v.rel ?? 0.35, 3)}, \\hpf, ${scNum(v.hpf, 1)}, \\lpf, ${scNum(v.lpf ?? 14500, 1)},
\t\t\t\t\t\t\\warmHz, ${scNum(v.warmHz ?? 420, 1)}, \\warmDb, ${scNum(v.warmDb ?? 1.0, 2)}
\t\t\t\t\t], p[\\srcGrp]);
\t\t\t\t});
\t\t\t};
\t\t}`;
    }

    // Default: acousticSus (with high-register violin shimmer, brass mute/vib switching & Conductor activeBank!)
    const defBk = v.bank || 'violin_sus';
    const isStrings = /violin|viola|cello|contrabass|string/i.test(`${v.id} ${v.name} ${v.bank || ''}`);
    const isTrumpet = /trumpet|cornet/i.test(`${v.id} ${v.name} ${v.bank || ''}`);
    const isWoodwindEnsemble = /\b(ww|woodwind|winds)\b/i.test(`${v.id} ${v.name}`) && (v.altBanks || []).includes('piccolo_sus');

    let defaultBankExpr = `\\${defBk}`;
    if (isTrumpet && (v.altBanks || []).includes('trumpet_straightM')) {
      defaultBankExpr = `if(vel > 0.84) { \\trumpet_straightM } { if(dur > 0.55) { \\trumpet_susvib } { \\${defBk} } }`;
    } else if (isWoodwindEnsemble) {
      defaultBankExpr = `case { midi < 55 } { \\bassoon_sus } { midi < 66 } { \\clarinet_sus } { midi < 74 } { \\oboe_vib } { midi < 86 } { \\flute_sus } { true } { \\piccolo_sus }`;
    } else if (isStrings && (v.altBanks || []).includes('solo_violin_sus')) {
      defaultBankExpr = `if(midi > 84) { \\solo_violin_sus } { \\${defBk} }`;
    }
    const bankPickCode = `\t\t\tbk = if(p[\\activeBank][${idx}].notNil and: { p[\\activeBank][${idx}] != \\${defBk} }) { p[\\activeBank][${idx}] } { ${defaultBankExpr} };`;

    return `\t\t{ vi == ${idx} } { // ${scStr(v.name)} [acousticSus -> ${v.bank}]
${bankPickCode}
\t\t\tz = p[\\pickZone].value(bk, midi.clip(24, 104), wantV) ? p[\\pickZone].value(\\${v.bank || 'violin_sus'}, midi.clip(24, 104), wantV);
\t\t\tif(z.notNil) {
\t\t\t\tp[\\emitBundle].value({
\t\t\t\t\tSynth(\\mcAcousticSus, [
\t\t\t\t\t\t\\out, busIx, \\pbBus, pbIx, \\modBus, modIx, \\buf, z[\\buf].bufnum, \\root, z[\\rootMidi], \\gain, z[\\gain],
\t\t\t\t\t\t\\startOffsetSec, z[\\onsetSec] ? 0.0,
\t\t\t\t\t\t\\midinote, midi.clip(24, 108), \\sustain, dur, \\amp, amp,
\t\t\t\t\t\t\\atk, ${scNum(v.atk ?? 0.016, 4)}, \\rel, ${scNum(v.rel ?? 0.18, 3)},
\t\t\t\t\t\t\\hpf, ${scNum(v.hpf, 1)}, \\lpf, ${scNum(v.lpf ?? 13500, 1)},
\t\t\t\t\t\t\\warmHz, ${scNum(v.warmHz ?? 420, 1)}, \\warmDb, ${scNum(v.warmDb ?? 1.0, 2)},
\t\t\t\t\t\t\\presHz, ${scNum(v.presHz ?? 2400, 1)}, \\presDb, ${scNum(v.presDb ?? 1.2, 2)},
\t\t\t\t\t\t\\isStac, stac.asFloat, \\isFast, if((dur < 0.34) or: { stac == 1 }) { 1.0 } { 0.0 }
\t\t\t\t\t], p[\\srcGrp]);
\t\t\t\t});
\t\t\t};
\t\t}`;
  });

  const timeCueLines = buildScTimeCueLines(mixPlan.timeCues, mixPlan.automationRamps || []);
  // SC3 caps each FunctionDef literal/selector table at 256 slots.
  // Wrap >40 cue closures in chunked `{ tc.addAll([...]) }.value` blocks inside a single
  // outer closure so `waitForBoot` spends only 1 slot even for 5,000+ Conductor cues
  // while keeping every `[t, { |e| ... }], // ...` line 100% byte-identical for Studio ramp-edit!
  let timeCuesInitSc;
  if (timeCueLines.length <= 40) {
    timeCuesInitSc = `\tp[\\timeCues] = [\n${timeCueLines.join('\n')}\n\t];`;
  } else {
    const chunkBlocks = [];
    for (let i = 0; i < timeCueLines.length; i += 40) {
      chunkBlocks.push(`\t\t{ tc.addAll([\n${timeCueLines.slice(i, i + 40).join('\n')}\n\t\t]) }.value;`);
    }
    timeCuesInitSc = `\tp[\\timeCues] = {\n\t\tvar tc = List.new;\n${chunkBlocks.join('\n')}\n\t\ttc.asArray;\n\t}.value;`;
  }
  const customVoiceDefs = Array.isArray(mixPlan.customVoiceDefs) ? mixPlan.customVoiceDefs : [];
  const customFxDefs = Array.isArray(mixPlan.customFxDefs) ? mixPlan.customFxDefs : [];
  const customFxChains = Array.isArray(mixPlan.customFxChains) ? mixPlan.customFxChains : [];
  const customMacroASc = mixPlan.voices.map((v) => scNum(v.defaultMacroA ?? 0.0, 3)).join(', ');
  const customMacroBSc = mixPlan.voices.map((v) => scNum(v.defaultMacroB ?? 0.0, 3)).join(', ');

  const customSynthDefSection = [...customVoiceDefs, ...customFxDefs]
    .map((d) => `\t// Bespoke Verified SynthDef: \\${d.defName} — ${scStr(d.description || '')}\n\t${String(d.scdCode || '').trim().split('\n').join('\n\t')}`)
    .join('\n\n');

  const customDefInitLines = customVoiceDefs
    .map((d) => {
      const lines = [`\tp[\\customDefs][${d.vi}] = \\${d.defName};`];
      if (d.usesSampleBank) {
        lines.push(`\tp[\\customUsesBank][${d.vi}] = \\${d.usesSampleBank};`);
      }
      return lines.join('\n');
    })
    .join('\n');

  const fxCustomBusInitLines = customFxChains
    .map(
      (fx) =>
        `\tp[\\ctrl][\\fxCustom][\\${fx.id}] = (amt: Bus.control(s, 1).set(${scNum(fx.defaultAmt ?? 0.0, 3)}), paramA: Bus.control(s, 1).set(${scNum(fx.defaultParamA ?? 0.5, 3)}), paramB: Bus.control(s, 1).set(${scNum(fx.defaultParamB ?? 0.5, 3)}));`
    )
    .join('\n');

  const fxCustomResetLines = customFxChains
    .map(
      (fx) =>
        `\t\tp[\\ctrl][\\fxCustom][\\${fx.id}][\\amt].set(${scNum(fx.defaultAmt ?? 0.0, 3)}); p[\\ctrl][\\fxCustom][\\${fx.id}][\\paramA].set(${scNum(fx.defaultParamA ?? 0.5, 3)}); p[\\ctrl][\\fxCustom][\\${fx.id}][\\paramB].set(${scNum(fx.defaultParamB ?? 0.5, 3)});`
    )
    .join('\n');

  const voiceFxInsertLines = [];
  const masterFxInsertLines = [];
  for (const fx of customFxChains) {
    const scExpr =
      fx.sidechainVi === -2
        ? 'p[\\kickScBus].index'
        : typeof fx.sidechainVi === 'number' && fx.sidechainVi >= 0
          ? `p[\\voiceBuses][${fx.sidechainVi}].index`
          : 'p[\\silentScBus].index';
    for (const tVi of fx.targetVis || []) {
      if (tVi === -1) {
        masterFxInsertLines.push(
          `\t\tp[\\masterCustomFxNodes].add(Synth(\\${fx.defName}, [\\bus, p[\\mainSumBus].index, \\sidechainBus, ${scExpr}, \\amtBus, p[\\ctrl][\\fxCustom][\\${fx.id}][\\amt].index, \\paramABus, p[\\ctrl][\\fxCustom][\\${fx.id}][\\paramA].index, \\paramBBus, p[\\ctrl][\\fxCustom][\\${fx.id}][\\paramB].index], p[\\masterCustomFxGrp], \\addToTail));`
        );
      } else if (tVi >= 0 && tVi < nV) {
        voiceFxInsertLines.push(
          `\t\tp[\\customFxNodes].add(Synth(\\${fx.defName}, [\\bus, p[\\voiceBuses][${tVi}].index, \\sidechainBus, ${scExpr}, \\amtBus, p[\\ctrl][\\fxCustom][\\${fx.id}][\\amt].index, \\paramABus, p[\\ctrl][\\fxCustom][\\${fx.id}][\\paramA].index, \\paramBBus, p[\\ctrl][\\fxCustom][\\${fx.id}][\\paramB].index], p[\\customFxGrp], \\addToTail));`
        );
      }
    }
  }
  const globalFxDef =
    gp.fxStyle === 'dub_space'
      ? `		// KING TUBBY / SOUND-SYSTEM DUB SPACE (Saturated Dotted-8th Tape Echo + Metallic Spring Tank!)
		SynthDef(\\mcGlobalFx, {
			arg fxInBus = 0, mainOut = 0, fxStereoOut = ${fxOutCh},
				fxAmtBus = 0, fxDecayBus = 0, fxGateBus = 0, directGainBus = 0;
			var sig   = In.ar(fxInBus, 2);
			var amt   = In.kr(fxAmtBus).lag(0.08).clip(0, 1.4);
			var dcy   = In.kr(fxDecayBus).lag(0.12).clip(0.35, 0.94);
			var gate  = In.kr(fxGateBus).lag(0.003).clip(0, 1);
			var dGain = In.kr(directGainBus).lag(0.05);
			var hp    = HPF.ar(sig * gate, 185);
			var tapL  = LPF.ar(HPF.ar(CombC.ar(hp[0], 0.85, 0.3214, 1.55), 250), 3400);
			var tapR  = LPF.ar(HPF.ar(CombC.ar(hp[1], 0.85, 0.4286, 1.75), 250), 3100);
			var tape  = asymSat.value([tapR, tapL] * 0.72, 2.2, 0.05);
			var sp1   = AllpassC.ar(hp, 0.06, [0.019, 0.025] + LFNoise1.kr(0.35 ! 2).range(-0.0005, 0.0005), 0.32);
			var sp2   = AllpassC.ar(sp1, 0.06, [0.031, 0.039], 0.42);
			var sprg  = LPF.ar(HPF.ar(FreeVerb2.ar(sp2[0], sp2[1], mix: 1.0, room: dcy, damp: 0.45), 180), 6200);
			var ret   = ((tape * 0.64) + (sprg * 0.56)) * amt * 0.56 * gate;
			Out.ar(mainOut, Sanitize.ar(LeakDC.ar(ret)));
			Out.ar(fxStereoOut, Sanitize.ar(LeakDC.ar(ret * dGain)));
		}).add;`
      : gp.fxStyle === 'industrial_void'
        ? `		// INDUSTRIAL / DARK VOID SPACE (Diffused Metallic Cavern + Modulated Dark Tail)
		SynthDef(\\mcGlobalFx, {
			arg fxInBus = 0, mainOut = 0, fxStereoOut = ${fxOutCh},
				fxAmtBus = 0, fxDecayBus = 0, fxGateBus = 0, directGainBus = 0;
			var sig   = In.ar(fxInBus, 2);
			var amt   = In.kr(fxAmtBus).lag(0.08).clip(0, 1.4);
			var dcy   = In.kr(fxDecayBus).lag(0.15).clip(0.20, 0.95);
			var gate  = In.kr(fxGateBus).lag(0.003).clip(0, 1);
			var dGain = In.kr(directGainBus).lag(0.05);
			var hp    = HPF.ar(DelayC.ar(sig * gate, 0.08, 0.032), 160);
			var d1    = AllpassC.ar(hp, 0.08, [0.027, 0.034] + LFNoise1.kr(0.28 ! 2).range(-0.0007, 0.0007), 0.38);
			var d2    = AllpassC.ar(d1, 0.08, [0.043, 0.051] + LFNoise1.kr(0.22 ! 2).range(-0.0008, 0.0008), 0.48);
			var dark  = FreeVerb2.ar(d2[0], d2[1], mix: 1.0, room: dcy, damp: 0.58);
			var ret   = LPF.ar(HPF.ar(asymSat.value(dark, 1.35, 0.02), 145), 6800) * amt * 0.48 * gate;
			Out.ar(mainOut, Sanitize.ar(LeakDC.ar(ret)));
			Out.ar(fxStereoOut, Sanitize.ar(LeakDC.ar(ret * dGain)));
		}).add;`
        : `		// CONCERT / BAYREUTH HALL SPACE (Allpass Diffused Stereo Hall with 3ms Hard-Gate Rupture Cutoff)
		SynthDef(\\mcGlobalFx, {
			arg fxInBus = 0, mainOut = 0, fxStereoOut = ${fxOutCh},
				fxAmtBus = 0, fxDecayBus = 0, fxGateBus = 0, directGainBus = 0;
			var sig   = In.ar(fxInBus, 2);
			var amt   = In.kr(fxAmtBus).lag(0.10).clip(0, 1.4);
			var dcy   = In.kr(fxDecayBus).lag(0.15).clip(0.20, 0.95);
			var gate  = In.kr(fxGateBus).lag(0.003).clip(0, 1);
			var dGain = In.kr(directGainBus).lag(0.05);
			var hp    = HPF.ar(DelayC.ar(sig * gate, 0.06, 0.024), 160);
			var d1    = AllpassC.ar(hp, 0.06, [0.021, 0.027] + LFNoise1.kr(0.24 ! 2).range(-0.0005, 0.0005), 0.24);
			var d2    = AllpassC.ar(d1, 0.06, [0.035, 0.041] + LFNoise1.kr(0.20 ! 2).range(-0.0006, 0.0006), 0.34);
			var hall  = FreeVerb2.ar(d2[0], d2[1], mix: 1.0, room: dcy, damp: 0.40);
			var ret   = LPF.ar(HPF.ar(hall, 150), 8400) * amt * 0.46 * gate;
			Out.ar(mainOut, Sanitize.ar(LeakDC.ar(ret)));
			Out.ar(fxStereoOut, Sanitize.ar(LeakDC.ar(ret * dGain)));
		}).add;`;

  const sec6HeaderLines = companionCtx.section6Text
    ? companionCtx.section6Text
        .split('\n')
        .slice(0, 14)
        .map((l) => `//   ${l.replace(/\r/g, '').trim()}`)
        .join('\n')
    : '//   (No Section 6 processing notes present in companion markdown; clean studio defaults applied.)';

  const vocalHeaderNote = elevenLabsAssets?.manifestPath
    ? `// Vocals & Foley: UNIFIED ELEVENLABS ASSETS LOADED (${elevenLabsAssets.vocalSections.length} music sections, ${elevenLabsAssets.vocalClips.length} TTS/mob clips, ${Object.keys(elevenLabsAssets.foleyBanks || {}).length} foley banks)`
    : parsedData.vocals?.hasLyrics
      ? `// Vocals: LYRICS DETECTED (${parsedData.vocals.lyricLineCount} line(s)) — place ElevenLabs stems in assets_manifest.scd or use centralized studio vocal WAV banks.`
      : parsedData.vocals?.hasVocalVoices
        ? `// Vocals: Vocal/choir voice(s) (${parsedData.vocals.vocalVoiceIds.join(', ')}) realized via centralized studio vocal/choir WAV banks.`
        : `// Vocals: Instrumental score (no lyrical vocal voices detected).`;

  const defaultAssetsManifestPath = elevenLabsAssets?.manifestPath
    ? scStr(path.resolve(elevenLabsAssets.manifestPath))
    : scStr(path.resolve(path.dirname(dataFiles.evPath), 'assets_el', stem, 'assets_manifest.scd'));

  const forkNote = parsedData.forkDirectives?.length
    ? `// abc2midi-llm Fork Directives Realized in Compiled MIDI: ${parsedData.forkDirectives.join(', ')}`
    : `// Compiled via: ${scStr(parsedData.compiledBy || 'abc2midi')}`;

  return `// ============================================================================
// MEDIOCRE SC3 STUDIO PATCH — "${scStr(parsedData.title)}"
// Genre: ${scStr(companionCtx.genre)} (${scStr(companionCtx.classicalGenre)} x ${scStr(companionCtx.modernGenre)})
// Source ABC: ${scStr(parsedData.abcSource)}
${forkNote}
// Architecture: ${nV} Voices -> ${reqOuts} JACK2 Outputs
//   JACK 1..2           (SC 0..1)           : Stereo Master Mix
//   JACK 3..${nV + 2}          (SC 2..${nV + 1})          : ${nV} Discrete Mono Voice Stems (postFx / preFx)
//   JACK ${nV + 3}..${reqOuts}         (SC ${fxOutCh}..${fxOutCh + 1})         : Stereo Global FX Return (${gp.fxStyle})
// Duration: ${scNum(parsedData.durationSec, 3)}s | ${parsedData.totalBars} bars | ${parsedData.totalEvents} notes | ${parsedData.totalCcs} CCs | ${parsedData.totalPbs} PBs
// 100% Central 48 kHz / 24-bit Studio WAV Banks (ZERO SF2!) + 100% Core SC3 UGens
${vocalHeaderNote}
//
// Section 6 Audio Processing Notes (Piece-Isolated):
${sec6HeaderLines}
// ============================================================================
(
var manifestPath = "SC3_SAMPLE_MANIFEST".getenv;
var onsetPath;
if(manifestPath.isNil or: { manifestPath.size == 0 }) {
	manifestPath = "${scStr(mixPlan.manifestPath)}";
};
if(File.exists(manifestPath)) {
	manifestPath.load;
} {
	">>> [MEDIOCRE SC3 WARNING] Studio sample manifest not found at: % (using synthesis fallback)".format(manifestPath).postln;
	~studioSampleManifest = IdentityDictionary.new;
};
onsetPath = PathName(manifestPath).pathOnly ++ "zone_onsets.scd";
if(~studioZoneOnsets.isNil and: { File.exists(onsetPath) }) {
	onsetPath.load;
};
~sc3Assets = nil;
if(File.exists("${defaultAssetsManifestPath}")) {
	"${defaultAssetsManifestPath}".load;
};

~patch = Environment.new;
~patch[\\name]           = "${scStr(stem)}";
~patch[\\title]          = "${scStr(parsedData.title)}";
~patch[\\evPath]         = "${scStr(path.resolve(dataFiles.evPath))}";
~patch[\\ccPath]         = "${scStr(path.resolve(dataFiles.ccPath))}";
~patch[\\pbPath]         = "${scStr(path.resolve(dataFiles.pbPath))}";
~patch[\\exactDur]       = ${scNum(parsedData.durationSec, 4)};
~patch[\\numVoices]      = ${nV};
~patch[\\numStereoBuses] = 1;
~patch[\\requiredOuts]   = ${reqOuts};
~patch[\\isPlaying]      = false;
~patch[\\graphArmed]     = false;

~patch[\\voiceIds]       = [${voiceIdsSc}];
~patch[\\voiceTrims]     = [${voiceTrimsSc}];
~patch[\\voicePans]      = [${voicePansSc}];
~patch[\\voiceFxBase]    = [${voiceFxSc}];
~patch[\\initHpf]        = [${voiceHpfSc}];
~patch[\\dynEqFreqs]     = [${voiceDynFreqSc}];
~patch[\\dynEqMaxCuts]   = [${voiceDynMaxSc}];
~patch[\\voiceIsSub]     = [${voiceIsSubSc}];
~patch[\\voiceIsDrum]    = [${voiceIsDrumSc}];
~patch[\\initMacroA]     = [${customMacroASc}];
~patch[\\initMacroB]     = [${customMacroBSc}];
~patch[\\initBanks]      = [${voiceInitBanksSc}];
~patch[\\activeBank]     = ~patch[\\initBanks].copy;
~patch[\\curGateScale]   = Array.fill(${nV}, { 1.0 });

if(("SC3_NRT_SCORE_PATH".getenv ? "").size == 0 and: { Server.default.serverRunning.not }) {
	Server.default.options.numOutputBusChannels  = ${reqOuts};
	Server.default.options.memSize               = 2.pow(19).asInteger;
	Server.default.options.numWireBufs           = 512;
	Server.default.options.maxNodes              = 8192;
	Server.default.options.numAudioBusChannels   = 256;
	Server.default.options.numControlBusChannels = 4096;
	Server.default.options.numBuffers            = 2048;
	Server.default.options.blockSize             = 128;
	Server.default.options.threads               = 8;
};

~mcInitPatch = { |s, isNrt = false, nrtOutPath = nil, nrtStart = 0.0, nrtEnd = -1.0|
	var p = ~patch;
	var nV = ${nV};
	var nrtMsgs = List.new, nrtSeq = 0, nextBufNum = 0;
	var preDefs = SynthDescLib.global.synthDescs.keys.copy;
	var addNrtMsg = { |t, m| nrtMsgs.add([t.asFloat, nrtSeq, m]); nrtSeq = nrtSeq + 1; };
	var allocBuf = { |pth|
		if(isNrt) {
			var b = Buffer(s, nil, nil, nextBufNum);
			var sf = SoundFile.new;
			nextBufNum = nextBufNum + 1;
			if(sf.openRead(pth)) {
				b.numFrames = sf.numFrames;
				b.numChannels = sf.numChannels;
				b.sampleRate = sf.sampleRate;
				sf.close;
			} {
				b.numFrames = 0; b.numChannels = 1; b.sampleRate = 48000;
			};
			addNrtMsg.(0.0, [\\b_allocRead, b.bufnum, pth, 0, -1]);
			b;
		} {
			Buffer.read(s, pth);
		};
	};
	var asymSat = { |x, drv = 1.4, bias = 0.04|
		var d = Clip.kr(drv, 0.5, 10.0);
		(((x * d) + bias).tanh - bias.tanh) / d.sqrt.max(0.75)
	};
	var readSus = { |buf, rate, startFr = 0.0|
		var nFr   = BufFrames.kr(buf).max(4096);
		var s0    = Clip.kr(startFr, 0.0, nFr * 0.25);
		var p1    = (nFr * 0.30).max(s0 + 1024);
		var p2    = (nFr * 0.82).max(p1 + 2048);
		var spanF = (p2 - p1).max(1024);
		var ph    = Phasor.ar(0, BufRateScale.kr(buf) * rate, s0, nFr * 8.0, s0);
		var inLoop = (ph >= p1);
		var phA   = Select.ar(inLoop, [ph, p1 + ((ph - p1).wrap(0, spanF))]);
		var phB   = p1 + ((ph - p1 + (spanF * 0.5)).wrap(0, spanF));
		var wA    = Select.ar(inLoop, [DC.ar(1.0), (((phA - p1) / spanF) * pi).sin.squared]);
		var wB    = Select.ar(inLoop, [DC.ar(0.0), (((phB - p1) / spanF) * pi).sin.squared]);
		(BufRd.ar(2, buf, phA, 0, 4) * wA) + (BufRd.ar(2, buf, phB, 0, 4) * wB)
	};
	var neededBanks = [${neededBanksSc}];
	var pathCache = Dictionary.new;
	var byV, ccByV, pbByV, maxEnd = 0.0, totEv = 0, totCc = 0, totPb = 0;
	p[\\emitBundle] = if(isNrt) { { |fn| fn.value } } { { |fn| s.makeBundle(0.04, fn) } };

	// ========================================================================
	// 1. FALLBACK STUDIO CORE-UGEN SYNTHDEFS (ONLY THOSE USED BY THIS PIECE)
	// ========================================================================
${emitIf('acousticSus', `	// A. Acoustic Sustained (Clean Studio Orchestral Strings/Brass/Winds/Reeds/Choir/Organ — ZERO un-scored saturation!)
	SynthDef(\\mcAcousticSus, {
		arg out = 0, pbBus = 0, modBus = 0, buf = 0, root = 60, gain = 1.0,
			midinote = 60, sustain = 0.8, amp = 0.65,
			atk = 0.016, rel = 0.18, hpf = 60, lpf = 13500,
			warmHz = 420.0, warmDb = 1.0, presHz = 2400.0, presDb = 1.2,
			isStac = 0.0, isFast = 0.0, startOffsetSec = 0.0;
		var dur   = sustain.clip(0.025, 36.0);
		var pb    = In.kr(pbBus).lag(0.015).clip(-36.0, 36.0);
		var cc1   = In.kr(modBus).lag(0.04).clip(0.0, 1.0);
		var vibSt = SinOsc.kr(5.3 + (cc1 * 2.0), Rand(0, 6.28)) * (cc1 * 0.24);
		var rate  = (midinote + pb + vibSt - root).midiratio.clip(0.125, 8.0);
		var sFr   = (startOffsetSec.clip(0.0, 0.32) * BufSampleRate.kr(buf)).min(BufFrames.kr(buf) * 0.25);
		var aT    = Select.kr(isStac, [atk.clip(0.003, 0.28).min(dur * 0.35), 0.003]);
		var rT    = Select.kr(isStac, [rel.clip(0.035, 1.1).min(dur * 0.85 + 0.12), 0.04]);
		var env   = EnvGen.kr(Env([0, 1, 0.90, 0], [aT, (dur - aT).max(0.014), rT], [1.6, -0.4, -3.2]), doneAction: 2);
		var susS  = readSus.(buf, rate, sFr) * gain;
		var fstS  = PlayBuf.ar(2, buf, BufRateScale.kr(buf) * rate, startPos: sFr, loop: 0) * gain;
		var raw   = SelectX.ar(isFast, [susS, fstS]);
		var eq0   = HPF.ar(LPF.ar(raw, lpf.clip(700, 17500)), hpf.clip(22, 800));
		var eq1   = BPeakEQ.ar(BPeakEQ.ar(eq0, warmHz, 1.1, warmDb), presHz, 1.0, presDb);
		Out.ar(out, Sanitize.ar(LeakDC.ar(eq1 * env * amp * 0.72)));
	}).add;`)}
${emitIf('pluckedMallet', `	// B. Acoustic Plucked / Struck / Mallet / Keyboard (Clean Studio WAV — ZERO un-scored saturation!)
	SynthDef(\\mcStudioPluck, {
		arg out = 0, pbBus = 0, buf = 0, root = 60, gain = 1.0,
			midinote = 60, sustain = 0.5, amp = 0.68,
			rel = 0.35, hpf = 45, lpf = 14500, warmHz = 420.0, warmDb = 1.0, startOffsetSec = 0.0;
		var dur   = sustain.clip(0.028, 28.0);
		var pb    = In.kr(pbBus).lag(0.015).clip(-36.0, 36.0);
		var rate  = BufRateScale.kr(buf) * (midinote + pb - root).midiratio.clip(0.125, 8.0);
		var sFr   = (startOffsetSec.clip(0.0, 0.15) * BufSampleRate.kr(buf)).min(BufFrames.kr(buf) * 0.18);
		var rT    = rel.clip(0.06, 2.2);
		var env   = EnvGen.kr(Env([0, 1, 0.92, 0], [0.002, (dur - 0.002).max(0.02), rT], [1.8, -0.4, -3.0]), doneAction: 2);
		var raw   = PlayBuf.ar(2, buf, rate, startPos: sFr, loop: 0) * gain;
		var eqd   = BPeakEQ.ar(HPF.ar(LPF.ar(raw, lpf.clip(700, 17500)), hpf.clip(22, 800)), warmHz, 1.1, warmDb);
		Out.ar(out, Sanitize.ar(LeakDC.ar(eqd * env * amp * 0.74)));
	}).add;`)}
${emitIf('contrabassReed', `	// C. Contrabass / Baritone Sax MC (Close-miked reed buzz + percussive slap)
	SynthDef(\\mcContrabassReed, {
		arg out = 0, pbBus = 0, modBus = 0, buf = 0, root = 40, gain = 1.0,
			midinote = 40, sustain = 0.28, amp = 0.76, isStac = 0.0, isAcc = 0.0;
		var dur   = sustain.clip(0.028, 22.0);
		var pb    = In.kr(pbBus).lag(0.015).clip(-36.0, 36.0);
		var cc1   = In.kr(modBus).lag(0.04).clip(0.0, 1.0);
		var f0    = (midinote + pb).midicps.clip(36.0, 440.0);
		var rate  = (midinote + pb - root).midiratio.clip(0.125, 8.0);
		var aT    = Select.kr(isStac, [0.007, 0.0025]);
		var rT    = Select.kr(isStac, [0.095, 0.032]);
		var env   = EnvGen.kr(Env([0, 1, 0.92, 0], [aT, (dur - aT).max(0.014), rT], [2.2, -0.5, -4.0]), doneAction: 2);
		var raw   = readSus.(buf, rate) * gain;
		var slap  = BPF.ar(WhiteNoise.ar(0.75 ! 2), 1850, 0.55) * EnvGen.kr(Env.perc(0.0005, 0.014)) * (0.28 + (isStac * 0.36) + (isAcc * 0.28));
		var buzz  = BPF.ar(Saw.ar(f0 * [0.997, 1.003]), (f0 * 3.8).clip(160, 1400), 0.65) * (0.24 + (cc1 * 0.22));
		var eqd   = BPeakEQ.ar(BPeakEQ.ar(HPF.ar(LPF.ar((raw * 0.88) + buzz + slap, 5800), 44), 190, 1.1, 2.4), 1350, 1.0, 4.0);
		var sat   = asymSat.value(eqd, 2.15 + (isAcc * 0.65), 0.055);
		Out.ar(out, Sanitize.ar(LeakDC.ar(sat * env * amp * 0.80)));
	}).add;`)}
${emitIf('anvil', `	// D. Tuned Forged-Iron Anvil (supports Section 6 anvilDecayBus shortening)
	SynthDef(\\mcAnvil, {
		arg out = 0, decayBus = 0, buf = 0, gain = 1.0, midinote = 72, sustain = 0.4, amp = 0.70, isAcc = 0.0;
		var dur   = sustain.clip(0.03, 3.0);
		var dSc   = In.kr(decayBus).lag(0.04).clip(0.25, 1.2);
		var f0    = midinote.midicps.clip(180.0, 3200.0);
		var env   = EnvGen.kr(Env([0, 1, 0.85, 0], [0.0012, (dur.min(0.60) * dSc).max(0.018), (0.32 * dSc).max(0.05)], [2.0, -1.2, -3.5]), doneAction: 2);
		var rate  = ((midinote - 72.0) * 0.28).clip(-10, 14).midiratio;
		var realA = PlayBuf.ar(2, buf, BufRateScale.kr(buf) * rate, loop: 0) * gain;
		var imp   = HPF.ar(WhiteNoise.ar(0.85 ! 2) * EnvGen.kr(Env.perc(0.0005, 0.012)), 420);
		var m1    = Ringz.ar(imp, f0, 0.30 * dSc) * 0.42;
		var m2    = Ringz.ar(imp, (f0 * 2.756).min(11000), 0.15 * dSc) * 0.22;
		var m3    = Ringz.ar(imp, (f0 * 4.18).min(13000), 0.08 * dSc) * 0.12;
		var iron  = asymSat.value((realA * 0.82) + ((m1 + m2 + m3) * 0.62), 1.9 + (isAcc * 0.6), 0.04);
		Out.ar(out, Sanitize.ar(LeakDC.ar(HPF.ar(LPF.ar(iron, 9800), 210) * env * amp * 0.72)));
	}).add;`)}
${emitIf('acid303', `	// E. TB-303 Acid Lead / Bass (CC74 cutoff + CC71 resonance + accent squelch)
	SynthDef(\\mcTB303, {
		arg out = 0, pbBus = 0, cutBus = 0, resBus = 0, midinote = 60, sustain = 0.16, amp = 0.72, isAcc = 0.0, isStac = 0.0;
		var dur   = sustain.clip(0.025, 4.0);
		var pb    = In.kr(pbBus).lag(0.015).clip(-36.0, 36.0);
		var cc74  = In.kr(cutBus).lag(0.03).clip(0.0, 1.0);
		var cc71  = In.kr(resBus).lag(0.03).clip(0.0, 1.0);
		var f0    = (midinote + pb).midicps.clip(48.0, 4200.0);
		var rT    = Select.kr(isStac, [dur.min(0.14).max(0.03), 0.028]);
		var env   = EnvGen.kr(Env([0, 1, 0.85, 0], [0.0025, (dur - 0.0025).max(0.014), rT], [2.0, -0.8, -3.5]), doneAction: 2);
		var accB  = (isAcc * 0.50 + (amp > 0.78).asFloat * 0.30).clip(0, 1);
		var cutM  = cc74.linexp(0.0, 1.0, 0.55, 1.75);
		var fPeak = (f0 * (4.2 + (accB * 4.2)) * cutM).clip(650, 9000);
		var fBase = (f0 * 1.45 * cutM).clip(180, 2800);
		var fEnv  = EnvGen.kr(Env([fBase, fPeak, fBase * 1.15], [0.004, dur.min(0.16).max(0.035)], [2.0, -4.5]));
		var osc   = (Saw.ar(f0 * [0.999, 1.001]) * 0.76) + (Pulse.ar(f0, 0.38) * 0.24 * (f0 < 1800));
		var filt  = MoogFF.ar(osc, fEnv.clip(160, 9600), (2.4 + (accB * 0.65) + (cc71 * 0.65)).clip(2.0, 3.55));
		var drv   = asymSat.value(filt * (1.35 + (accB * 0.50)), 2.85, 0.055);
		Out.ar(out, Sanitize.ar(LeakDC.ar(HPF.ar(LPF.ar(drv, 9800), 95) * env * amp * 0.68)));
	}).add;`)}
${emitIf('buchlaFm', `	// F. Buchla / Eurorack West-Coast FM & Ring-Mod
	SynthDef(\\mcBuchlaFM, {
		arg out = 0, pbBus = 0, modBus = 0, midinote = 84, sustain = 0.20, amp = 0.62, isAcc = 0.0;
		var dur   = sustain.clip(0.025, 6.0);
		var pb    = In.kr(pbBus).lag(0.015).clip(-36.0, 36.0);
		var cc1   = In.kr(modBus).lag(0.04).clip(0.0, 1.0);
		var f0    = (midinote + pb).midicps.clip(80.0, 4400.0);
		var env   = EnvGen.kr(Env([0, 1, 0.82, 0], [0.002, (dur - 0.002).max(0.014), 0.075], [2.2, -1.0, -3.6]), doneAction: 2);
		var idxE  = EnvGen.kr(Env([1.0, 0.22], [dur.min(0.18).max(0.03)], -3.5));
		var idxS  = f0.linlin(900.0, 3800.0, 1.0, 0.26).clip(0.24, 1.0) * (1.0 + (cc1 * 0.55));
		var mod1  = SinOsc.ar((f0 * 1.4142).min(9500)) * f0 * (1.35 * idxE * idxS);
		var mod2  = SinOsc.ar((f0 * 2.758).min(11000)) * f0 * (0.45 * idxE * idxS);
		var car   = SinOsc.ar((f0 * [0.998, 1.002] + mod1 + mod2).clip(40, 14000));
		var fold  = (car * (1.75 + (isAcc * 0.75))).sin;
		var rm    = car * SinOsc.ar((f0 * 1.618).min(9000)) * 0.35;
		var raw   = (fold * 0.74) + (rm * 0.42);
		var tilt  = BHiShelf.ar(HPF.ar(LPF.ar(raw, 10800), 180), 4200, 0.85, 2.2);
		Out.ar(out, Sanitize.ar(LeakDC.ar(tilt * env * amp * 0.56)));
	}).add;`)}
${emitIf('pitchSnare', `	// G. Pitch-Rushed Breakcore Comb Snare
	SynthDef(\\mcPitchSnare, {
		arg out = 0, pbBus = 0, buf = 0, gain = 1.0, midinote = 76, sustain = 0.08, amp = 0.76, isAcc = 0.0;
		var dur   = sustain.clip(0.010, 1.8);
		var pb    = In.kr(pbBus).lag(0.015).clip(-36.0, 36.0);
		var f0    = (midinote + pb).midicps.clip(110.0, 4400.0);
		var rT    = dur.linlin(0.012, 0.18, 0.014, 0.048).clip(0.012, 0.055);
		var env   = EnvGen.kr(Env([0, 1, 0.86, 0], [0.0006, (dur - 0.0008).max(0.006), rT], [2.4, -0.8, -4.0]), doneAction: 2);
		var sRate = ((midinote + pb - 72.0) * 0.30).clip(-10, 16).midiratio;
		var realS = PlayBuf.ar(2, buf, BufRateScale.kr(buf) * sRate, loop: 0) * gain;
		var noise = BPF.ar(WhiteNoise.ar(0.85 ! 2), (f0 * 2.0).clip(800, 8800), 0.75) * EnvGen.kr(Env.perc(0.0005, dur.min(0.12).max(0.012)));
		var buzz  = CombC.ar((realS * 0.65) + (noise * 0.72), 0.02, (1.0 / f0).clip(0.00023, 0.015), dur.min(0.18).max(0.022));
		var drv   = asymSat.value((realS * 0.55) + (buzz * 0.68), 2.45 + (isAcc * 0.80), 0.045);
		var hiCut = ((midinote - 80.0).max(0.0) * -0.24).clip(-5.5, 0.0);
		var sig   = BHiShelf.ar(HPF.ar(LPF.ar(drv, 10800), 180), 3200.0, 0.85, hiCut);
		Out.ar(out, Sanitize.ar(LeakDC.ar(sig * env * amp * 0.64)));
	}).add;`)}
${emitIf('tunedKick', `	// G2. Tuned Kick
	SynthDef(\\mcTunedKick, {
		arg out = 0, kickScOut = 0, pbBus = 0, buf = 0, gain = 1.0,
			midinote = 40, sustain = 0.16, amp = 0.88, isAcc = 0.0;
		var dur   = sustain.clip(0.010, 1.5);
		var pb    = In.kr(pbBus).lag(0.015).clip(-36.0, 36.0);
		var f0    = (midinote + pb).midicps.clip(38.0, 220.0);
		var bodyT = dur.min(0.22).max(0.014);
		var env   = EnvGen.kr(Env([0, 1, 0.90, 0], [0.0005, (bodyT - 0.001).max(0.008), bodyT.min(0.045).max(0.012)], [2.2, -0.8, -3.8]), doneAction: 2);
		var fEnv  = EnvGen.kr(Env([(f0 * 3.2).min(420), f0 * 1.15, f0], [0.006, bodyT.min(0.09).max(0.012)], -3.8));
		var core  = SinOsc.ar(fEnv) * 0.95;
		var click = BPF.ar(WhiteNoise.ar(0.85), 2500, 0.55) * EnvGen.kr(Env.perc(0.0003, 0.008)) * 0.42;
		var smp   = PlayBuf.ar(2, buf, BufRateScale.kr(buf) * ((midinote - 42.0) * 0.25).clip(-6, 8).midiratio, loop: 0) * gain * 0.48;
		var drv   = asymSat.value([core + click, core + click] + smp, 3.6 + (isAcc * 0.9), 0.07);
		var sig   = HPF.ar(LPF.ar(drv, 5800), 32);
		var mono  = Mix.ar(sig) * 0.5;
		Out.ar(out, Sanitize.ar(LeakDC.ar(sig * env * amp * 0.88)));
		Out.ar(kickScOut, Sanitize.ar(HPF.ar(mono, 36) * env * amp));
	}).add;`)}
${emitIf('dubSiren', `	// H. Sound-System Dub Siren / Square Lead (CC1 LFO + Section 6 softenBus)
	SynthDef(\\mcDubSiren, {
		arg out = 0, pbBus = 0, modBus = 0, softenBus = 0, midinote = 84, sustain = 0.5, amp = 0.62, isAcc = 0.0;
		var dur   = sustain.clip(0.03, 24.0);
		var pb    = In.kr(pbBus).lag(0.015).clip(-36.0, 36.0);
		var cc1   = In.kr(modBus).lag(0.04).clip(0.0, 1.0);
		var soft  = In.kr(softenBus).lag(0.10).clip(0.0, 1.0);
		var f0    = (midinote + pb).midicps.clip(140.0, 2600.0);
		var env   = EnvGen.kr(Env([0, 1, 0.90, 0], [0.005, (dur - 0.005).max(0.02), dur.min(0.30).max(0.07)], [1.8, -0.4, -3.2]), doneAction: 2);
		var lfo   = SinOsc.kr(6.0 + (cc1 * 4.5)) * (0.004 + (cc1 * 0.028));
		var sq    = Pulse.ar(f0 * (1.0 + lfo) * [0.9985, 1.0015], 0.50);
		var warm  = SinOsc.ar(f0 * (1.0 + lfo) * [0.9985, 1.0015]) * 0.72 + (LFTri.ar(f0 * (1.0 + lfo)) * 0.34);
		var src   = SelectX.ar(soft * 0.68, [sq, warm]);
		var lpfHz = soft.linexp(0.0, 1.0, 6200.0, 3100.0);
		var drv   = asymSat.value(LPF.ar(HPF.ar(src, 220), lpfHz), 1.85 - (soft * 0.55) + (isAcc * 0.35), 0.04);
		Out.ar(out, Sanitize.ar(LeakDC.ar(drv * env * amp * 0.56)));
	}).add;`)}
${emitIf('rottingEcho', `	// I. Tape-Degraded Dub / Rotting Echo Voice
	SynthDef(\\mcRottingEcho, {
		arg out = 0, pbBus = 0, modBus = 0, midinote = 60, sustain = 0.4, amp = 0.64, isAcc = 0.0;
		var dur   = sustain.clip(0.03, 18.0);
		var pb    = In.kr(pbBus).lag(0.015).clip(-36.0, 36.0);
		var cc1   = In.kr(modBus).lag(0.05).clip(0.0, 1.0);
		var f0    = (midinote + pb).midicps.clip(36.0, 2600.0);
		var wow   = SinOsc.kr(1.8 + (cc1 * 3.2), Rand(0, 6.28)) * (0.006 + (cc1 * 0.014));
		var env   = EnvGen.kr(Env([0, 1, 0.86, 0], [0.008, (dur - 0.008).max(0.02), dur.min(0.45).max(0.10)], [1.6, -0.6, -3.0]), doneAction: 2);
		var osc   = (Saw.ar(f0 * (1.0 + wow) * [0.993, 1.007]) * 0.56) + (Pulse.ar(f0 * (1.0 - wow), 0.36) * 0.36);
		var cut   = midinote.linexp(28.0, 88.0, 680.0, 4400.0);
		var grit  = asymSat.value(RLPF.ar(osc, cut, 0.58), 2.45 + (isAcc * 0.5) + (cc1 * 0.8), 0.06);
		var dubC  = [
			DelayC.ar(grit[0], 0.05, 0.014 + SinOsc.kr(0.45, 0).range(-0.002, 0.002)),
			DelayC.ar(grit[1], 0.05, 0.023 + SinOsc.kr(0.39, pi).range(-0.002, 0.002))
		];
		Out.ar(out, Sanitize.ar(LeakDC.ar(HPF.ar(LPF.ar((grit * 0.62) + (dubC * 0.58), 5200), 80) * env * amp * 0.64)));
	}).add;`)}
${emitIf('growlBass', `	// J. Industrial Growl / Fuzz Bass
	SynthDef(\\mcGrowlBass, {
		arg out = 0, pbBus = 0, modBus = 0, buf = 0, root = 48, gain = 1.0,
			midinote = 44, sustain = 0.5, amp = 0.78, isAcc = 0.0;
		var dur   = sustain.clip(0.028, 24.0);
		var pb    = In.kr(pbBus).lag(0.015).clip(-36.0, 36.0);
		var cc1   = In.kr(modBus).lag(0.04).clip(0.0, 1.0);
		var f0    = (midinote + pb).midicps.clip(42.0, 920.0);
		var rate  = (midinote + pb - root).midiratio.clip(0.125, 8.0);
		var env   = EnvGen.kr(Env([0, 1, 0.92, 0], [0.004, (dur - 0.004).max(0.016), dur.min(0.18).max(0.045)], [2.0, -0.4, -3.4]), doneAction: 2);
		var raw   = readSus.(buf, rate) * gain;
		var snarl = Saw.ar(f0 * [0.994, 1.006]) * 0.42 + (Pulse.ar(f0 * 0.5, 0.44) * 0.20 * (f0 > 95));
		var fuzz  = asymSat.value((raw * 1.45) + snarl, 4.4 + (isAcc * 1.1) + (cc1 * 0.9), 0.10);
		var cab   = BPeakEQ.ar(BPeakEQ.ar(HPF.ar(LPF.ar(fuzz, 3600), 86), 240, 1.1, 2.2), 1150, 1.0, 2.6);
		Out.ar(out, Sanitize.ar(LeakDC.ar(cab * env * amp * 0.66)));
	}).add;`)}
${emitIf('subBass', `	// K. Pure Fundamental Sub-Bass
	SynthDef(\\mcSubReese, {
		arg out = 0, pbBus = 0, cutBus = 0, midinote = 36, sustain = 0.8, amp = 0.84, isAcc = 0.0, reeseAmt = 0.0;
		var dur   = sustain.clip(0.03, 36.0);
		var pb    = In.kr(pbBus).lag(0.015).clip(-36.0, 36.0);
		var cc74  = In.kr(cutBus).lag(0.04).clip(0.0, 1.0);
		var f0    = (midinote + pb).midicps.clip(24.0, 220.0);
		var env   = EnvGen.kr(Env([0, 1, 0.95, 0], [0.004, (dur - 0.004).max(0.018), dur.min(0.26).max(0.045)], [1.6, -0.3, -3.2]), doneAction: 2);
		var pure  = SinOsc.ar(f0);
		var rCut  = (f0 * cc74.linexp(0.0, 1.0, 2.6, 6.2)).clip(140, 620);
		var rBody = HPF.ar(LPF.ar(Saw.ar(f0 * [0.993, 1.007]) * 0.42, rCut), 75) * reeseAmt.clip(0.0, 1.0);
		var sig   = HPF.ar([pure, pure] + rBody, 24.0);
		Out.ar(out, Sanitize.ar(LeakDC.ar(sig * env * amp * 0.78)));
	}).add;`)}
${emitIf('pad', `	// L. Lush Atmospheric Synth Pad
	SynthDef(\\mcLushPad, {
		arg out = 0, pbBus = 0, cutBus = 0, modBus = 0, midinote = 60, sustain = 1.6, amp = 0.58, atk = 0.12, rel = 0.55;
		var dur   = sustain.clip(0.05, 36.0);
		var pb    = In.kr(pbBus).lag(0.02).clip(-36.0, 36.0);
		var cc74  = In.kr(cutBus).lag(0.06).clip(0.0, 1.0);
		var cc1   = In.kr(modBus).lag(0.06).clip(0.0, 1.0);
		var f0    = (midinote + pb).midicps.clip(40.0, 3200.0);
		var aT    = atk.clip(0.02, 0.8).min(dur * 0.45);
		var rT    = rel.clip(0.12, 2.0);
		var env   = EnvGen.kr(Env([0, 1, 0.88, 0], [aT, (dur - aT).max(0.02), rT], [1.4, -0.3, -2.6]), doneAction: 2);
		var osc   = (Saw.ar(f0 * [0.994, 1.006]) * 0.45) + (SinOsc.ar(f0 * [0.998, 1.002]) * 0.40) + (LFTri.ar(f0 * 2.0) * 0.15);
		var cutHz = cc74.linexp(0.0, 1.0, 520.0, 4800.0) * (1.0 + (cc1 * 0.35));
		var filt  = RLPF.ar(osc, cutHz.clip(320, 7200), 0.72);
		Out.ar(out, Sanitize.ar(LeakDC.ar(HPF.ar(filt, 85) * env * amp * 0.56)));
	}).add;`)}
${emitIf('feedback', `	// M. Band-Sculpted Feedback / Harsh Noise Chain
	SynthDef(\\mcFeedbackChain, {
		arg out = 0, pbBus = 0, cutBus = 0, resBus = 0, midinote = 64, sustain = 0.5, amp = 0.62, isAcc = 0.0;
		var dur   = sustain.clip(0.025, 24.0);
		var pb    = In.kr(pbBus).lag(0.015).clip(-36.0, 36.0);
		var cc74  = In.kr(cutBus).lag(0.025).clip(0.0, 1.0);
		var cc71  = In.kr(resBus).lag(0.025).clip(0.0, 1.0);
		var f0    = (midinote + pb).midicps.clip(38.0, 4200.0);
		var env   = EnvGen.kr(Env([0, 1, 0.90, 0], [0.003, (dur - 0.003).max(0.014), dur.min(0.18).max(0.03)], [2.0, -0.4, -3.5]), doneAction: 2);
		var src   = (Saw.ar(f0 * [0.992, 1.008]) * 0.45) + (WhiteNoise.ar(0.55 ! 2) * (0.45 + (cc71 * 0.45)));
		var bpHz  = (f0 * cc74.linexp(0.0, 1.0, 0.85, 3.8)).clip(90.0, 9200.0);
		var rq    = cc71.linlin(0.0, 1.0, 0.75, 0.14);
		var filt  = BPF.ar(src, bpHz, rq) * (1.8 + (cc71 * 2.2));
		var sat   = asymSat.value(filt, 3.8 + (isAcc * 1.2), 0.08);
		Out.ar(out, Sanitize.ar(LeakDC.ar(HPF.ar(LPF.ar(sat, 9600), 65) * env * amp * 0.58)));
	}).add;`)}

	// N. Studio Multi-Kit Drum Voice (100% Pure 48 kHz Studio WAV Playback + Sidechain Trigger — ZERO fake synth layers!)
	SynthDef(\\mcStudioDrum, {
		arg out = 0, kickScOut = 0, buf = 0, gain = 1.0, startOffsetSec = 0.0,
			amp = 0.92, pan = 0.0, rate = 1.0, hpf = 24, lpf = 18000,
			maxDur = 0.75, firesKickSc = 0.0;
		var sFr    = (startOffsetSec.clip(0.0, 0.12) * BufSampleRate.kr(buf)).min(BufFrames.kr(buf) * 0.20);
		var raw    = PlayBuf.ar(2, buf, BufRateScale.kr(buf) * rate, startPos: sFr, loop: 0) * gain;
		var env    = EnvGen.kr(Env([0, 1, 1, 0], [0.0005, (maxDur - 0.024).max(0.018), 0.024]), doneAction: 2);
		var filt   = HPF.ar(LPF.ar(raw, lpf.clip(200, 18500)), hpf.clip(20, 4000));
		var mono   = Mix.ar(filt) * 0.5;
		var panned = Balance2.ar(filt[0], filt[1], pan.clip(-0.92, 0.92));
		Out.ar(out, Sanitize.ar(LeakDC.ar(panned * env * amp)));
		Out.ar(kickScOut, Sanitize.ar(HPF.ar(mono, 34) * env * amp * firesKickSc));
	}).add;

	// O. Per-Voice Mixer Strip (Live CC7/10/11/91 + Score Dynamic HPF/LPF/Dynamic EQ + Sub Sidechain + Hard Gate)
	SynthDef(\\mcVoiceStrip, {
		arg inBus = 0, kickScBus = 0, sumOut = 0, fxOut = 0, directOut = 2,
			hpfBus = 0, trimBus = 0, secLpfBus = 0, dynEqBus = 0, subDuckBus = 0,
			masterGateBus = 0, ccVolBus = 0, ccExpBus = 0, ccPanBus = 0, ccRevBus = 0,
			directModeBus = 0, directGainBus = 0,
			dynEqFreq = 3600.0, dynEqRq = 0.72, dynEqMaxCut = 7.0,
			baseFxSend = 0.36, isSub = 0.0;
		var sig    = In.ar(inBus, 2);
		var kSc    = In.ar(kickScBus, 1);
		var hpHz   = In.kr(hpfBus).lag(0.06).clip(20.0, 4500.0);
		var trim   = In.kr(trimBus).lag(0.05).clip(0.0, 3.5);
		var secLpf = In.kr(secLpfBus).lag(0.08).clip(180.0, 18500.0);
		var deAmt  = In.kr(dynEqBus).lag(0.06).clip(0.0, 1.0);
		var sDuck  = In.kr(subDuckBus).lag(0.04).clip(0.0, 1.0) * isSub;
		var mGate  = In.kr(masterGateBus).lag(0.003).clip(0.0, 1.0);
		var ccVol  = In.kr(ccVolBus).lag(0.04).clip(0.0, 1.0);
		var ccExp  = In.kr(ccExpBus).lag(0.035).clip(0.0, 1.0);
		var ccPan  = In.kr(ccPanBus).lag(0.06).clip(-0.92, 0.92);
		var ccRev  = In.kr(ccRevBus).lag(0.04).clip(0.0, 1.0);
		var dMode  = In.kr(directModeBus).lag(0.02).clip(0, 1);
		var dGain  = In.kr(directGainBus).lag(0.05);

		var expG   = (0.22 + (0.78 * ccExp)).lag(0.025);
		var volG   = ccVol.clip(0.0, 1.0).lag(0.025); // True 0.0 MIDI CC7 silence supported!

		var s0     = BHiPass4.ar(sig, hpHz, 0.74);
		var sF     = LPF.ar(s0, secLpf);

		// True Envelope-Following Dynamic EQ (Section 6 harshness control)
		var detS   = BPF.ar(Mix.ar(sF) * 0.5, dynEqFreq, dynEqRq);
		var bDb    = Amplitude.kr(detS, 0.008, 0.065).max(1e-5).ampdb;
		var cutDb  = ((bDb - (-22.0)).max(0.0) * 0.80).clip(0.0, dynEqMaxCut) * deAmt;
		var eq1    = BPeakEQ.ar(sF, dynEqFreq, dynEqRq, cutDb.neg);

		// Optional kick sidechain ducking on sub-bass stems (only when subDuck > 0)
		var ducked = Compander.ar(eq1, kSc, thresh: 0.11, slopeBelow: 1.0, slopeAbove: 0.26, clampTime: 0.002, relaxTime: 0.052);
		var s1     = SelectX.ar(sDuck, [eq1, ducked]);

		// Unity correlated mono sum (* 0.5) for sub stems — zero artificial +3 dB boost and zero forced attenuation
		var subMon = Mix.ar(s1) * 0.5;
		var panned = SelectX.ar(isSub, [Balance2.ar(s1[0], s1[1], ccPan), [subMon, subMon]]);
		var wet    = panned * trim * expG * volG * mGate;
		var fxSend = (baseFxSend * ccRev.linlin(0.0, 1.0, 0.0, 1.75)).clip(0.0, 1.35);
		var dirM   = Mix.ar(SelectX.ar(dMode, [wet, sig])) * 0.5;

		Out.ar(sumOut, Sanitize.ar(LeakDC.ar(wet)));
		Out.ar(fxOut, Sanitize.ar(LeakDC.ar(wet * fxSend)));
		Out.ar(directOut, Sanitize.ar(LeakDC.ar(dirM * dGain)));
	}).add;

${globalFxDef}

	// Q. Pure Linear Summing Bus (ZERO in-patch mastering, ZERO multiband/glue/limiting — 32-bit float output ready for Crestiable!)
	SynthDef(\\mcMaster, {
		arg mainInBus = 0, kickScBus = 0, masterOut = 0,
			dynGainBus = 0, masterAmpBus = 0, masterMonBus = 0, mbSubDepthBus = 0, kickDuckBus = 0,
			glueAmtBus = 0, masterGateBus = 0;
		var sig    = In.ar(mainInBus, 2);
		var dynG   = In.kr(dynGainBus).lag(0.012).clip(0, 1.5);
		var mAmp   = In.kr(masterAmpBus).lag(0.06);
		var mMon   = In.kr(masterMonBus).lag(0.015).clip(0, 1);
		var mGate  = In.kr(masterGateBus).lag(0.003).clip(0, 1);
		var clean  = HPF.ar(LeakDC.ar(sig), 22.0);
		var out    = clean * mGate * dynG * mAmp;
		Out.ar(masterOut, Sanitize.ar(out * mMon));
	}).add;

	// R. Unified ElevenLabs Vocal Section Engine (Mode 0 = 100% pure transparent dry playback; SC3 customFxChains own vocal FX!)
	// 0=dry, 1=whisper, 2=megaphone, 3=distort, 4=phoneme, 5=stacked, 6=ethereal, 7=bbcut
	SynthDef(\\mcElVocalSection, {
		arg out = 0, buf = 0, dur = 15.0, gain = 0.85, amp = 1.0, modeIdx = 0, bpm = 120.0;
		var rawS   = PlayBuf.ar(2, buf, BufRateScale.kr(buf), loop: 0) * gain;
		var env    = EnvGen.kr(Env([0, 1, 1, 0], [0.012, (dur - 0.062).max(0.2), 0.050]), doneAction: 2);
		var clean  = HPF.ar(rawS, 65);
		var monoL  = Mix.ar(clean) * 0.5;
		var mDry   = clean;
		var mWhisp = MidEQ.ar(clean, 4200, 1.2, 2.2) * 0.92;
		var bpM    = BPF.ar(clean, 1650, 1.15) * 1.45 + (HPF.ar(LPF.ar(clean, 4600), 320) * 0.50);
		var mMega  = (asymSat.value(bpM * 1.18, 2.0, 0.04) * 0.88) + (clean * 0.20);
		var drvD   = asymSat.value(HPF.ar(LPF.ar(clean, 6400), 220) * 1.50, 3.0, 0.05);
		var mDist  = (clean * 0.72) + (drvD * 0.50);
		var slap   = HPF.ar(LPF.ar(DelayC.ar(monoL, 0.25, 0.092), 4200), 280);
		var mPhon  = (clean * 0.68) + (drvD * 0.52) + ([slap, DelayC.ar(slap, 0.04, 0.016)] * 0.28);
		var subO   = HPF.ar(LPF.ar(PitchShift.ar(monoL, 0.11, 0.5, 0.008, 0.012), 620), 105);
		var mStack = (clean * 0.80) + (mMega * 0.24) + (drvD * 0.44) + (subO.dup * 0.20);
		var shL    = PitchShift.ar(monoL, 0.14, 1.498, 0.03, 0.025);
		var shR    = PitchShift.ar(monoL, 0.14, 2.0, 0.03, 0.025);
		var mEther = (clean * 0.88) + (HPF.ar(LPF.ar([shL, shR], 5600), 280) * 0.22);
		// Mode 7: Beat-synced BBCut2 stutter/reverse/pitch-shatter (ONLY when explicitly tagged \\bbcut)
		var bSec   = (60.0 / bpm.clip(50.0, 220.0));
		var nFr    = BufFrames.kr(buf).max(4096);
		var srB    = BufSampleRate.kr(buf).max(8000);
		var grid16 = Impulse.kr((4.0 / bSec).clip(2.0, 18.0));
		var grid32 = Impulse.kr((8.0 / bSec).clip(4.0, 36.0));
		var cutP   = (Line.kr(0.0, dur * srB, dur) + (TRand.kr(-0.25, 0.25, grid16) * bSec * srB)).clip(0.0, (nFr - 2048).max(1));
		var stepSz = Select.kr(TRand.kr(0, 3, grid16).floor, [bSec * 0.25, bSec * 0.125, bSec * 0.1875, bSec * 0.0625]) * srB;
		var isRev  = TRand.kr(0.0, 1.0, grid16) > 0.68;
		var pRat   = Select.kr(TRand.kr(0, 5, grid16).floor, [1.0, 1.0, 1.0, 1.189, 0.841]);
		var rateB  = BufRateScale.kr(buf) * pRat * Select.kr(isRev, [1.0, -1.0]);
		var phEnd  = (cutP + stepSz).min(nFr - 64);
		var phB    = Phasor.ar(grid32, rateB, cutP, phEnd, Select.kr(isRev, [cutP, phEnd - 32]));
		var bWin   = EnvGen.ar(Env.perc(0.002, (bSec * 0.24).clip(0.04, 0.30)), grid32);
		var mBbcut = HPF.ar(BufRd.ar(2, buf, phB.clip(0.0, nFr - 2), 0, 4) * gain * (0.35 + (bWin * 0.75)), 75);
		var sel    = Select.ar(modeIdx.clip(0, 7), [mDry, mWhisp, mMega, mDist, mPhon, mStack, mEther, mBbcut]);
		Out.ar(out, Sanitize.ar(LeakDC.ar(sel * env * amp)));
	}).add;

	// S1 & S2. Unified ElevenLabs TTS / Mob / Stutter / Retrograde Clip Players (100% pure dry on mode 0 — ZERO forced Compander/clip2!)
	SynthDef(\\mcElVocalClip1, {
		arg out = 0, buf = 0, startFr = 0.0, dur = 2.0, rate = 1.0, amp = 1.0, pan = 0.0, modeIdx = 0;
		var rawM   = PlayBuf.ar(1, buf, BufRateScale.kr(buf) * rate, startPos: startFr, loop: 0);
		var env    = EnvGen.kr(Env([0, 1, 1, 0], [0.004, (dur - 0.020).max(0.04), 0.016]), doneAction: 2);
		var clean  = HPF.ar(rawM, 65);
		var bpM    = BPF.ar(clean, 1650, 1.15) * 1.45 + (HPF.ar(LPF.ar(clean, 4400), 320) * 0.50);
		var drv    = asymSat.value(clean * 1.45, 2.4, 0.04);
		var sel    = Select.ar(modeIdx.clip(0, 4), [clean, MidEQ.ar(clean, 4200, 1.2, 2.0) * 0.92, bpM, (clean * 0.65) + (drv * 0.45), (clean * 0.85) + (drv * 0.30)]);
		var st     = Pan2.ar(sel, pan.clip(-0.88, 0.88)) * env * amp;
		Out.ar(out, Sanitize.ar(LeakDC.ar(st)));
	}).add;

	SynthDef(\\mcElVocalClip2, {
		arg out = 0, buf = 0, startFr = 0.0, dur = 2.0, rate = 1.0, amp = 1.0, pan = 0.0, modeIdx = 0;
		var rawS   = PlayBuf.ar(2, buf, BufRateScale.kr(buf) * rate, startPos: startFr, loop: 0);
		var env    = EnvGen.kr(Env([0, 1, 1, 0], [0.004, (dur - 0.020).max(0.04), 0.016]), doneAction: 2);
		var clean  = HPF.ar(rawS, 65);
		var bpM    = BPF.ar(clean, 1650, 1.15) * 1.45 + (HPF.ar(LPF.ar(clean, 4400), 320) * 0.50);
		var drv    = asymSat.value(clean * 1.45, 2.4, 0.04);
		var sel    = Select.ar(modeIdx.clip(0, 4), [clean, MidEQ.ar(clean, 4200, 1.2, 2.0) * 0.92, bpM, (clean * 0.65) + (drv * 0.45), (clean * 0.85) + (drv * 0.30)]);
		var st     = Balance2.ar(sel[0], sel[1], pan.clip(-0.88, 0.88)) * env * amp;
		Out.ar(out, Sanitize.ar(LeakDC.ar(st)));
	}).add;

	// T. Sample-Smooth Control-Bus Automation Ramp SynthDef (Bar-Locked Score Directives!)
	SynthDef(\\mcCtrlRamp, {
		arg bus = 0, startVal = 0.0, endVal = 1.0, dur = 1.0, curve = 0.0;
		var env = EnvGen.kr(Env([startVal, endVal], [dur.max(0.01)], [curve]), doneAction: 2);
		Out.kr(bus, env);
	}).add;

	// T2. Control-Rate PitchBend + Conductor Detune Summer (vPb = vPbRaw + vDetune)
	SynthDef(\\mcPbSum, {
		arg out = 0, pbRawBus = 0, detuneBus = 0;
		Out.kr(out, (In.kr(pbRawBus) + In.kr(detuneBus)).clip(-36.0, 36.0));
	}).add;
${customSynthDefSection ? `\n\t// U. BESPOKE PER-PIECE VERIFIED SYNTHDEFS (${customVoiceDefs.length} voice, ${customFxDefs.length} FX/sidechain)\n${customSynthDefSection}\n` : ''}
	if(isNrt.not) { s.sync; };

	// ========================================================================
	// 2. LOAD CENTRAL STUDIO WAV BANKS + PER-ZONE ONSETS (ZERO SF2, NO \\harmonium!)
	// ========================================================================
	if(isNrt) {
		SynthDescLib.global.synthDescs.keysValuesDo { |k, desc|
			if(desc.notNil and: { desc.def.notNil } and: { preDefs.includes(k).not or: { k.asString.beginsWith("mc") } }) {
				addNrtMsg.(0.0, [\\d_recv, desc.def.asBytes]);
			};
		};
	};

	p[\\banks] = IdentityDictionary.new;
	neededBanks.do { |bk|
		var effBk = if(bk == \\harmonium) {
			">>> [MEDIOCRE SC3 WARN] Blocked \\\\harmonium (BrettSaxello); substituting \\\\free_reed!".postln;
			\\free_reed
		} { bk };
		var specs = ~studioSampleManifest[effBk];
		if(specs.notNil and: { specs.size > 0 }) {
			p[\\banks][bk] = specs.collect { |sp|
				var pth = sp[\\path];
				var buf = pathCache[pth];
				var off = if(~studioZoneOnsets.notNil) { (~studioZoneOnsets[pth] ? 0.0).asFloat } { 0.0 };
				if(buf.isNil) { buf = allocBuf.(pth); pathCache[pth] = buf };
				(buf: buf, rootMidi: sp[\\rootMidi].asFloat, vel: sp[\\vel], gain: sp[\\gain].asFloat, onsetSec: off)
			};
		} {
			(">>> [MEDIOCRE SC3 WARNING] Missing central studio bank: " ++ effBk).postln;
		};
	};
	if(isNrt.not) { s.sync; };
	(">>> [MEDIOCRE SC3] Loaded % central studio WAVs across % banks (ZERO SF2!).").format(
		pathCache.size, p[\\banks].size
	).postln;

	// Load Unified ElevenLabs Assets (music vocalSections, eleven_v4 vocalClips, and foleyBanks) if present!
	p[\\elVocalSections] = List.new;
	p[\\elVocalClips]    = List.new;
	p[\\elFoleyTriggers] = List.new;
	p[\\elOwnedVoices]   = Array.fill(nV, { false });
	if(~sc3Assets.notNil) {
		if(~sc3Assets[\\foleyBanks].notNil) {
			~sc3Assets[\\foleyBanks].keysValuesDo { |bk, specs|
				var loaded = List.new;
				specs.do { |sp|
					if(File.exists(sp[\\path])) {
						var b = allocBuf.(sp[\\path]);
						loaded.add((buf: b, rootMidi: (sp[\\rootMidi] ? 60).asFloat, vel: sp[\\vel] ? 2, gain: (sp[\\gain] ? 0.95).asFloat, onsetSec: (sp[\\onsetSec] ? 0.0).asFloat));
					};
				};
				if(loaded.size > 0) { p[\\banks][bk] = loaded.asArray };
			};
		};
		if(~sc3Assets[\\vocalSections].notNil) {
			~sc3Assets[\\vocalSections].do { |c|
				if(File.exists(c[\\path])) {
					var b = allocBuf.(c[\\path]);
					p[\\elVocalSections].add((
						slug: c[\\slug], vi: (c[\\vi] ? 0).asInteger.clip(0, nV - 1),
						muteMidi: (c[\\muteMidi] ? true),
						t0: c[\\t0].asFloat, dur: c[\\dur].asFloat, mode: (c[\\mode] ? \\dry).asSymbol,
						rev: (c[\\rev] ? 0.25).asFloat, gain: (c[\\gain] ? 0.85).asFloat,
						amp: (c[\\amp] ? 1.0).asFloat, buf: b
					));
				};
			};
		};
		if(~sc3Assets[\\vocalClips].notNil) {
			~sc3Assets[\\vocalClips].do { |c|
				if(File.exists(c[\\path])) {
					var b = allocBuf.(c[\\path]);
					var rb = if(c[\\revPath].notNil and: { File.exists(c[\\revPath]) }) { allocBuf.(c[\\revPath]) } { nil };
					p[\\elVocalClips].add((
						slug: c[\\slug], vi: (c[\\vi] ? 0).asInteger.clip(0, nV - 1),
						muteMidi: (c[\\muteMidi] ? true),
						dur: (c[\\dur] ? 1.0).asFloat, onsets: c[\\onsets] ? [0],
						buf: b, revBuf: rb, triggers: c[\\triggers] ? []
					));
				};
			};
		};
		if(~sc3Assets[\\foleyTriggers].notNil) {
			~sc3Assets[\\foleyTriggers].do { |tr| p[\\elFoleyTriggers].add(tr) };
		};
		if(isNrt.not) { s.sync; };
		// Only mute scored MIDI notes for voices with valid non-empty buffers AND muteMidi != false!
		p[\\elVocalSections].do { |c| if((c[\\muteMidi] ? true) and: { c[\\buf].notNil } and: { (c[\\buf].numFrames ? 0) > 0 }) { p[\\elOwnedVoices][c[\\vi]] = true } };
		p[\\elVocalClips].do { |c| if((c[\\muteMidi] ? true) and: { c[\\buf].notNil } and: { (c[\\buf].numFrames ? 0) > 0 }) { p[\\elOwnedVoices][c[\\vi]] = true } };
		(">>> [MEDIOCRE EL-ASSETS] Armed % vocalSections, % vocalClips, % foleyTriggers.".format(
			p[\\elVocalSections].size, p[\\elVocalClips].size, p[\\elFoleyTriggers].size
		)).postln;
	};

	// ========================================================================
	// 3. LOAD & HOT-RELOAD COMPILED abc2midi-llm EVENTS, CC & PITCHBEND STREAMS
	// ========================================================================
	p[\\customDefs]     = IdentityDictionary.new;
	p[\\customUsesBank] = IdentityDictionary.new;
${customDefInitLines ? `${customDefInitLines}\n` : ''}	p[\\reloadEvents] = { |evP = nil, ccP = nil, pbP = nil|
		var lByV = Array.fill(nV, { List.new });
		var lCcV = Array.fill(nV, { List.new });
		var lPbV = Array.fill(nV, { List.new });
		var lMax = 0.0, lEv = 0, lCc = 0, lPb = 0;
		if(evP.notNil) { p[\\evPath] = evP };
		if(ccP.notNil) { p[\\ccPath] = ccP };
		if(pbP.notNil) { p[\\pbPath] = pbP };
		if(File.exists(p[\\evPath])) {
			File.readAllString(p[\\evPath]).split($\\n).do { |ln|
				var f, vi, t0, dur, midi, vel, stac, acc, csz;
				if(ln.size > 4) {
					f = ln.split($\\t);
					if(f.size >= 8) {
						vi = f[0].asInteger.clip(0, nV - 1); t0 = f[1].asFloat; dur = f[2].asFloat;
						midi = f[3].asFloat; vel = f[4].asFloat; stac = f[5].asInteger;
						acc = f[6].asInteger; csz = f[7].asInteger.max(1);
						lByV[vi].add([t0, dur, midi, vel, stac, acc, csz]);
						lMax = lMax.max(t0 + dur.min(3.0));
						lEv = lEv + 1;
					};
				};
			};
		};
		if(File.exists(p[\\ccPath])) {
			File.readAllString(p[\\ccPath]).split($\\n).do { |ln|
				var f, vi, t0, cnum, val;
				if(ln.size > 4) {
					f = ln.split($\\t);
					if(f.size >= 4) {
						vi = f[0].asInteger.clip(0, nV - 1); t0 = f[1].asFloat;
						cnum = f[2].asInteger; val = f[3].asFloat;
						lCcV[vi].add([t0, cnum, val]);
						lCc = lCc + 1;
					};
				};
			};
		};
		if(File.exists(p[\\pbPath])) {
			File.readAllString(p[\\pbPath]).split($\\n).do { |ln|
				var f, vi, t0, semis;
				if(ln.size > 4) {
					f = ln.split($\\t);
					if(f.size >= 3) {
						vi = f[0].asInteger.clip(0, nV - 1); t0 = f[1].asFloat; semis = f[2].asFloat;
						lPbV[vi].add([t0, semis]);
						lPb = lPb + 1;
					};
				};
			};
		};
		p[\\eventsByVoice] = lByV.collect(_.asArray);
		p[\\ccByVoice]     = lCcV.collect(_.asArray);
		p[\\pbByVoice]     = lPbV.collect(_.asArray);
		p[\\durationSec]   = p[\\exactDur].max(lMax);
		totEv = lEv; totCc = lCc; totPb = lPb;
		(">>> [MEDIOCRE RELOAD] % notes, % CCs, % PBs (dur %s)").format(lEv, lCc, lPb, p[\\durationSec].round(0.1)).postln;
	};
	p[\\reloadEvents].value;

	// ========================================================================
	// 4. BUSES, CONTROLS & SECTION 6 AUTOMATION CUES
	// ========================================================================
	p[\\hasMultiOut] = (s.options.numOutputBusChannels >= ${reqOuts});
	p[\\nullSinkBus] = Bus.audio(s, 2);
	p[\\voiceBuses]  = Array.fill(nV, { Bus.audio(s, 2) });
	p[\\silentScBus] = Bus.audio(s, 2);
	p[\\kickScBus]   = Bus.audio(s, 2);
	p[\\mainSumBus]  = Bus.audio(s, 2);
	p[\\fxInBus]     = Bus.audio(s, 2);

	// Allocate throwaway sink control bus FIRST (control bus 0) so no default bus=0 Out.kr can EVER clobber a voice bus!
	{
		var initCtrl = {
			p[\\sinkCtrlBus] = Bus.control(s, 1).set(0.0);
			p[\\ctrl] = (
				dynGain:     Bus.control(s, 1).set(0.0), // Silent boot! Raised to 1.0 on \\play
				directMode:  Bus.control(s, 1).set(0.0),
				directGain:  Bus.control(s, 1).set(0.92),
				masterAmp:   Bus.control(s, 1).set(${scNum(gp.masterAmp, 3)}),
				masterMon:   Bus.control(s, 1).set(1.0),
				mbSubDepth:  Bus.control(s, 1).set(${scNum(gp.mbSubDepth, 3)}),
				kickDuck:    Bus.control(s, 1).set(${scNum(gp.kickDuck, 3)}),
				subDuck:     Bus.control(s, 1).set(${scNum(gp.subDuck, 3)}),
				glueAmt:     Bus.control(s, 1).set(${scNum(gp.glueAmt, 3)}),
				fxAmt:       Bus.control(s, 1).set(${scNum(gp.fxAmt, 3)}),
				fxDecay:     Bus.control(s, 1).set(${scNum(gp.fxDecay, 3)}),
				masterGate:  Bus.control(s, 1).set(1.0),
				fxGate:      Bus.control(s, 1).set(1.0),
				sirenSoften: Bus.control(s, 1).set(0.0),
				anvilDecay:  Bus.control(s, 1).set(1.0),
				vHpf:        Array.fill(nV, { |i| Bus.control(s, 1).set(p[\\initHpf][i]) }),
				vTrim:       Array.fill(nV, { |i| Bus.control(s, 1).set(p[\\voiceTrims][i]) }),
				vSecLpf:     Array.fill(nV, { Bus.control(s, 1).set(18500.0) }),
				vDynEq:      Array.fill(nV, { Bus.control(s, 1).set(0.0) }),
				vCcMod:      Array.fill(nV, { Bus.control(s, 1).set(0.05) }),
				vCcVol:      Array.fill(nV, { Bus.control(s, 1).set(1.0) }),
				vCcExp:      Array.fill(nV, { Bus.control(s, 1).set(1.0) }),
				vCcPan:      Array.fill(nV, { |i| Bus.control(s, 1).set(p[\\voicePans][i]) }),
				vCcRev:      Array.fill(nV, { Bus.control(s, 1).set(0.45) }),
				vCcCut:      Array.fill(nV, { Bus.control(s, 1).set(0.65) }),
				vCcRes:      Array.fill(nV, { Bus.control(s, 1).set(0.35) }),
				vPbRaw:      Array.fill(nV, { Bus.control(s, 1).set(0.0) }),
				vDetune:     Array.fill(nV, { Bus.control(s, 1).set(0.0) }),
				vPb:         Array.fill(nV, { Bus.control(s, 1).set(0.0) }),
				vMacroA:     Array.fill(nV, { |i| Bus.control(s, 1).set(p[\\initMacroA][i]) }),
				vMacroB:     Array.fill(nV, { |i| Bus.control(s, 1).set(p[\\initMacroB][i]) }),
				fxCustom:    IdentityDictionary.new
			);
${fxCustomBusInitLines ? `${fxCustomBusInitLines}\n` : ''}		};
		if(isNrt) {
			s.makeBundle(false, initCtrl).do { |m| addNrtMsg.(0.001, m) };
		} {
			initCtrl.value;
		};
	}.value;

${timeCuesInitSc}

	p[\\pickZone] = { |bk, targetMidi, wantVel = 2|
		var arr = p[\\banks][bk], best = nil, bestSc = 1e9;
		if(arr.notNil) {
			arr.do { |z|
				var sc = (z[\\rootMidi] - targetMidi).abs + if(z[\\vel] == wantVel) { 0.0 } { 1.1 };
				if(sc < bestSc) { bestSc = sc; best = z };
			};
		};
		best
	};
	p[\\pickRand] = { |bk| var arr = p[\\banks][bk]; if(arr.notNil and: { arr.size > 0 }) { arr.choose } { nil } };

	// ========================================================================
	// 5. ARM GRAPH (${reqOuts} JACK OUTPUTS: 0..1 MIX, 2..${nV + 1} STEMS, ${fxOutCh}..${fxOutCh + 1} FX)
	// ========================================================================
	p[\\armGraph] = {
		var dOut = { |vi| if(p[\\hasMultiOut]) { 2 + vi } { p[\\nullSinkBus].index } };
		var fxOutCh = if(p[\\hasMultiOut]) { ${fxOutCh} } { p[\\nullSinkBus].index };

		[p[\\pbSumGrp], p[\\srcGrp], p[\\customFxGrp], p[\\voiceFxGrp], p[\\globalFxGrp], p[\\masterCustomFxGrp], p[\\masterGrp]].do { |g| if(g.notNil) { g.free } };
		p[\\pbSumGrp]          = Group.head(s);
		p[\\srcGrp]            = Group.after(p[\\pbSumGrp]);
		p[\\customFxGrp]       = Group.after(p[\\srcGrp]);
		p[\\voiceFxGrp]        = if(isNrt) { Group.after(p[\\customFxGrp]) } { ParGroup.after(p[\\customFxGrp]) };
		p[\\globalFxGrp]       = Group.after(p[\\voiceFxGrp]);
		p[\\masterCustomFxGrp] = Group.after(p[\\globalFxGrp]);
		p[\\masterGrp]         = Group.after(p[\\masterCustomFxGrp]);

		p[\\pbSumNodes] = Array.fill(nV, { |vi|
			Synth(\\mcPbSum, [
				\\out,       p[\\ctrl][\\vPb][vi].index,
				\\pbRawBus,  p[\\ctrl][\\vPbRaw][vi].index,
				\\detuneBus, p[\\ctrl][\\vDetune][vi].index
			], p[\\pbSumGrp]);
		});

		p[\\customFxNodes] = List.new;
${voiceFxInsertLines.join('\n')}
		p[\\masterCustomFxNodes] = List.new;
${masterFxInsertLines.join('\n')}

		p[\\strips] = Array.fill(nV, { |vi|
			Synth(\\mcVoiceStrip, [
				\\inBus,         p[\\voiceBuses][vi].index,
				\\kickScBus,     p[\\kickScBus].index,
				\\sumOut,        p[\\mainSumBus].index,
				\\fxOut,         p[\\fxInBus].index,
				\\directOut,     dOut.(vi),
				\\hpfBus,        p[\\ctrl][\\vHpf][vi].index,
				\\trimBus,       p[\\ctrl][\\vTrim][vi].index,
				\\secLpfBus,     p[\\ctrl][\\vSecLpf][vi].index,
				\\dynEqBus,      p[\\ctrl][\\vDynEq][vi].index,
				\\subDuckBus,    p[\\ctrl][\\subDuck].index,
				\\masterGateBus, p[\\ctrl][\\masterGate].index,
				\\ccVolBus,      p[\\ctrl][\\vCcVol][vi].index,
				\\ccExpBus,      p[\\ctrl][\\vCcExp][vi].index,
				\\ccPanBus,      p[\\ctrl][\\vCcPan][vi].index,
				\\ccRevBus,      p[\\ctrl][\\vCcRev][vi].index,
				\\directModeBus, p[\\ctrl][\\directMode].index,
				\\directGainBus, p[\\ctrl][\\directGain].index,
				\\dynEqFreq,     p[\\dynEqFreqs][vi],
				\\dynEqMaxCut,   p[\\dynEqMaxCuts][vi],
				\\baseFxSend,    p[\\voiceFxBase][vi],
				\\isSub,         p[\\voiceIsSub][vi]
			], p[\\voiceFxGrp]);
		});

		p[\\globalFxNode] = Synth(\\mcGlobalFx, [
			\\fxInBus,       p[\\fxInBus].index,
			\\mainOut,       p[\\mainSumBus].index,
			\\fxStereoOut,   fxOutCh,
			\\fxAmtBus,      p[\\ctrl][\\fxAmt].index,
			\\fxDecayBus,    p[\\ctrl][\\fxDecay].index,
			\\fxGateBus,     p[\\ctrl][\\fxGate].index,
			\\directGainBus, p[\\ctrl][\\directGain].index
		], p[\\globalFxGrp]);

		p[\\masterNode] = Synth(\\mcMaster, [
			\\mainInBus,     p[\\mainSumBus].index,
			\\kickScBus,     p[\\kickScBus].index,
			\\masterOut,     0,
			\\dynGainBus,    p[\\ctrl][\\dynGain].index,
			\\masterAmpBus,  p[\\ctrl][\\masterAmp].index,
			\\masterMonBus,  p[\\ctrl][\\masterMon].index,
			\\mbSubDepthBus, p[\\ctrl][\\mbSubDepth].index,
			\\kickDuckBus,   p[\\ctrl][\\kickDuck].index,
			\\glueAmtBus,    p[\\ctrl][\\glueAmt].index,
			\\masterGateBus, p[\\ctrl][\\masterGate].index
		], p[\\masterGrp]);
		p[\\graphArmed] = true;
	};

	// ========================================================================
	// 6. CC, PITCHBEND & VOICE EVENT DISPATCHERS
	// ========================================================================
	p[\\applyCC] = { |vi, cnum, val|
		case
		{ cnum == 1 }  { p[\\ctrl][\\vCcMod][vi].set(val) }
		{ cnum == 7 }  { p[\\ctrl][\\vCcVol][vi].set(val) }
		{ cnum == 11 } { p[\\ctrl][\\vCcExp][vi].set(val) }
		{ cnum == 71 } { p[\\ctrl][\\vCcRes][vi].set(val) }
		{ cnum == 74 } { p[\\ctrl][\\vCcCut][vi].set(val) }
		{ cnum == 91 } { p[\\ctrl][\\vCcRev][vi].set(val) }
		{ cnum == 10 } { if(p[\\voiceIsSub][vi] < 0.5) { p[\\ctrl][\\vCcPan][vi].set(val.linlin(0.0, 1.0, -0.88, 0.88)) } };
	};

	p[\\triggerEvent] = { |vi, ev|
		var dur   = (ev[1] * (p[\\curGateScale][vi] ? 1.0)).clip(0.025, 32.0);
		var midi  = ev[2];
		var vel   = ev[3].clip(0.08, 1.0);
		var stac  = ev[4];
		var acc   = ev[5];
		var csz   = ev[6].max(1);
		var isDrm = (p[\\voiceIsDrum].notNil and: { p[\\voiceIsDrum][vi] > 0.5 });
		var amp   = (vel * if(isDrm) { 1.0 } { csz.sqrt.reciprocal }).clip(0.06, 1.0);
		var busIx = p[\\voiceBuses][vi].index;
		var modIx = p[\\ctrl][\\vCcMod][vi].index;
		var cutIx = p[\\ctrl][\\vCcCut][vi].index;
		var resIx = p[\\ctrl][\\vCcRes][vi].index;
		var pbIx  = p[\\ctrl][\\vPb][vi].index;
		var wantV = if(vel >= 0.70) { 2 } { 1 };
		var isAcc = if(acc > 0) { 1.0 } { 0.0 };
		var z, bk, dm, bPick, rateP, panP, hpfP, lpfP, maxDP, scFire, cArgs;
		var customDef = p[\\customDefs][vi];
		var customBk  = if(p[\\customUsesBank][vi].notNil) { p[\\activeBank][vi] ? p[\\customUsesBank][vi] } { nil };
		if(p[\\elOwnedVoices].notNil and: { p[\\elOwnedVoices][vi] == true }) {
			nil;
		} {
			if(customDef.notNil) {
				cArgs = [
					\\out, busIx, \\kickScOut, p[\\kickScBus].index,
					\\pbBus, pbIx, \\modBus, modIx, \\cutBus, cutIx, \\resBus, resIx,
					\\macroA, p[\\ctrl][\\vMacroA][vi].index, \\macroB, p[\\ctrl][\\vMacroB][vi].index,
					\\midinote, midi.clip(21, 108), \\sustain, dur, \\amp, amp, \\isAcc, isAcc, \\isStac, stac.asFloat
				];
				if(customBk.notNil) {
					z = if(isDrm) { p[\\pickRand].value(customBk) } { p[\\pickZone].value(customBk, midi.clip(24, 104), wantV) ? p[\\pickZone].value(p[\\customUsesBank][vi], midi.clip(24, 104), wantV) };
					if(z.notNil) {
						cArgs = cArgs ++ [\\buf, z[\\buf].bufnum, \\root, z[\\rootMidi], \\gain, z[\\gain], \\startOffsetSec, z[\\onsetSec] ? 0.0];
					};
				};
				p[\\emitBundle].value({
					Synth(customDef, cArgs, p[\\srcGrp]);
				});
			} {
				case
${voiceDispatchBlocks.join('\n')}
				{ true } { nil };
			};
		};
	};

	p[\\setVoiceParam] = { |vi, param, val|
		var idx = vi.asInteger.clip(0, nV - 1);
		case
		{ param == \\trim }  { p[\\voiceTrims][idx] = val.asFloat; p[\\ctrl][\\vTrim][idx].set(val.asFloat) }
		{ param == \\pan }   { p[\\voicePans][idx] = val.asFloat.clip(-0.8, 0.8); p[\\ctrl][\\vCcPan][idx].set(val.asFloat.clip(-0.8, 0.8)) }
		{ param == \\hpf }   { p[\\initHpf][idx] = val.asFloat.clip(20, 1200); p[\\ctrl][\\vHpf][idx].set(val.asFloat.clip(20, 1200)) }
		{ param == \\dynEq } { p[\\ctrl][\\vDynEq][idx].set(val.asFloat.clip(0, 1)) };
	};

	p[\\loadCustomSynthDef] = { |vi, defName, scdPath|
		var idx = vi.asInteger.clip(0, nV - 1);
		if(File.exists(scdPath)) {
			scdPath.load;
			p[\\customDefs][idx] = defName.asSymbol;
			(">>> [MEDIOCRE SYNTHDEF] Hot-swapped voice % -> % from %").format(idx, defName, scdPath).postln;
		};
	};

	// ========================================================================
	// 7. LIVE TRANSPORT & ROUTING API
	// ========================================================================
	p[\\play] = { |startSec = 0, endSec = -1|
		var tStart = (startSec ? 0).asFloat.max(0.0);
		var tEnd   = if((endSec ? -1).asFloat <= 0.0) { p[\\durationSec] + 4.0 } { endSec.asFloat.min(p[\\durationSec] + 4.0) };
		if(p[\\graphArmed].not) { p[\\armGraph].value };
		p[\\stop].value;
		p[\\isPlaying] = true;

		nV.do { |vi|
			p[\\ctrl][\\vHpf][vi].set(p[\\initHpf][vi]);
			p[\\ctrl][\\vTrim][vi].set(p[\\voiceTrims][vi]);
			p[\\ctrl][\\vSecLpf][vi].set(18500.0);
			p[\\ctrl][\\vDynEq][vi].set(0.0);
			p[\\ctrl][\\vCcMod][vi].set(0.05);
			p[\\ctrl][\\vCcVol][vi].set(1.0);
			p[\\ctrl][\\vCcExp][vi].set(1.0);
			p[\\ctrl][\\vCcPan][vi].set(p[\\voicePans][vi]);
			p[\\ctrl][\\vCcRev][vi].set(0.45);
			p[\\ctrl][\\vCcCut][vi].set(0.65);
			p[\\ctrl][\\vCcRes][vi].set(0.35);
			p[\\ctrl][\\vPbRaw][vi].set(0.0);
			p[\\ctrl][\\vDetune][vi].set(0.0);
			p[\\ctrl][\\vPb][vi].set(0.0);
			p[\\ctrl][\\vMacroA][vi].set(p[\\initMacroA][vi]);
			p[\\ctrl][\\vMacroB][vi].set(p[\\initMacroB][vi]);
			p[\\curGateScale][vi] = 1.0;
			p[\\activeBank][vi]   = p[\\initBanks][vi];
		};
${fxCustomResetLines ? `${fxCustomResetLines}\n` : ''}		p[\\ctrl][\\dynGain].set(1.0);
		p[\\ctrl][\\masterGate].set(1.0);
		p[\\ctrl][\\fxGate].set(1.0);
		p[\\ctrl][\\sirenSoften].set(0.0);
		p[\\ctrl][\\anvilDecay].set(1.0);

		p[\\clock] = TempoClock.new(1.0, queueSize: 65536);
		p[\\voiceRoutines] = List.new;

		(">>> [MEDIOCRE PLAY] % | window %s .. %s (% notes, % CCs, % PBs)").format(
			p[\\name], tStart.round(0.1), tEnd.round(0.1), totEv, totCc, totPb
		).postln;

		if(p[\\timeCues].size > 0) {
			p[\\voiceRoutines].add(Routine({
				var curT = tStart;
				p[\\timeCues].do { |cue|
					var ct = cue[0].asFloat;
					if(ct <= tStart) { cue[1].value(p) } {
						if(ct < tEnd) { (ct - curT).max(0.0).wait; curT = ct; cue[1].value(p) };
					};
				};
			}).play(p[\\clock]));
		};

		nV.do { |vi|
			var evs = p[\\eventsByVoice][vi];
			var ccs = p[\\ccByVoice][vi];
			var pbs = p[\\pbByVoice][vi];
			// ALWAYS run CC automation (CC10 spatial pan, CC11 swells, CC91 reverb, CC7 volume) on every voice strip,
			// including ElevenLabs voices, so 360-degree azimuth panning and dub reverb sends stay alive!
			if(ccs.notNil and: { ccs.size > 0 }) {
				p[\\voiceRoutines].add(Routine({
					var curT = tStart;
					ccs.do { |cc|
						var t0 = cc[0];
						if(t0 <= tStart) {
							p[\\applyCC].value(vi, cc[1], cc[2]);
						} {
							if(t0 < tEnd) {
								var dt = (t0 - curT).max(0.0);
								if(dt > 0.0005) { dt.wait };
								curT = t0;
								p[\\applyCC].value(vi, cc[1], cc[2]);
							};
						};
					};
				}).play(p[\\clock]));
			};
			if(pbs.notNil and: { pbs.size > 0 }) {
				p[\\voiceRoutines].add(Routine({
					var curT = tStart;
					pbs.do { |pb|
						var t0 = pb[0];
						if(t0 <= tStart) {
							p[\\ctrl][\\vPbRaw][vi].set(pb[1]);
						} {
							if(t0 < tEnd) {
								var dt = (t0 - curT).max(0.0);
								if(dt > 0.0005) { dt.wait };
								curT = t0;
								p[\\ctrl][\\vPbRaw][vi].set(pb[1]);
							};
						};
					};
				}).play(p[\\clock]));
			};
			if(evs.notNil and: { evs.size > 0 }) {
				p[\\voiceRoutines].add(Routine({
					var curT = tStart;
					evs.do { |ev|
						var t0 = ev[0];
						if((t0 >= tStart) and: { t0 < tEnd }) {
							var dt = (t0 - curT).max(0.0);
							if(dt > 0.0002) { dt.wait };
							curT = t0;
							p[\\triggerEvent].value(vi, ev);
						};
					};
				}).play(p[\\clock]));
			};
		};

		// Schedule Unified ElevenLabs Vocal Sections (/v1/music), TTS/Mob Clips (eleven_v4), and Foley Triggers (sound-generation)
		if(p[\\elVocalSections].notNil and: { p[\\elVocalSections].size > 0 }) {
			p[\\voiceRoutines].add(Routine({
				var sorted = p[\\elVocalSections].asArray.sort({ |a, b| a[\\t0] < b[\\t0] });
				var curT = tStart;
				sorted.do { |c|
					var ct = c[\\t0].asFloat;
					if((ct >= tStart) and: { ct < tEnd } and: { (c[\\buf].numFrames ? 0) > 0 }) {
						var dt = (ct - curT).max(0.0);
						var mIdx = switch(c[\\mode], \\dry, { 0 }, \\whisper, { 1 }, \\megaphone, { 2 }, \\distort, { 3 }, \\phoneme, { 4 }, \\stacked, { 5 }, \\ethereal, { 6 }, \\bbcut, { 7 }, \\chop, { 7 }, { 0 });
						if(dt > 0.0005) { dt.wait };
						curT = ct;
						(">>> [EL-MUSIC t=%s | % | mode=% | dur=%s]".format(ct.round(0.01), c[\\slug], c[\\mode], c[\\dur].round(0.01))).postln;
						p[\\emitBundle].value({
							p[\\ctrl][\\vCcRev][c[\\vi]].set(c[\\rev]);
							Synth(\\mcElVocalSection, [
								\\out, p[\\voiceBuses][c[\\vi]].index, \\buf, c[\\buf].bufnum,
								\\dur, c[\\dur], \\gain, c[\\gain], \\amp, c[\\amp], \\modeIdx, mIdx,
								\\bpm, ${scNum(parsedData.baseBpm || 120, 2)}
							], p[\\srcGrp]);
						});
					};
				};
			}).play(p[\\clock]));
		};

		if(p[\\elVocalClips].notNil and: { p[\\elVocalClips].size > 0 }) {
			var allTr = List.new;
			p[\\elVocalClips].do { |c|
				(c[\\triggers] ? []).do { |tr| allTr.add((clip: c, tr: tr)) };
			};
			if(allTr.size > 0) {
				p[\\voiceRoutines].add(Routine({
					var sorted = allTr.asArray.sort({ |a, b| a[\\tr][\\t0] < b[\\tr][\\t0] });
					var curT = tStart;
					sorted.do { |item|
						var c = item[\\clip], tr = item[\\tr], ct = tr[\\t0].asFloat;
						var useBuf = if((tr[\\cutMode] == \\reverse) and: { c[\\revBuf].notNil }) { c[\\revBuf] } { c[\\buf] };
						if((ct >= tStart) and: { ct < tEnd } and: { useBuf.notNil } and: { (useBuf.numFrames ? 0) > 0 }) {
							var dt = (ct - curT).max(0.0);
							var defNm = if((useBuf.numChannels ? 1) == 1) { \\mcElVocalClip1 } { \\mcElVocalClip2 };
							var mIdx = switch(tr[\\dspMode], \\dry, { 0 }, \\whisper, { 1 }, \\megaphone, { 2 }, \\distort, { 3 }, \\stacked, { 4 }, { 0 });
							var startF = if((tr[\\cutMode] == \\stutter) and: { (c[\\onsets] ? []).size > 1 }) { c[\\onsets].choose.asFloat } { 0.0 };
							if(dt > 0.0005) { dt.wait };
							curT = ct;
							p[\\emitBundle].value({
								Synth(defNm, [
									\\out, p[\\voiceBuses][c[\\vi]].index, \\buf, useBuf.bufnum,
									\\startFr, startF, \\dur, c[\\dur], \\rate, (tr[\\rate] ? 1.0).asFloat,
									\\amp, (tr[\\amp] ? 1.0).asFloat, \\pan, (tr[\\pan] ? 0.0).asFloat, \\modeIdx, mIdx
								], p[\\srcGrp]);
							});
						};
					};
				}).play(p[\\clock]));
			};
		};

		if(p[\\elFoleyTriggers].notNil and: { p[\\elFoleyTriggers].size > 0 }) {
			p[\\voiceRoutines].add(Routine({
				var sorted = p[\\elFoleyTriggers].asArray.sort({ |a, b| a[\\t0] < b[\\t0] });
				var curT = tStart;
				sorted.do { |tr|
					var ct = tr[\\t0].asFloat;
					var zones = p[\\banks][tr[\\bank]];
					if((ct >= tStart) and: { ct < tEnd } and: { zones.notNil } and: { zones.size > 0 }) {
						var dt = (ct - curT).max(0.0);
						var z = zones[(tr[\\variantIdx] ? 0).asInteger.wrap(0, zones.size - 1)];
						var vIdx = (tr[\\vi] ? (nV - 1)).asInteger.clip(0, nV - 1);
						if(dt > 0.0005) { dt.wait };
						curT = ct;
						p[\\emitBundle].value({
							Synth(\\mcStudioDrum, [
								\\out, p[\\voiceBuses][vIdx].index, \\kickScOut, p[\\kickScBus].index,
								\\buf, z[\\buf].bufnum, \\gain, z[\\gain], \\startOffsetSec, z[\\onsetSec] ? 0.0,
								\\amp, (tr[\\amp] ? 0.82).asFloat, \\pan, (tr[\\pan] ? 0.0).asFloat,
								\\rate, (tr[\\rate] ? 1.0).asFloat, \\hpf, (tr[\\hpf] ? 80).asFloat,
								\\lpf, (tr[\\lpf] ? 14500).asFloat, \\maxDur, 4.0, \\firesKickSc, 0.0
							], p[\\srcGrp]);
						});
					};
				};
			}).play(p[\\clock]));
		};

		p[\\playRoutine] = Routine({
			((tEnd - tStart).max(1.0) + 3.0).wait;
			p[\\isPlaying] = false;
			(">>> [" ++ p[\\name] ++ "] PLAYBACK COMPLETE.").postln;
		}).play(p[\\clock]);
	};

	p[\\stop] = {
		if(p[\\playRoutine].notNil) {
			if(p[\\playRoutine] !== thisThread) { try { p[\\playRoutine].stop } };
			p[\\playRoutine] = nil;
		};
		if(p[\\voiceRoutines].notNil) {
			p[\\voiceRoutines].do { |r| if(r.notNil and: { r !== thisThread }) { try { r.stop } } };
			p[\\voiceRoutines] = nil;
		};
		if(p[\\clock].notNil) { try { p[\\clock].stop }; p[\\clock] = nil };
		if(p[\\srcGrp].notNil) { p[\\srcGrp].freeAll };
		if(p[\\ctrl].notNil and: { p[\\ctrl][\\dynGain].notNil }) { p[\\ctrl][\\dynGain].set(0.0) };
		p[\\isPlaying] = false;
	};
	p[\\panic] = { p[\\stop].value; if(p[\\srcGrp].notNil) { p[\\srcGrp].freeAll } };
	p[\\setDirectMode] = { |mode = \\postFx| p[\\ctrl][\\directMode].set(if(mode == \\preFx) { 1.0 } { 0.0 }) };
	p[\\masterMonitor] = { |on = 1| p[\\ctrl][\\masterMon].set(if(on.asInteger > 0) { 1.0 } { 0.0 }) };
	p[\\printRouting] = {
		(">>> [" ++ p[\\name] ++ "] JACK2 Routing (${reqOuts} outputs):").postln;
		"    output_1..2   -> Stereo Master Mix".postln;
		nV.do { |vi| ("    output_" ++ (vi + 3) ++ "      -> Voice " ++ vi ++ " (" ++ p[\\voiceIds][vi] ++ ")").postln };
		("    output_${nV + 3}..${reqOuts} -> Stereo Global FX Return (${gp.fxStyle})").postln;
	};
	p[\\free] = {
		p[\\stop].value;
		if(p[\\cmdPeriodHook].notNil) { CmdPeriod.remove(p[\\cmdPeriodHook]) };
		[p[\\pbSumGrp], p[\\srcGrp], p[\\customFxGrp], p[\\voiceFxGrp], p[\\globalFxGrp], p[\\masterCustomFxGrp], p[\\masterGrp]].do { |g| if(g.notNil) { g.free } };
		p[\\graphArmed] = false;
	};

	if(isNrt) {
		{
			var tStart = (nrtStart ? 0.0).asFloat.max(0.0);
			var tEnd = if((nrtEnd ? -1.0).asFloat <= 0.0) { p[\\durationSec] + 4.0 } { nrtEnd.asFloat.min(p[\\durationSec] + 4.0) };
			var actions = List.new;
			var actSeq = 0;
			var addAct = { |t, prio, fn| actions.add([t.asFloat, prio, actSeq, fn]); actSeq = actSeq + 1; };

			s.makeBundle(false, { p[\\armGraph].value }).do { |m| addNrtMsg.(0.002, m) };
			s.makeBundle(false, {
				nV.do { |vi|
					p[\\curGateScale][vi] = 1.0;
					p[\\activeBank][vi] = p[\\initBanks][vi];
				};
				p[\\ctrl][\\dynGain].set(1.0);
				p[\\ctrl][\\masterGate].set(1.0);
				p[\\ctrl][\\fxGate].set(1.0);
				p[\\ctrl][\\sirenSoften].set(0.0);
				p[\\ctrl][\\anvilDecay].set(1.0);
			}).do { |m| addNrtMsg.(0.003, m) };

			p[\\timeCues].do { |cue|
				var ct = cue[0].asFloat;
				if(ct <= tStart) {
					s.makeBundle(false, { cue[1].value(p) }).do { |m| addNrtMsg.(0.004, m) };
				} {
					if(ct < tEnd) { addAct.(ct, 0, { cue[1].value(p) }) };
				};
			};

			nV.do { |vi|
				(p[\\ccByVoice][vi] ? []).do { |cc|
					var ct = cc[0].asFloat;
					if(ct <= tStart) {
						s.makeBundle(false, { p[\\applyCC].value(vi, cc[1], cc[2]) }).do { |m| addNrtMsg.(0.004, m) };
					} {
						if(ct < tEnd) { addAct.(ct, 1, { p[\\applyCC].value(vi, cc[1], cc[2]) }) };
					};
				};
				(p[\\pbByVoice][vi] ? []).do { |pb|
					var ct = pb[0].asFloat;
					if(ct <= tStart) {
						s.makeBundle(false, { p[\\ctrl][\\vPbRaw][vi].set(pb[1]) }).do { |m| addNrtMsg.(0.004, m) };
					} {
						if(ct < tEnd) { addAct.(ct, 1, { p[\\ctrl][\\vPbRaw][vi].set(pb[1]) }) };
					};
				};
				(p[\\eventsByVoice][vi] ? []).do { |ev|
					var ct = ev[0].asFloat;
					if((ct >= tStart) and: { ct < tEnd }) {
						addAct.(ct, 2, { p[\\triggerEvent].value(vi, ev) });
					};
				};
			};

			(p[\\elVocalSections] ? []).do { |c|
				var ct = c[\\t0].asFloat;
				if((ct >= tStart) and: { ct < tEnd } and: { (c[\\buf].numFrames ? 0) > 0 }) {
					var mIdx = switch(c[\\mode], \\dry, { 0 }, \\whisper, { 1 }, \\megaphone, { 2 }, \\distort, { 3 }, \\phoneme, { 4 }, \\stacked, { 5 }, \\ethereal, { 6 }, \\bbcut, { 7 }, \\chop, { 7 }, { 0 });
					addAct.(ct, 2, {
						p[\\ctrl][\\vCcRev][c[\\vi]].set(c[\\rev]);
						Synth(\\mcElVocalSection, [
							\\out, p[\\voiceBuses][c[\\vi]].index, \\buf, c[\\buf].bufnum,
							\\dur, c[\\dur], \\gain, c[\\gain], \\amp, c[\\amp], \\modeIdx, mIdx,
							\\bpm, ${scNum(parsedData.baseBpm || 120, 2)}
						], p[\\srcGrp]);
					});
				};
			};

			(p[\\elVocalClips] ? []).do { |c|
				(c[\\triggers] ? []).do { |tr|
					var ct = tr[\\t0].asFloat;
					var useBuf = if((tr[\\cutMode] == \\reverse) and: { c[\\revBuf].notNil }) { c[\\revBuf] } { c[\\buf] };
					if((ct >= tStart) and: { ct < tEnd } and: { useBuf.notNil } and: { (useBuf.numFrames ? 0) > 0 }) {
						var defNm = if((useBuf.numChannels ? 1) == 1) { \\mcElVocalClip1 } { \\mcElVocalClip2 };
						var mIdx = switch(tr[\\dspMode], \\dry, { 0 }, \\whisper, { 1 }, \\megaphone, { 2 }, \\distort, { 3 }, \\stacked, { 4 }, { 0 });
						var startF = if((tr[\\cutMode] == \\stutter) and: { (c[\\onsets] ? []).size > 1 }) { c[\\onsets].choose.asFloat } { 0.0 };
						addAct.(ct, 2, {
							Synth(defNm, [
								\\out, p[\\voiceBuses][c[\\vi]].index, \\buf, useBuf.bufnum,
								\\startFr, startF, \\dur, c[\\dur], \\rate, (tr[\\rate] ? 1.0).asFloat,
								\\amp, (tr[\\amp] ? 1.0).asFloat, \\pan, (tr[\\pan] ? 0.0).asFloat, \\modeIdx, mIdx
							], p[\\srcGrp]);
						});
					};
				};
			};

			(p[\\elFoleyTriggers] ? []).do { |tr|
				var ct = tr[\\t0].asFloat;
				var zones = p[\\banks][tr[\\bank]];
				if((ct >= tStart) and: { ct < tEnd } and: { zones.notNil } and: { zones.size > 0 }) {
					var z = zones[(tr[\\variantIdx] ? 0).asInteger.wrap(0, zones.size - 1)];
					var vIdx = (tr[\\vi] ? (nV - 1)).asInteger.clip(0, nV - 1);
					addAct.(ct, 2, {
						Synth(\\mcStudioDrum, [
							\\out, p[\\voiceBuses][vIdx].index, \\kickScOut, p[\\kickScBus].index,
							\\buf, z[\\buf].bufnum, \\gain, z[\\gain], \\startOffsetSec, z[\\onsetSec] ? 0.0,
							\\amp, (tr[\\amp] ? 0.82).asFloat, \\pan, (tr[\\pan] ? 0.0).asFloat,
							\\rate, (tr[\\rate] ? 1.0).asFloat, \\hpf, (tr[\\hpf] ? 80).asFloat,
							\\lpf, (tr[\\lpf] ? 14500).asFloat, \\maxDur, 4.0, \\firesKickSc, 0.0
						], p[\\srcGrp]);
					});
				};
			};

			actions = actions.asArray.sort({ |a, b|
				if(a[0] != b[0]) { a[0] < b[0] } {
					if(a[1] != b[1]) { a[1] < b[1] } { a[2] < b[2] }
				}
			});
			actions.do { |act|
				var relT = (act[0] - tStart).max(0.005);
				s.makeBundle(false, act[3]).do { |m| addNrtMsg.(relT, m) };
			};
			{
				var endSentinel = ((tEnd - tStart).max(1.0) + 3.0);
				addNrtMsg.((endSentinel - 0.05).max(0.1), [\\g_freeAll, 0]);
				addNrtMsg.(endSentinel, [\\c_set, 0, 0]);
			}.value;

			{
				var sortedMsgs = nrtMsgs.asArray.sort({ |a, b|
					if(a[0] != b[0]) { a[0] < b[0] } { a[1] < b[1] }
				});
				var scoreList = sortedMsgs.collect({ |it| [it[0], it[2]] });
				Score(scoreList).write(nrtOutPath);
				(">>> [MEDIOCRE NRT] Wrote % OSC messages (%s) -> %").format(
					scoreList.size, ((tEnd - tStart).max(1.0) + 3.0).round(0.1), nrtOutPath
				).postln;
				(">>> [" ++ p[\\name] ++ "] PLAYBACK COMPLETE.").postln;
				0.exit;
			}.value;
		}.value;
	} {
		p[\\cmdPeriodHook] = { p[\\graphArmed] = false; p[\\isPlaying] = false };
		CmdPeriod.add(p[\\cmdPeriodHook]);
		p[\\armGraph].value;
		(">>> [" ++ p[\\name] ++ "] READY! ${reqOuts} JACK outputs armed (abc2midi-llm MIDI + central studio WAVs, ZERO SF2!).").postln;
	};
};

if(("SC3_NRT_SCORE_PATH".getenv ? "").size > 0) {
	try {
		var nrtOpts = ServerOptions.new
			.numOutputBusChannels_(${reqOuts})
			.numInputBusChannels_(0)
			.numAudioBusChannels_(256)
			.numControlBusChannels_(4096)
			.numBuffers_(2048)
			.maxNodes_(8192)
			.memSize_(2.pow(19).asInteger)
			.numWireBufs_(512)
			.blockSize_(128)
			.sampleRate_(48000);
		var nrtS = Server(\\nrtOffline, NetAddr("127.0.0.1", 57110), nrtOpts);
		Server.default = nrtS;
		~mcInitPatch.value(
			nrtS, true,
			"SC3_NRT_SCORE_PATH".getenv,
			("SC3_NRT_START".getenv ? "0").asFloat,
			("SC3_NRT_END".getenv ? "-1").asFloat
		);
	} { |err|
		err.reportError;
		1.exit;
	};
} {
	Server.default.waitForBoot({
		~mcInitPatch.value(Server.default, false, nil, 0.0, -1.0);
	});
};
)
`;
}
