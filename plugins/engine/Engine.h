// Plays one bound plugin: voices, stealing, effects, knobs. Plain C++, no JUCE, no SuperCollider.
// All memory is taken in the constructor. process() and midi() never allocate, lock or wait.
#pragma once
#include <algorithm>
#include <memory>
#include "Live.h"
#include "bound.h"

class Engine {
public:
    static constexpr int N = rt::N, kIn = 16, kSide = 20, kSpareVoices = 8, kEvents = 2048;
    Live* live = nullptr;

    // samples: one per bound::zones, interleaved, and they must outlive the engine
    Engine(double sampleRate, const rt::Buf* samples) : sr(sampleRate) {
        std::copy(samples, samples + bound::zones.size(), bufs.begin());
        std::fill(std::begin(ktouched), std::end(ktouched), -1); std::fill(std::begin(atouched), std::end(atouched), -1);
        host.kbus = kbus; host.nk = 64; host.ktouched = ktouched; host.abus = abus; host.na = 64; host.atouched = atouched; host.bufs = bufs.data(); host.nbufs = (int)bound::zones.size();
        for (auto& f : bound::fixed) kbus[f.bus] = f.value;
        for (size_t i = 0; i < bound::knobs.size(); ++i) knob[i] = bound::knobs[i].def;
        applyKnobs();
        pool.reset(new Slot[poolSize]);
        for (int i = 0; i < poolSize; ++i) for (int key : {0, 127, 60}) { start(pool[i], key, .5f); pool[i].on = false; }   // makes every delay line now, at its longest, so a later note finds its memory ready
        eachFx([&](auto& s, int i) { s.init(sr, bound::setup.seed + 7919 * (i + 1), bound::chainArgs[(size_t)i], host); });
        seed = bound::setup.seed; age = 0;
    }
    void setKnob(int i, float v) { knob[(size_t)i] = v; }
    // status, data1, data2 of a MIDI message; offset is in samples from the start of the next process() call
    void midi(int offset, uint8_t a, uint8_t b, uint8_t c) { if (evW - evR < kEvents) ev[evW++ % kEvents] = { clock + pos + offset, a, b, c }; }
    // where the song is at the start of the next process() call, in beats
    void transport(bool playing, double beat, double beatsPerSample, double beatsPerBar) {
        if (!playing) cell = kStopped; else if (!running) cell = kStopped;
        running = playing; beat0 = beat; clock0 = clock + pos; bps = beatsPerSample; bar = beatsPerBar;
    }
    // Output is 64 samples late, always. in may be null, and in and out may be the same memory. side is the sidechain input.
    void process(const float* inL, const float* inR, float* outL, float* outR, int n, const float* sideL = nullptr, const float* sideR = nullptr) {
        applyKnobs();
        for (int i = 0; i < n;) {
            const int c = std::min(N - pos, n - i);
            if (inL) { memcpy(in[0] + pos, inL + i, sizeof(float) * c); memcpy(in[1] + pos, inR + i, sizeof(float) * c); }
            if constexpr (bound::sidechain) for (int ch = 0; ch < 2; ++ch) { auto* s = ch ? sideR : sideL; if (s) memcpy(side[ch] + pos, s + i, sizeof(float) * c); else memset(side[ch] + pos, 0, sizeof(float) * c); }
            memcpy(outL + i, out[0] + pos, sizeof(float) * c); memcpy(outR + i, out[1] + pos, sizeof(float) * c);
            if constexpr (bound::setup.level != 1.f) for (int k = i; k < i + c; ++k) { outL[k] *= bound::setup.level; outR[k] *= bound::setup.level; }
            pos += c; i += c;
            if (pos == N) { block(); clock += N; pos = 0; }
        }
    }
    int sounding() const { int k = 0; for (int i = 0; i < poolSize; ++i) k += pool[i].on; return k; }
    int held() const { int k = 0; for (int i = 0; i < poolSize; ++i) k += pool[i].on && pool[i].held; return k; }
    unsigned cuts() const { return cutCount; }
private:
    static constexpr bool kWrap = !std::is_same_v<bound::Gate, NoSynth>, kVoice = !std::is_same_v<bound::Voice, NoSynth>;
    static constexpr int poolSize = kVoice ? bound::setup.voices + kSpareVoices : 0; static constexpr int64_t kStopped = INT64_MIN;
    struct Slot { bound::Voice v; bound::Gate g; bool on = false, held = false, pedal = false; int key = 0; int64_t born = 0; };
    struct Event { int64_t t; uint8_t a, b, c; };
    double sr; rt::Host host; alignas(16) float kbus[64] = {}, abus[64 * N] = {}, in[2][N] = {}, side[2][N] = {}, out[2][N] = {}, mix[2][N], tmp[2][N]; int32_t ktouched[64], atouched[64];
    std::array<rt::Buf, bound::zones.size() + 1> bufs; std::array<float, bound::knobs.size()> knob; std::unique_ptr<Slot[]> pool; bound::Chain chain;
    Event ev[kEvents]; unsigned evW = 0, evR = 0, cutCount = 0; int64_t clock = 0, clock0 = 0, age = 0, cell = kStopped; int pos = 0, seed; bool sustain = false, running = false; double beat0 = 0, bps = 0, bar = 4;
    float rms = 0, onset = 0;

    template <class F> void eachFx(F f) { int i = 0; std::apply([&](auto&... s) { (f(s, i++), ...); }, chain); }
    static float unit(int i, float v) { auto& k = bound::knobs[(size_t)i]; return std::clamp((v - k.lo) / (k.hi - k.lo), 0.f, 1.f); }
    void applyKnobs() { for (auto& d : bound::drives) { const float u = unit(d.knob, knob[(size_t)d.knob]); kbus[d.bus] = d.exp ? d.from * std::pow(d.to / d.from, u) : d.from + (d.to - d.from) * u; } }

    void start(Slot& s, int key, float vel) {
        float a[bound::Voice::numParams]; if constexpr (kVoice) memcpy(a, bound::voiceArgs, sizeof a);
        auto put = [&](int i, float v) { if (i >= 0) a[i] = v; }; const auto& n = bound::note;
        put(n.midinote, (float)key); put(n.freq, rt::midicps((float)key)); put(n.amp, vel * bound::setup.amp); put(n.vel, vel); put(n.sustain, bound::setup.hold); put(n.gate, 1);
        if (!bound::zones.empty()) {
            size_t z = 0; for (size_t i = 1; i < bound::zones.size(); ++i) if (std::fabs(bound::zones[i].root - key) < std::fabs(bound::zones[z].root - key)) z = i;
            put(n.buf, (float)z); put(n.root, bound::zones[z].root); put(n.gain, bound::zones[z].gain);
        }
        s.v.init(sr, seed += 104729, a, host); if (kWrap) s.g.init(sr, 1, bound::gateArgs, host);
        s.on = s.held = true; s.pedal = false; s.key = key; s.born = ++age;
    }
    void let(Slot& s) {
        s.held = s.pedal = false;
        if (kWrap) s.g.set("gate", 0); else if (bound::note.gate >= 0) s.v.p[bound::note.gate] = 0;
    }
    // Adds one block of one voice to the mix. With cut it fades to nothing inside this block and the voice is free.
    void play(Slot& s, bool cut) {
        memset(tmp, 0, sizeof tmp); s.v.process(host, tmp[0], tmp[1], N); bool end = s.v.done();
        if (kWrap) {
            memcpy(abus + (kIn + 2) * N, tmp, sizeof tmp); atouched[kIn + 2] = atouched[kIn + 3] = host.block; memset(tmp, 0, sizeof tmp);
            s.g.process(host, tmp[0], tmp[1], N); end |= s.g.done();
        }
        for (int c = 0; c < 2; ++c) for (int i = 0; i < N; ++i) mix[c][i] += tmp[c][i] * (cut ? 1.f - (i + 1) * (1.f / N) : 1.f);
        if (cut || end) s.on = false;
    }
    Slot* oldest(bool wantHeld) { Slot* r = nullptr; for (int i = 0; i < poolSize; ++i) { auto& s = pool[i]; if (s.on && s.held == wantHeld && (!r || s.born < r->born)) r = &s; } return r; }
    void noteOn(int key, float vel) {
        if (!kVoice) return;
        if (held() >= bound::setup.voices) let(*oldest(true));                                    // too many keys down: the oldest starts its release
        Slot* s = nullptr; for (int i = 0; i < poolSize && !s; ++i) if (!pool[i].on) s = &pool[i];
        if (!s) { s = oldest(false); if (!s) s = oldest(true); play(*s, true); ++cutCount; }     // no voice free at all: the oldest tail fades out in 64 samples
        start(*s, key, vel); hit();
    }
    void noteOff(int key) {
        Slot* r = nullptr; for (int i = 0; i < poolSize; ++i) { auto& s = pool[i]; if (s.on && s.held && !s.pedal && s.key == key && (!r || s.born < r->born)) r = &s; }
        if (r) { if (sustain) r->pedal = true; else let(*r); }
    }
    void hit() { onset = 1; if (live) live->hits.fetch_add(1, std::memory_order_relaxed); }
    void handle(const Event& e) {
        const int type = e.a & 0xf0;
        if (type == 0x90 && e.c) noteOn(e.b, e.c / 127.f);
        else if (type == 0x80 || type == 0x90) noteOff(e.b);
        else if (type == 0xe0) kbus[kBend] = ((e.c << 7 | e.b) - 8192) / 8192.f * 2.f;
        else if (type == 0xd0) kbus[kPress] = e.b / 127.f;
        else if (type == 0xb0) {
            if (e.b == 1) kbus[kWheel] = e.c / 127.f;
            else if (e.b == 64) { sustain = e.c >= 64; if (!sustain) for (int i = 0; i < poolSize; ++i) if (pool[i].on && pool[i].pedal) let(pool[i]); }
            else if (e.b == 123) { for (int i = 0; i < poolSize; ++i) if (pool[i].on && pool[i].held) let(pool[i]); }
            else if (e.b == 120) for (int i = 0; i < poolSize; ++i) if (pool[i].on) play(pool[i], true);
        }
    }
    void strikeOnBars() {
        const int k = bound::setup.strikeKnob; if (k < 0 || !running || knob[(size_t)k] < .5f) return;
        const double len = std::round(knob[(size_t)k]) * bar; const auto at = [&](int64_t t) { return (int64_t)std::floor((beat0 + (double)(t - clock0) * bps) / len + 1e-9); };
        if (cell == kStopped) cell = at(clock - N);
        const int64_t c = at(clock + N - 1); if (c != cell) { cell = c; noteOn(36, 1); }
    }
    void block() {
        host.block++; memset(mix, 0, sizeof mix);
        while (evR != evW && ev[evR % kEvents].t < clock + N) handle(ev[evR++ % kEvents]);
        strikeOnBars();
        for (int i = 0; i < poolSize; ++i) if (pool[i].on) play(pool[i], false);
        for (int b : bound::written) if (ktouched[b] != host.block) kbus[b] = 0;                 // a voice that is gone must not hold its bus
        constexpr bool hasFx = std::tuple_size_v<bound::Chain> > 0;
        if (hasFx) {
            memcpy(abus + kIn * N, bound::setup.fx ? in : mix, sizeof in); atouched[kIn] = atouched[kIn + 1] = host.block;
            if constexpr (bound::sidechain) { memcpy(abus + kSide * N, side, sizeof side); atouched[kSide] = atouched[kSide + 1] = host.block; }
            memset(out, 0, sizeof out); eachFx([&](auto& s, int) { s.process(host, out[0], out[1], N); });
            if constexpr (bound::insert) for (int c = 0; c < 2; ++c) for (int i = 0; i < N; ++i) out[c][i] += abus[(kIn + c) * N + i];   // the last effect wrote back to the bus it reads
            if (bound::setup.fx) for (int c = 0; c < 2; ++c) for (int i = 0; i < N; ++i) out[c][i] += mix[c][i];
        } else memcpy(out, mix, sizeof out);
        if (live) publish();
    }
    void publish() {
        float e = 0; for (int c = 0; c < 2; ++c) for (int i = 0; i < N; ++i) e += out[c][i] * out[c][i];
        const float now = std::sqrt(e / (2 * N)), dt = (float)(N / sr); rms += (now - rms) * (now > rms ? .3f : 1 - std::exp(-dt / .25f)); onset *= std::exp(-dt / .12f);
        float m = 1; const auto& u = bound::setup;
        if (u.morphBus >= 0) m = kbus[u.morphBus]; else if (u.morphKnob >= 0) m = unit(u.morphKnob, knob[(size_t)u.morphKnob]);
        const float grow = u.growKnob >= 0 ? knob[(size_t)u.growKnob] : u.grow;
        if (grow > 0) { held() ? heldFor += dt : heldFor = std::max(0.f, heldFor - dt * 3); m *= std::min(1.f, heldFor / grow); heldFor = std::min(heldFor, grow); }
        live->rms.store(std::min(1.f, rms * 2), std::memory_order_relaxed); live->onset.store(onset, std::memory_order_relaxed); live->morph.store(std::clamp(m, 0.f, 1.f), std::memory_order_relaxed);
    }
    float heldFor = 0;
};
