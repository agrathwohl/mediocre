// Types of the tables that bind.py writes for each plugin.
#pragma once
#include <array>
#include <tuple>
#include "rt.h"
constexpr int kQuiet = 0, kBend = 60, kWheel = 61, kPress = 62;                  // control buses with a fixed place
struct Knob { const char *id, *name, *unit; float lo, hi, def, skew, step; };
struct Drive { int knob, bus; float from, to; bool exp; };
struct Fixed { int bus; float value; };
struct Zone { const char* file; float root, gain; };
struct NoteArgs { int midinote, freq, amp, vel, sustain, gate, buf, root, gain; };
struct Setup { const char *name, *from; bool fx; int voices; float hold, amp; int seed, strikeKnob, morphKnob, morphBus, growKnob; float grow, level = 1; };
struct NoSynth {
    static constexpr int numParams = 1; float p[1]; struct Name { const char* name; int index; }; static constexpr Name names[1] = {{"", 0}}; static int find(const char*) { return -1; } bool done() const { return false; }
    void set(const char*, float) {} void init(double, int, const float*, const rt::Host&) {} void process(const rt::Host&, float*, float*, int) {}
};
