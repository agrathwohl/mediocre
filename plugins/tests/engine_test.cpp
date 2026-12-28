// Checks one bound plugin with no host around it: memory use while playing, note-off, stealing, block sizes, rates, threads.
#include <cstdlib>
#include <thread>
#include "Engine.h"
#include "wav.h"
static thread_local bool armed = false; static std::atomic<long> caught{0};
extern "C" { void* __libc_malloc(size_t); void* __libc_realloc(void*, size_t); void* __libc_calloc(size_t, size_t); void __libc_free(void*); void* __libc_memalign(size_t, size_t);
void* malloc(size_t n) { if (armed) ++caught; return __libc_malloc(n); } void* realloc(void* p, size_t n) { if (armed) ++caught; return __libc_realloc(p, n); }
void* calloc(size_t a, size_t b) { if (armed) ++caught; return __libc_calloc(a, b); } void free(void* p) { if (armed && p) ++caught; __libc_free(p); }
void* aligned_alloc(size_t a, size_t n) { if (armed) ++caught; return __libc_memalign(a, n); } }
static std::vector<Wav> wavs; static std::vector<rt::Buf> bufs; static int bad = 0;
static void check(bool ok, const char* what) { printf("  %s  %s\n", ok ? "ok  " : "FAIL", what); bad += !ok; }
struct Rng { uint32_t s; uint32_t operator()() { s ^= s << 13; s ^= s >> 17; s ^= s << 5; return s; } float f() { return (float)((*this)() >> 8) / 16777216.f; } };
struct Run { std::vector<float> l, r; };
static void toneIn(std::vector<float>& a, std::vector<float>& b, int64_t t, int n, double sr) { for (int i = 0; i < n; ++i) { double x = (double)(t + i) / sr; a[(size_t)i] = (float)(.3 * std::sin(x * 6.2832 * 220) + (std::fmod(x, .5) < .08 ? .5 * std::sin(x * 6.2832 * 55) : 0)); b[(size_t)i] = a[(size_t)i] * .9f; } }
// the same busy performance every time, cut into blocks of the given size
static Run play(double sr, int block, double secs, uint32_t seed, bool wild, unsigned* cuts = nullptr) {
    auto e = std::make_unique<Engine>(sr, bufs.data()); Live live; e->live = &live; Run out; const int64_t total = (int64_t)(sr * secs); out.l.resize((size_t)total); out.r = out.l;
    struct Ev { int64_t t; uint8_t a, b, c; }; std::vector<Ev> evs; Rng g{seed};
    for (int64_t t = 0; t < total; t += 1 + g() % (uint32_t)(sr * (wild ? .02 : .15))) { const uint8_t k = (uint8_t)(36 + g() % 40); const int w = (int)(g() % 20);
        if (w < 10) evs.push_back({t, 0x90, k, (uint8_t)(1 + g() % 127)}); else if (w < 16) evs.push_back({t, 0x80, k, 0}); else if (w == 16) evs.push_back({t, 0xe0, (uint8_t)(g() % 128), (uint8_t)(g() % 128)});
        else if (w == 17) evs.push_back({t, 0xb0, 1, (uint8_t)(g() % 128)}); else if (w == 18) evs.push_back({t, 0xb0, 64, (uint8_t)(g() % 2 ? 127 : 0)}); else evs.push_back({t, 0xd0, (uint8_t)(g() % 128), 0}); }
    std::vector<float> a((size_t)block), b((size_t)block); size_t at = 0; armed = true;
    for (int64_t t = 0; t < total; t += block) { const int n = (int)std::min<int64_t>(block, total - t); while (at < evs.size() && evs[at].t < t + n) { e->midi((int)(evs[at].t - t), evs[at].a, evs[at].b, evs[at].c); ++at; }
        if (wild) for (size_t k = 0; k < bound::knobs.size(); ++k) e->setKnob((int)k, bound::knobs[k].lo + (bound::knobs[k].hi - bound::knobs[k].lo) * g.f());
        toneIn(a, b, t, n, sr); e->transport(true, (double)t / sr * 2, 2 / sr, 4); e->process(a.data(), b.data(), out.l.data() + t, out.r.data() + t, n); }
    armed = false; if (cuts) *cuts = e->cuts(); return out;
}
static double rmsOf(const std::vector<float>& x, size_t a, size_t b) { double s = 0; b = std::min(b, x.size()); for (size_t i = a; i < b; ++i) s += x[i] * x[i]; return std::sqrt(s / (double)(b - a)); }
int main(int, char** v) {
    const std::string dir = v[1]; for (auto& z : bound::zones) wavs.push_back(readWav(dir + "/build/" + z.file)); for (auto& w : wavs) bufs.push_back({w.x.data(), (int)w.x.size() / 2, 2, w.sr}); bufs.push_back({});
    printf("%s (%zu KB)\n", bound::setup.name, sizeof(Engine) / 1024); char t[200]; const double sr = 48000; { armed = true; auto e = std::make_unique<Engine>(sr, bufs.data()); armed = false; check(caught > 0, "the memory trap sees the allocations of a new engine"); } const bool voices = !std::is_same_v<bound::Voice, NoSynth>;
    for (double r : {44100., 48000., 88200., 96000., 192000.}) { caught = 0; unsigned cuts = 0; auto o = play(r, 97, r > 100000 ? 5 : 20, 77, true, &cuts); double pk = 0; bool fin = true; for (auto* c : {&o.l, &o.r}) for (float x : *c) { fin &= std::isfinite(x); pk = std::max(pk, (double)std::fabs(x)); }
        snprintf(t, sizeof t, "%6.0f Hz, notes and knobs at random: %ld allocations, peak %.2f, %u voices cut", r, caught.load(), pk, cuts); check(!caught && fin && pk < 60, t); }
    { auto a = play(sr, 64, 6, 5, false); bool same = true; for (int b : {1, 17, 100, 512, 4096}) { auto o = play(sr, b, 6, 5, false); same &= o.l == a.l && o.r == a.r; } check(same, "same samples out for blocks of 1, 17, 64, 100, 512 and 4096"); }
    { auto a = play(sr, 128, 4, 9, false); std::atomic<int> diff{0}; std::vector<std::thread> th; for (int i = 0; i < 8; ++i) th.emplace_back([&] { auto o = play(sr, 128, 4, 9, false); diff += o.l != a.l || o.r != a.r; }); for (auto& x : th) x.join(); check(!diff, "8 copies in 8 threads give the same samples as one"); }
    if (bound::setup.fx) {
        auto run = [&](bool hits) { auto e = std::make_unique<Engine>(sr, bufs.data()); std::vector<float> a(480), b(480), l(480), r(480), k(480); double s = 0; for (int t = 0; t < 200; ++t) { toneIn(a, b, t * 480, 480, sr); for (int i = 0; i < 480; ++i) k[(size_t)i] = hits ? .7f * (float)std::sin((t * 480 + i) * .0065) : 0; e->process(a.data(), b.data(), l.data(), r.data(), 480, k.data(), k.data()); s += rmsOf(l, 0, 480) + rmsOf(r, 0, 480); } return s / 400; };
        const double off = run(false), on = run(true); snprintf(t, sizeof t, "sound goes through: level %.3f, and %.3f with a loud sidechain", off, on); check(off > 1e-3 && (!bound::sidechain || std::fabs(on - off) > .01 * off), t);
    }
    if (voices && !bound::setup.fx) {
        auto e = std::make_unique<Engine>(sr, bufs.data()); std::vector<float> l(48000 * 12), r = l; auto go = [&](int n) { std::vector<float> q((size_t)n), w((size_t)n); e->process(nullptr, nullptr, q.data(), w.data(), n); return rmsOf(q, 0, (size_t)n); };
        e->midi(0, 0x90, 48, 100); go(48000); const double on = go(24000); const int h1 = e->held(); e->midi(0, 0x80, 48, 0); go(4800); const int h2 = e->held(); double end = -1; for (int i = 0; i < 200 && end < 0; ++i) { go(4800); if (!e->sounding()) end = (i + 2) * .1; }
        for (double q = 0; q < bound::tail; q += .1) go(4800);   // let the room ring out
        const double off = go(4800); snprintf(t, sizeof t, "note-off: %d held then %d, level %.3f then %.1e, voice free after %.1f s", h1, h2, on, off, end); if (!h1) snprintf(t, sizeof t, "a short sound: it ends by itself before note-off, then level %.1e", off); check(h2 == 0 && end > 0 && off < 1e-4, t);
        e->midi(0, 0xb0, 64, 127); e->midi(0, 0x90, 50, 90); go(4800); e->midi(0, 0x80, 50, 0); go(4800); const int p1 = e->held(); e->midi(0, 0xb0, 64, 0); go(4800); check(p1 == 1 && e->held() == 0, "the pedal holds a released key, and lets go when it comes up");
        for (int i = 0; i < 100; ++i) go(4800);
        int most = 0, all = 0; for (int i = 0; i < 60; ++i) { e->midi(0, 0x90, (uint8_t)(30 + i), 100); go(200); most = std::max(most, e->held()); all = std::max(all, e->sounding()); }
        const unsigned c = e->cuts(); for (int i = 0; i < 60; ++i) e->midi(0, 0x80, (uint8_t)(30 + i), 0); double lim = 0; while (e->sounding() && lim < 20) { go(4800); lim += .1; }
        snprintf(t, sizeof t, "60 keys down at once: at most %d held and %d sounding, %u cut, all silent %.1f s after the last note-off", most, all, c, lim); check(most <= bound::setup.voices && all <= bound::setup.voices + 8 && c > 0 && lim < 20, t);
        // a cut voice must fade, not click: the largest step between samples may not grow when tails are cut
        auto step = [&](int gap) { auto f = std::make_unique<Engine>(sr, bufs.data()); double m = 0; float last = 0; std::vector<float> q(64), w(64); for (int i = 0; i < 6000; ++i) { if (i % gap == 0) { f->midi(0, 0x80, 45, 0); f->midi(0, 0x90, 45, 60); } f->process(nullptr, nullptr, q.data(), w.data(), 64); for (float x : q) { m = std::max(m, (double)std::fabs(x - last)); last = x; } } return std::pair{m, f->cuts()}; };
        auto calm = step(200), fast = step(12); snprintf(t, sizeof t, "largest step between samples: %.4f with no cuts, %.4f with %u cuts", calm.first, fast.first, fast.second); check(fast.second > 0 && fast.first < calm.first * (bound::setup.voices + 8), t);
    }
    { auto e = std::make_unique<Engine>(sr, bufs.data()); std::vector<float> q(512), w(512); for (int i = 0; voices && i < 8; ++i) e->midi(0, 0x90, (uint8_t)(40 + i * 3), 90); timespec a, b; clock_gettime(CLOCK_THREAD_CPUTIME_ID, &a); for (int i = 0; i < 938; ++i) e->process(q.data(), w.data(), q.data(), w.data(), 512); clock_gettime(CLOCK_THREAD_CPUTIME_ID, &b);
      printf("  speed: %.0f times real time%s\n", 10.005 / ((double)(b.tv_sec - a.tv_sec) + (double)(b.tv_nsec - a.tv_nsec) * 1e-9), voices ? " with 8 notes" : ""); }
    return bad != 0;
}
