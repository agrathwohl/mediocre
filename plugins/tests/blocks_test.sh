#!/bin/bash
# Compares every building block of the compiler with SuperCollider itself: constant, moving and audio-rate inputs, audio and control
# output, at 44.1, 48 and 96 kHz. Prints the worst difference per block in dB below the block's own signal; fails above -100 dB.
# usage: blocks_test.sh WORKDIR LIBSCENGINE.a [BLOCK,BLOCK...]
set -e
T=$(cd "$(dirname "$0")" && pwd); W=$1; LIB=$2; mkdir -p "$W/defs" "$W/g"; W=$(cd "$W" && pwd); rm -f "$W"/defs/* "$W"/g/*
cat > "$W/blocks.scd" <<'S'
var want = thisProcess.argv[1], dir = thisProcess.argv[0];
var t = { |name, rates, modes, f| if(want.isNil or: { want.split($,).any { |w| w == name.asString } }) { rates.do { |r| modes.do { |m| if((r == \kr and: { m == \audio }).not) {
	SynthDef("%_%_%".format(name, r, m), { |one = 1|
		var v = { |lo, hi, hz = 2.3| switch(m, \still, { (lo * 0.7 + (hi * 0.3)) * one }, \fixed, { lo * 0.7 + (hi * 0.3) }, \moving, { SinOsc.kr(hz, 0.4, hi - lo / 2, hi + lo / 2) }, { SinOsc.ar(hz * 21, 0.4, hi - lo / 2, hi + lo / 2) }) };
		var k = { |lo, hi| if(m == \audio) { lo * 0.6 + (hi * 0.4) * one } { v.(lo, hi) } };
		var s = f.(r, v, k, { WhiteNoise.perform(r, 0.3) }, { SinOsc.perform(r, 17, 0.3) }).asArray;
		Out.ar(0, if(r == \kr) { s.collect { |x| K2A.ar(x) } } { s });
	}).writeDefFile(dir) } } } } };
var ak = [\ar, \kr], a = [\ar], kr = [\kr], sm = [\still, \moving], all = [\still, \moving, \audio], st = [\still], mv = [\moving, \audio];
// v: value that may be audio, k: at most control rate, x: noise, g: trigger
// at control rate the band-limited waves stay below half the control rate: above it SuperCollider divides by zero
t.(\Saw, ak, sm, { |r, v, k| Saw.perform(r, if(r == \kr) { k.(20, 90) } { k.(90, 2000) }) });
t.(\Pulse, ak, sm, { |r, v, k| Pulse.perform(r, if(r == \kr) { k.(20, 90) } { k.(90, 2000) }, k.(0.2, 0.7)) });
t.(\Blip, ak, sm, { |r, v, k| Blip.perform(r, if(r == \kr) { k.(20, 90) } { k.(90, 900) }, k.(3, 60)) });
t.(\Formant, a, sm, { |r, v, k| Formant.ar(k.(90, 300), k.(400, 1200), k.(500, 1500)) });
t.(\SinOsc, ak, all, { |r, v, k| SinOsc.perform(r, v.(100, 900), v.(-2, 2, 1.1)) });
t.(\SinOscPM, a, sm, { |r, v, k| SinOsc.ar(k.(100, 900), SinOsc.ar(77, 0, 1.5)) });
t.(\SinOscFM, a, sm, { |r, v, k| SinOsc.ar(SinOsc.ar(77, 0, 300, 700), k.(-1, 1)) });
t.(\SinOscFB, ak, sm, { |r, v, k| SinOscFB.perform(r, k.(100, 900), k.(0, 1.2)) });
t.(\FSinOsc, ak, sm, { |r, v, k| FSinOsc.perform(r, k.(100, 900), 0.3) });
t.(\Impulse, ak, all, { |r, v, k| Impulse.perform(r, v.(20, 90), v.(0, 0.8, 1.1)) });
t.(\LFSaw, ak, all, { |r, v| LFSaw.perform(r, v.(30, 400), 0.3) });
t.(\LFTri, ak, all, { |r, v| LFTri.perform(r, v.(30, 400), 0.3) });
t.(\LFPar, ak, all, { |r, v| LFPar.perform(r, v.(30, 400), 0.3) });
t.(\LFCub, ak, all, { |r, v| LFCub.perform(r, v.(30, 400), 0.3) });
t.(\LFPulse, ak, all, { |r, v, k| LFPulse.perform(r, v.(30, 400), 0.3, k.(0.2, 0.8)) });
t.(\VarSaw, ak, all, { |r, v, k| VarSaw.perform(r, v.(30, 400), 0.3, k.(0.2, 0.8)) });
t.(\SyncSaw, ak, all, { |r, v| SyncSaw.perform(r, v.(30, 200), v.(200, 700)) });
t.(\WhiteNoise, ak, st, { |r| WhiteNoise.perform(r) }); t.(\BrownNoise, ak, st, { |r| BrownNoise.perform(r) }); t.(\PinkNoise, ak, st, { |r| PinkNoise.perform(r) });
t.(\ClipNoise, ak, st, { |r| ClipNoise.perform(r) }); t.(\GrayNoise, ak, st, { |r| GrayNoise.perform(r) }); t.(\Crackle, ak, sm, { |r, v, k| Crackle.perform(r, k.(1.2, 1.6)) });
t.(\Dust, ak, sm, { |r, v, k| Dust.perform(r, k.(50, 200)) }); t.(\Dust2, ak, sm, { |r, v, k| Dust2.perform(r, k.(50, 200)) });
t.(\LFNoise0, ak, sm, { |r, v, k| LFNoise0.perform(r, k.(50, 200)) }); t.(\LFNoise1, ak, sm, { |r, v, k| LFNoise1.perform(r, k.(50, 200)) }); t.(\LFNoise2, ak, sm, { |r, v, k| LFNoise2.perform(r, k.(50, 200)) }); t.(\LFClipNoise, ak, sm, { |r, v, k| LFClipNoise.perform(r, k.(50, 200)) });
t.(\TRand, ak, sm, { |r, v, k, x, g| TRand.perform(r, k.(1, 2), 3, g.()) }); t.(\TExpRand, ak, sm, { |r, v, k, x, g| TExpRand.perform(r, k.(1, 2), 30, g.()) }); t.(\TIRand, ak, sm, { |r, v, k, x, g| TIRand.perform(r, 1, 9, g.()) }); t.(\CoinGate, ak, sm, { |r, v, k, x, g| CoinGate.perform(r, k.(0.3, 0.7), g.()) });
t.(\Rand, a, st, { |r| DC.ar([Rand(1, 2), ExpRand(1, 9)]) }); t.(\IRand, a, st, { |r| DC.ar([IRand(1, 9), LinRand(1, 9, 1)]) }); t.(\NRand, a, st, { |r| DC.ar([LinRand(1, 9, 0), NRand(1, 9, 3)]) });
t.(\XLine, ak, st, { |r| XLine.perform(r, 1, 0.01, 0.6) }); t.(\Line, ak, st, { |r| Line.perform(r, 1, 0.01, 0.6) });
t.(\Linen, kr, st, { |r| Linen.kr(LFPulse.kr(3), 0.05, 0.8, 0.1) });
t.(\EnvGen, ak, sm, { |r, v, k| EnvGen.perform(r, Env([0, 1, 0.4, 0.8, 0], [0.013, 0.08, 0.05, 0.1], [-4, \lin, \sin, \exp], 2), LFPulse.kr(3), k.(0.6, 1), 0, k.(0.8, 1.2)) });
t.(\EnvGenAudioGate, a, st, { |r| EnvGen.ar(Env.adsr(0.01, 0.1, 0.5, 0.1), LFPulse.ar(3.3)) }); t.(\EnvGenPerc, ak, st, { |r| EnvGen.perform(r, Env.perc(0.01, 0.6)) });
t.(\Trig, ak, sm, { |r, v, k, x, g| [Trig.perform(r, g.(), k.(0.001, 0.02)), Trig1.perform(r, g.(), k.(0.001, 0.02))] });
t.(\TDelay, ak, sm, { |r, v, k, x, g| TDelay.perform(r, g.(), k.(0.001, 0.02)) });
t.(\Latch, ak, sm, { |r, v, k, x, g| [Latch.perform(r, x.(), g.()), Latch.perform(r, SinOsc.perform(r, 5), SinOsc.kr(23))] });
t.(\Gate, ak, sm, { |r, v, k, x, g| [Gate.perform(r, x.(), g.()), Gate.perform(r, SinOsc.perform(r, 5), SinOsc.kr(23))] });
t.(\LocalK, kr, st, { |r| var p = LocalIn.kr(2, [0.3, -0.2]), n = SinOsc.kr([1.3, 0.7], 0, 0.2) + (p * 0.7) + (p.reverse > 0.1 * 0.1); LocalOut.kr(n); n });
t.(\PlayBuf, a, all, { |r, v| PlayBuf.ar(2, 1, v.(0.5, 1.6), startPos: 90, loop: 1) });
t.(\PlayBufBack, a, all, { |r, v| PlayBuf.ar(2, 1, v.(-1.2, 0.9), Impulse.kr(3), 2000) });
t.(\PlayBufTrig, a, all, { |r, v| PlayBuf.ar(2, 1, v.(0.5, 1.6), Impulse.ar(7), 500) });
t.(\XFade2K, kr, sm, { |r, v, k, x| XFade2.kr(x.(), SinOsc.kr(9, 0, 0.3), k.(-1, 1), k.(0.4, 1)) }); t.(\LinXFade2K, kr, sm, { |r, v, k, x| LinXFade2.kr(x.(), SinOsc.kr(9, 0, 0.3), k.(-1, 1), k.(0.4, 1)) }); t.(\SelectXK, kr, sm, { |r, v, k| [SelectX.kr(k.(0, 2), [0.3, SinOsc.kr(9), 0.1]), LinSelectX.kr(k.(0, 2), [0.3, SinOsc.kr(9), 0.1])] });
t.(\Schmidt, ak, sm, { |r, v, k, x, g| Schmidt.perform(r, g.(), k.(-0.4, 0), k.(0.1, 0.4)) });
t.(\PulseCount, ak, st, { |r, v, k, x, g| [PulseCount.perform(r, g.(), SinOsc.perform(r, 3)), PulseCount.perform(r, g.(), 0)] }); t.(\PulseDivider, ak, st, { |r, v, k, x, g| PulseDivider.perform(r, g.(), 3, 1) });
t.(\SetResetFF, ak, st, { |r, v, k, x, g| SetResetFF.perform(r, g.(), SinOsc.perform(r, 11)) }); t.(\ToggleFF, ak, st, { |r, v, k, x, g| ToggleFF.perform(r, g.()) }); t.(\Stepper, ak, st, { |r, v, k, x, g| Stepper.perform(r, g.(), SinOsc.perform(r, 1), 2, 9, 3, 4) });
t.(\Timer, ak, sm, { |r, v, k| Timer.perform(r, SinOsc.perform(r, k.(20, 40))) }); t.(\ZeroCrossing, ak, sm, { |r, v, k| ZeroCrossing.perform(r, SinOsc.perform(r, k.(20, 40))) });
t.(\Sweep, ak, all, { |r, v, k, x, g| [Sweep.perform(r, g.(), v.(1, 4)), Sweep.perform(r, SinOsc.kr(9), v.(1, 4))] }); t.(\Phasor, ak, all, { |r, v, k, x, g| [Phasor.perform(r, g.(), v.(0.1, 0.4), 0, 9, 2), Phasor.perform(r, SinOsc.kr(9), v.(0.1, 0.4), 0, 9, 2)] });
t.(\Peak, ak, st, { |r, v, k, x, g| [Peak.perform(r, SinOsc.ar(3.3), if(r == \kr) { SinOsc.kr(17) } { g.() }), RunningMax.perform(r, SinOsc.perform(r, 3.3), g.()), RunningMin.perform(r, SinOsc.perform(r, 3.3), SinOsc.kr(9))] });
t.(\PeakFollower, ak, sm, { |r, v, k, x| PeakFollower.perform(r, x.(), k.(0.99, 0.999)) }); t.(\MostChange, ak, st, { |r, v, k, x, g| MostChange.perform(r, g.(), x.()) });
t.(\InRange, ak, sm, { |r, v, k, x| InRange.perform(r, x.(), k.(-0.1, 0), k.(0.05, 0.2)) }); t.(\T2, a, st, { |r, v, k, x, g| [T2A.ar(SinOsc.kr(17), 5), K2A.ar(T2K.kr(g.())), K2A.ar(A2K.kr(g.()))] });
t.(\DetectSilence, ak, st, { |r, v, k, x| DetectSilence.perform(r, max(0, SinOsc.perform(r, 3)), 0.1, 0.05) });
t.(\FreeSelf, a, st, { |r, v, k, x| FreeSelf.kr(SinOsc.kr(1, pi)); WhiteNoise.ar }); t.(\FreeSelfWhenDone, a, st, { |r, v, k, x| FreeSelfWhenDone.kr(Line.kr(0, 1, 0.4)); WhiteNoise.ar });
[\Resonz, \Ringz, \BPF, \BRF, \RHPF, \RLPF].do { |n| t.(n, if(n == \RLPF) { a } { ak }, sm, { |r, v, k, x| n.asClass.perform(r, x.(), if(r == \kr) { k.(20, 200) } { k.(200, 5000) }, if(n == \Ringz) { k.(0.01, 0.1) } { k.(0.1, 0.7) }) }) };
[\LPF, \HPF].do { |n| t.(n, ak, sm, { |r, v, k, x| n.asClass.perform(r, x.(), if(r == \kr) { k.(20, 200) } { k.(200, 5000) }) }) };
t.(\MidEQ, ak, sm, { |r, v, k, x| MidEQ.perform(r, x.(), if(r == \kr) { k.(20, 200) } { k.(200, 5000) }, k.(0.2, 0.8), k.(-9, 9)) }); t.(\TwoPole, ak, sm, { |r, v, k, x| TwoPole.perform(r, x.(), if(r == \kr) { k.(20, 200) } { k.(200, 5000) }, k.(0.5, 0.95)) });
t.(\SOS, ak, sm, { |r, v, k, x| SOS.perform(r, x.(), k.(0.05, 0.1), k.(-0.1, 0.1), 0.1, k.(1, 1.3), k.(-0.7, -0.6)) }); t.(\Formlet, ak, sm, { |r, v, k, x| Formlet.perform(r, x.(), if(r == \kr) { k.(20, 200) } { k.(200, 5000) }, k.(0.005, 0.01), k.(0.05, 0.1)) });
[\LPZ1, \HPZ1, \LPZ2, \HPZ2, \BPZ2, \BRZ2, \Slope].do { |n| t.(n, ak, st, { |r, v, k, x| n.asClass.perform(r, x.()) }) };
[\BLowPass, \BHiPass, \BBandPass, \BBandStop, \BAllPass].do { |n| t.(n, a, sm, { |r, v, k, x| n.asClass.ar(x.(), k.(200, 5000), k.(0.2, 0.9)) }) };
[\BLowShelf, \BHiShelf, \BPeakEQ].do { |n| t.(n, a, sm, { |r, v, k, x| n.asClass.ar(x.(), k.(200, 5000), k.(0.4, 1), k.(-9, 9)) }) };
[\OnePole, \OneZero, \Integrator, \LeakDC].do { |n| t.(n, ak, sm, { |r, v, k, x| n.asClass.perform(r, x.(), k.(0.3, 0.95)) }) }; t.(\OnePoleNegative, ak, sm, { |r, v, k, x| [OnePole, OneZero].collect { |c| c.perform(r, SinOsc.perform(r, 70), k.(-0.6, 0.6)) } });
[\Decay, \Lag, \Lag2, \Lag3].do { |n| t.(n, ak, sm, { |r, v, k, x| n.asClass.perform(r, x.(), k.(0.05, 0.3)) }) }; t.(\Decay2, ak, sm, { |r, v, k, x| Decay2.perform(r, x.(), k.(0.005, 0.02), k.(0.05, 0.3)) });
t.(\LagUD, ak, sm, { |r, v, k, x| LagUD.perform(r, x.(), k.(0.005, 0.02), k.(0.05, 0.3)) }); // Ramp.ar in SuperCollider reads one sample past its input when a ramp ends with the block; these lengths avoid that
t.(\Ramp, ak, sm, { |r, v, k, x| Ramp.perform(r, SinOsc.perform(r, 5), if(r == \kr) { k.(0.01, 0.05) } { k.(2000, 4000).round(64) + 1.5 * SampleDur.ir }) }); t.(\Slew, ak, sm, { |r, v, k, x| Slew.perform(r, x.(), k.(20, 90), k.(20, 90)) });
t.(\MoogFF, ak, sm, { |r, v, k, x| MoogFF.perform(r, x.(), if(r == \kr) { k.(20, 200) } { k.(200, 5000) }, k.(0.5, 3.5)) }); t.(\Amplitude, ak, sm, { |r, v, k, x| Amplitude.perform(r, x.(), k.(0.01, 0.02), k.(0.05, 0.1)) });
t.(\Klank, a, st, { |r, v, k, x| Klank.ar(`[[200, 671, 1153, 1723], [1, 0.5, 0.7, 0.3], [1, 0.4, 0.6, 0.2]], x.() * 0.1, 1.1, 3, 0.8) }); t.(\Klang, a, st, { |r| Klang.ar(`[[200, 671, 1153, 1723], [0.2, 0.3, 0.1, 0.2], [0, 1, 2, 3]], 1.1, 3) });
[\DelayN, \DelayL, \DelayC].do { |n| t.(n, ak, all, { |r, v, k, x| n.asClass.perform(r, x.(), 0.2, v.(0.03, 0.05)) }) };
[\CombN, \CombL, \CombC, \AllpassN, \AllpassL, \AllpassC].do { |n| t.(n, ak, all, { |r, v, k, x| n.asClass.perform(r, x.(), 0.2, v.(0.03, 0.05), k.(0.5, 2)) }) };
t.(\DelayZero, a, st, { |r, v, k, x| DelayL.ar(x.(), 0.2, 0) }); t.(\FreeVerb, a, sm, { |r, v, k, x| FreeVerb.ar(x.(), k.(0.3, 0.7), k.(0.4, 0.8), k.(0.2, 0.7)) });
t.(\Pan2, a, all, { |r, v, k, x| Pan2.ar(x.(), v.(-1, 1), k.(0.4, 1)) }); t.(\LinPan2, a, all, { |r, v, k, x| LinPan2.ar(x.(), v.(-1, 1), k.(0.4, 1)) }); t.(\Rotate2, a, sm, { |r, v, k, x| Rotate2.ar(x.(), SinOsc.ar(300), k.(-1, 1)) });
t.(\XFade2, a, all, { |r, v, k, x| XFade2.ar(x.(), SinOsc.ar(300), v.(-1, 1), k.(0.4, 1)) }); t.(\LinXFade2, a, all, { |r, v, k, x| LinXFade2.ar(x.(), SinOsc.ar(300), v.(-1, 1), k.(0.4, 1)) }); t.(\Select, a, all, { |r, v, k, x| Select.ar(v.(0, 3), [x.(), SinOsc.ar(300), SinOsc.ar(500)]) });
[\Clip, \Fold, \Wrap].do { |n| t.(n, ak, all, { |r, v, k, x| n.asClass.perform(r, SinOsc.perform(r, 50), v.(-0.6, -0.2), v.(0.2, 0.7)) }) }; t.(\LinExp, ak, sm, { |r, v, k, x| LinExp.perform(r, x.(), -1, k.(1, 1.5), k.(1, 2), 90) });
t.(\AmpComp, ak, [\fixed], { |r, v, k| AmpComp.perform(r, SinOsc.perform(r, 3, 0, 200, 400), k.(50, 100), k.(0.2, 0.4)) }); t.(\AmpCompA, ak, sm, { |r, v, k| AmpCompA.perform(r, SinOsc.perform(r, 3, 0, 200, 400), 50, 0.3, 1.1) });
t.(\XOut, a, sm, { |r, v, k, x| Out.ar(0, SinOsc.ar(300)); XOut.ar(0, k.(0, 1), x.()); DC.ar(0) }); t.(\LagControl, a, st, { |r| K2A.ar(\lagged.kr(0.5, 0.2)) * SinOsc.ar(90) }); t.(\TrigControl, a, st, { |r| EnvGen.ar(Env.perc(0.01, 0.3), \tr.tr(1)) });
t.(\ServerInfo, a, st, { |r| DC.ar([SampleRate.ir + ControlRate.ir + NumOutputBuses.ir, SampleDur.ir + ControlDur.ir + RadiansPerSample.ir]) });
(#[midicps, cpsmidi, midiratio, ratiomidi, dbamp, ampdb, octcps, cpsoct, log, log2, log10, sin, cos, tan, asin, acos, atan, sinh, cosh, tanh, distort, softclip, rectWindow, hanWindow, welWindow, triWindow, ramp, scurve, exp, reciprocal, squared, cubed, ceil, floor, frac, sign, abs, neg, sqrt]).do { |n|
	t.("Unary" ++ n, ak, st, { |r| var x = SinOsc.perform(r, 50); if(#[cpsmidi, ratiomidi, ampdb, cpsoct, log, log2, log10, reciprocal, sqrt].includes(n)) { x = x * 0.4 + 0.5 }; if(#[midicps, dbamp, octcps].includes(n)) { x = x * 5 + 5 }; x.perform(n) }) };
(#['+', '-', '*', '/', mod, div, pow, min, max, '<', '>', '<=', '>=', bitAnd, bitOr, bitXor, round, roundUp, trunc, atan2, hypot, hypotApx, ring1, ring2, ring3, ring4, difsqr, sumsqr, sqrsum, sqrdif, thresh, amclip, scaleneg, clip2, excess, fold2, wrap2, absdif]).do { |n, i|
	t.("Binary" ++ if(n.asString[0].isAlpha) { n } { i }, if(n == \div) { a } { ak }, if(n == \div) { [\audio] } { all }, { |r, v| var x = SinOsc.perform(r, 50); if(#[bitAnd, bitOr, bitXor, div].includes(n)) { x = x * 9 + 20; v = { |lo, hi| SinOsc.perform(r, 48, 0, 3, 9) } }; [x.perform(n, v.(0.3, 0.8)), x.perform(n, if(n == \div) { v.() } { 0.5 })] }) };
"done".postln; 0.exit;
S
QTWEBENGINE_DISABLE_SANDBOX=1 QT_QPA_PLATFORM=offscreen timeout 170 sclang "$W/blocks.scd" "$W/defs" $3 > "$W/sclang.log" 2>&1 || true
grep -E "ERROR|exception" "$W/sclang.log" | head -5 || true
python3 "$T/../compiler/compile.py" "$W/g" "$W"/defs/*.scsyndef; cp "$T"/../compiler/{rt,rt_fx,dfm1}.h "$W"
cat > "$W/main.cpp" <<'C'
#include "g/all.h"
#include "ref/ScEngine.h"
#include <fstream>
#include <iterator>
#include <map>
#include <memory>
std::map<std::string, std::string> worst; std::map<std::string, double> level; std::string root;
template <class S> void check(const char* name) {
    std::ifstream f(root + "/defs/" + name + ".scsyndef", std::ios::binary); std::string d((std::istreambuf_iterator<char>(f)), {});
    std::string key(name); key = key.substr(0, key.find('_'));
    std::vector<float> wav(2 * 9000); for (int i = 0; i < 18000; ++i) wav[(size_t)i] = .4f * (float)std::sin(i * (i % 2 ? .031 : .043)); const rt::Buf bufs[2] = {{}, {wav.data(), 9000, 2, 44100}};
    for (double sr : {44100.0, 48000.0, 96000.0}) {
        ScEngine e(sr, 1234); e.setSample(1, wav.data(), 9000, 2, 44100); e.addDef(d.data(), (int)d.size()); { float q[64], *o[2] = {q, q}; e.run(o, 2); } e.newGroup(64, 10, 0); e.synth(64, name, 1000, 10, {});   // not in the server's first block: LocalIn.kr ignores its default values there
        std::vector<float> kb(4096), ab(64 * 64); std::vector<char> kt(4096), at(64); rt::Host h{}; h.bufs = bufs; h.nbufs = 2; auto s = std::make_unique<S>(); s->init(sr, 1234, nullptr, h);
        double dd = 0, xx = 0; for (int b = 0; b < (int)(1.2 * sr / 64); ++b) { float l[64], r[64], L[64] = {}, R[64] = {}, *o[2] = {l, r}; e.run(o, 2); s->process(h, L, R, 64);
            for (int i = 0; i < 64; ++i) { dd += double(l[i] - L[i]) * (l[i] - L[i]) + double(r[i] - R[i]) * (r[i] - R[i]); xx += double(l[i]) * l[i] + double(r[i]) * r[i]; } }
        double q = xx > 0 && std::isfinite(xx) ? std::isfinite(dd) ? 10 * std::log10(dd / xx + 1e-20) : 999 : 998;
        if (getenv("ALL")) printf("  %s %g %.1f\n", name, sr, q);
        if (!worst.count(key) || q > level[key]) { level[key] = q; worst[key] = std::string(name) + " at " + std::to_string((int)sr); }
    }
}
int main(int, char** v) { root = v[1]; int bad = 0;
#define X(n) check<n>(#n);
    ALL_SYNTHS(X)
    for (auto& [k, q] : level) { printf("%-22s %7.1f dB  %s%s\n", k.c_str(), q, worst[k].c_str(), q > -100 ? "  FAIL" : ""); bad += q > -100; }
    printf("%d blocks, %d above -100 dB\n", (int)level.size(), bad); return bad != 0; }
C
g++ -std=c++20 -O1 -w -I"$W" -I"$T" "$W/main.cpp" "$LIB" -lpthread -ldl -lrt -o "$W/blocks" && "$W/blocks" "$W"
