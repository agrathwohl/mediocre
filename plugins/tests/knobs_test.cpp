// How much every knob changes the sound, from one end to the other: short bursts and a held chord go into an effect, a held chord and short notes
// into an instrument. The
// level in 6 bands is compared every 50 ms, so that echoes and hits count too. Prints one line for each knob: id, dB.
#include "Engine.h"
#include "wav.h"
#include <cstdio>
static std::vector<Wav> wavs; static std::vector<rt::Buf> bufs;
struct Heard { std::vector<double> level; };
static double inside = 0, outside = 0;           // energy in and out
static Heard hear(int knob, float u, int other = -1, float w = 0) {
    auto e = std::make_unique<Engine>(48000., bufs.data()); const int n = 64; float a[n], b[n], l[n], r[n], k[n]; uint32_t s = 9; Heard h; double low[6] = {}, sum[6] = {};
    if (other >= 0) { auto& q = bound::knobs[(size_t)other]; e->setKnob(other, q.lo + (q.hi - q.lo) * w); }
    if (knob >= 0) { auto& q = bound::knobs[(size_t)knob]; e->setKnob(knob, q.lo + (q.hi - q.lo) * u); }
    const double c[6] = {.01, .03, .1, .25, .55, 1}; int seen = 0;
    for (int t = 0; t < 48000 * 14 / n; ++t) {
        for (int i = 0; i < n; ++i) {
            const double x = (t * n + i) / 48000., hit = std::fmod(x, .75), on = std::fmod(x, 6) < 4.5 ? 1 : 0; s = s * 1664525u + 1013904223u;
            a[i] = b[i] = (float)(on * (.25 * (int32_t)s / 2147483648. * std::exp(-hit * 30) + .3 * std::sin(6.2831853 * 60 * x) * std::exp(-hit * 12) + .05 * (std::sin(6.2831853 * 220 * x) + std::sin(6.2831853 * 554 * x) + std::sin(6.2831853 * 1760 * x))));
            k[i] = knob < 0 ? 0 : (float)(.7 * std::sin(6.2831853 * 50 * x) * std::exp(-std::fmod(x, .9) * 14));   // hits on the sidechain
        }
        if (!bound::setup.fx) {                // a chord held for 9 seconds, because some sounds change slowly, then short notes
            const double x = t * n / 48000., was = x - n / 48000.; auto at = [&](double when) { return was < when && x >= when; };
            for (uint8_t key : {48, 55, 63}) { if (at(.1)) e->midi(0, 0x90, key, 90); if (at(9)) e->midi(0, 0x80, key, 0); }
            for (int i = 0; i < 6; ++i) { if (at(11 + i * .5)) e->midi(0, 0x90, (uint8_t)(43 + i * 5), (uint8_t)(50 + i * 14)); if (at(11.3 + i * .5)) e->midi(0, 0x80, (uint8_t)(43 + i * 5), 0); }
        }
        e->transport(true, t * n / 24000., 1 / 24000., 4); for (int i = 0; i < n; ++i) inside += a[i] * a[i] + b[i] * b[i];
        e->process(a, b, l, r, n, k, k); for (int i = 0; i < n; ++i) outside += l[i] * l[i] + r[i] * r[i];
        for (int i = 0; i < n; ++i) {
            double was = 0; for (int j = 0; j < 6; ++j) { low[j] += c[j] * (l[i] - low[j]); const double y = low[j] - was; was = low[j]; sum[j] += y * y; }
            if (++seen == 2400) { seen = 0; for (double& v : sum) { if (t > 48000 * 2 / n) h.level.push_back(std::max(-70., 10 * std::log10(v / 2400 + 1e-12))); v = 0; } }
        }
    }
    return h;
}
int main(int, char** v) {                 // v[1]: the plugin's folder
    for (auto& z : bound::zones) wavs.push_back(readWav(std::string(v[1]) + "/build/" + z.file));
    for (auto& w : wavs) bufs.push_back({w.x.data(), (int)w.x.size() / 2, 2, w.sr});
    bufs.resize(std::max<size_t>(bufs.size(), 8));
    hear(-1, 0); if (bound::setup.fx) printf("= %.2f\n", 10 * std::log10(outside / inside));     // how much louder an effect comes out than it went in, with its knobs at the start values
    const auto turn = [](int k, int other, float w) {
        const auto a = hear(k, 0, other, w), b = hear(k, 1, other, w); double d = 0; int m = 0;
        for (size_t i = 0; i < a.level.size(); ++i) if (std::max(a.level[i], b.level[i]) > -60) { d += std::fabs(a.level[i] - b.level[i]); ++m; }
        return m ? d / m : 0.;
    };
    const int count = (int)bound::knobs.size();
    for (int k = 0; k < count; ++k) {      // a knob that does nothing at the start values may still work when another one is turned
        double d = turn(k, -1, 0); for (int o = 0; o < count && d < .05; ++o) if (o != k) for (float w : {1.f, 0.f}) d = std::max(d, turn(k, o, w));
        printf("%s %.2f\n", bound::knobs[(size_t)k].id, d);
    }
}
