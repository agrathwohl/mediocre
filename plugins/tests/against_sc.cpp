// Plays one export through real SuperCollider and through the generated C++, with a note-off and knob moves in the middle of the note.
// Needs the SuperCollider 3.13 source built into a library (tests/ref/ScEngine.cpp). usage: against_sc EXPORT_DIR
#include "ref/ScEngine.h"
#include "Engine.h"
#include "wav.h"
#include <unistd.h>
#include <fstream>
static std::string slurp(const std::string& p) { std::ifstream f(p, std::ios::binary); return {std::istreambuf_iterator<char>(f), {}}; }
template <class T> static std::vector<ScEngine::Arg> named(const float* a) { std::vector<ScEngine::Arg> v; for (auto& n : T::names) if (n.name[0]) v.push_back({n.name, a[n.index]}); return v; }
int main(int c, char** v) {
    const std::string dir = v[1]; std::vector<Wav> w; std::vector<rt::Buf> bufs; for (auto& z : bound::zones) w.push_back(readWav(dir + "/build/" + z.file)); for (auto& x : w) bufs.push_back({x.x.data(), (int)x.x.size() / 2, 2, x.sr}); bufs.push_back({});
    using V = bound::Voice; const bool voice = !std::is_same_v<V, NoSynth>, wrap = !std::is_same_v<bound::Gate, NoSynth>; const char* name = v[2]; int worst = -999;
    for (double sr : {44100., 48000., 96000.}) for (int key : {40, 52, 67}) {
        if (!voice && key != 40) continue;
        ScEngine e(sr, 1234); auto load = [&](const char* n) { auto d = slurp(!strcmp(n, "voiceGate") ? dir + "/../../compiler/voiceGate.scsyndef" : dir + "/build/" + n + ".scsyndef"); if (d.empty()) { printf("cannot read %s\n", n); exit(1); } e.addDef(d.data(), (int)d.size()); };
        for (int i = 0; i < (int)w.size(); ++i) e.setSample(i, w[(size_t)i].x.data(), (int)w[(size_t)i].x.size() / 2, 2, w[(size_t)i].sr);
        float a[V::numParams]; if constexpr (!std::is_same_v<V, NoSynth>) memcpy(a, bound::voiceArgs, sizeof a); const auto& n = bound::note; auto put = [&](int i, float x) { if (i >= 0) a[i] = x; };
        put(n.midinote, (float)key); put(n.freq, rt::midicps((float)key)); put(n.amp, .5f); put(n.vel, .7f); put(n.sustain, bound::setup.hold); put(n.gate, 1); if (!w.empty()) { put(n.buf, 1); put(n.root, bound::zones[1].root); put(n.gain, 1); }
        std::vector<float> kb(64), ab(64 * 64); std::vector<int32_t> kt(64, -1), at(64, -1); rt::Host h; h.kbus = kb.data(); h.nk = 64; h.ktouched = kt.data(); h.abus = ab.data(); h.na = 64; h.atouched = at.data(); h.bufs = bufs.data(); h.nbufs = (int)w.size();
        auto vc = std::make_unique<V>(); auto gt = std::make_unique<bound::Gate>(); auto ch = std::make_unique<bound::Chain>();
        // the voice writes to bus 16 when there are effects; an effect plugin hears a small test chord from the voice bus too
        const bool hasFx = std::tuple_size_v<bound::Chain> > 0; std::string names = name; std::vector<std::string> defs; for (size_t p = 0; p < names.size();) { auto q = names.find(',', p); if (q == names.npos) q = names.size(); defs.push_back(names.substr(p, q - p)); p = q + 1; }
        for (auto& d : defs) load(d.c_str()); size_t di = 0; const int noteBus = bound::setup.fx ? 0 : hasFx ? 16 : 0, first = wrap ? 18 : noteBus;
        e.newGroup(0, 10, 0); if (voice) { a[V::find("out") < 0 ? 0 : V::find("out")] = (float)first; e.newGroup(0, 11, 10); e.synth(0, defs[di++].c_str(), 1000, 11, named<V>(a)); }
        float ga[bound::Gate::numParams] = {}; if constexpr (!std::is_same_v<bound::Gate, NoSynth>) { memcpy(ga, bound::gateArgs, sizeof ga); ga[bound::Gate::find("out")] = (float)noteBus; e.synth(0, defs[di++].c_str(), 1001, 11, named<bound::Gate>(ga)); }
        { int i = 0; std::apply([&](auto&... s) { ([&] { e.synth(0, defs[di + (size_t)i].c_str(), 2000 + i, 0, named<std::decay_t<decltype(s)>>(bound::chainArgs[(size_t)i])); ++i; }(), ...); }, *ch); }
        const int blocks = (int)(6 * sr / 64), off = (int)(3.5 * sr / 64); double ss = 0, dd = 0, sr2 = 0, dr2 = 0; float l[64], r[64], L[64], R[64]; float* o[2] = {l, r}; int endR = -1, endG = -1;
        for (int b = 0; b < blocks; ++b) { const double t = b * 64 / sr;
            for (auto& d : bound::drives) { const float u = (float)(.5 + .45 * std::sin(t * (1.3 + .4 * d.bus))), x = d.exp ? d.from * std::pow(d.to / d.from, u) : d.from + (d.to - d.from) * u; e.setBus(d.bus, x); kb[(size_t)d.bus] = x; kt[(size_t)d.bus] = b; }
            for (auto& f : bound::fixed) { e.setBus(f.bus, f.value); kb[(size_t)f.bus] = f.value; } for (int k : {kBend, kWheel}) { const float x = (float)(.3 * std::sin(t * 2 + k)) + (k == kWheel ? .3f : 0); e.setBus(k, x); kb[(size_t)k] = x; }
            if (b == off && voice) { e.set((int64_t)b * 64, 11, "gate", 0); if (wrap) gt->set("gate", 0); else if (n.gate >= 0) vc->p[n.gate] = 0; }
            e.run(o, 2); h.block = b; memset(L, 0, sizeof L); memset(R, 0, sizeof R);
            if (voice) { if (!b) vc->init(sr, 1234, a, h); if (!vc->done()) vc->process(h, L, R, 64); if (!b) gt->init(sr, 1234, ga, h); if (wrap && !gt->done()) { gt->process(h, L, R, 64); } if (wrap ? gt->done() : vc->done()) { if (endG < 0) endG = b; } if (endR < 0 && e.liveSynths() == (int)std::tuple_size_v<bound::Chain>) endR = b; }
            std::apply([&](auto&... s) { int i = 0; ([&] { if (!b) s.init(sr, 1234, bound::chainArgs[(size_t)i], h); ++i; s.process(h, L, R, 64); }(), ...); }, *ch);
            for (int i = 0; i < 64; ++i) for (int q = 0; q < 2; ++q) { const double x = o[q][i], d = x - (q ? R[i] : L[i]); (b < off ? ss : sr2) += x * x; (b < off ? dd : dr2) += d * d; } }
        const double d1 = 10 * std::log10((dd + 1e-300) / (ss + 1e-300)), d2 = 10 * std::log10((dr2 + 1e-300) / (sr2 + 1e-300)); worst = std::max(worst, (int)std::max(d1, sr2 > 1e-9 ? d2 : -999));
        printf("%s %6.0f Hz key %d: note %.1f dB, after note-off %.1f dB, level %.3f / %.3f, voice ends at block %d in SuperCollider, %d here\n", defs[0].c_str(), sr, key, d1, d2, std::sqrt(ss / off / 128), std::sqrt(sr2 / (blocks - off) / 128), endR, endG); fflush(stdout); usleep(20000); }
    printf("worst difference: %d dB\n", worst); return worst > -80; }
