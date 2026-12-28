// The few calls the browser needs to run one bound plugin. See worklet.js for the other side.
#include <vector>
#include "Engine.h"

namespace {
constexpr int kMax = 128;
std::unique_ptr<Engine> engine; Live live;
std::vector<std::vector<float>> audio(bound::zones.size()); std::vector<rt::Buf> bufs(bound::zones.size());
float io[6][kMax];   // in left, in right, side left, side right, out left, out right
}
// A page has nowhere to throw to: running out of memory stops the plugin.
extern "C" void* __cxa_allocate_exception(size_t) { __builtin_trap(); }
extern "C" void __cxa_throw(void*, void*, void*) { __builtin_trap(); }
// Newer libc++ versions call this one on a failed check and do not always bring it along
extern "C" [[noreturn, gnu::weak]] void stopOnFailedCheck(const char*, ...) __asm__("_ZNSt3__122__libcpp_verbose_abortEPKcz");
void stopOnFailedCheck(const char*, ...) { __builtin_trap(); }
#define OUT(name) extern "C" __attribute__((export_name(#name)))

OUT(zones) int zones() { return (int)bound::zones.size(); }
OUT(knobs) int knobs() { return (int)bound::knobs.size(); }
OUT(hasSide) int hasSide() { return bound::sidechain; }
// Room for one sample, interleaved. Write the audio there, then call start().
OUT(sample) float* sample(int zone, int frames, int channels, float rate) {
    auto& a = audio[(size_t)zone]; a.assign((size_t)(frames * channels), 0.f);
    bufs[(size_t)zone] = rt::Buf{ a.data(), frames, channels, rate }; return a.data();
}
OUT(start) void start(double sampleRate) { engine = std::make_unique<Engine>(sampleRate, bufs.data()); engine->live = &live; }
OUT(buffer) float* buffer(int i) { return io[i]; }
OUT(knob) void knob(int i, float v) { engine->setKnob(i, v); }
OUT(midi) void midi(int a, int b, int c) { engine->midi(0, (uint8_t)a, (uint8_t)b, (uint8_t)c); }
OUT(run) void run(int n, int input) { engine->process(input ? io[0] : nullptr, io[1], io[4], io[5], n, io[2], io[3]); }
OUT(rms) float rms() { return live.rms.load(); }
OUT(onset) float onset() { return live.onset.load(); }
OUT(morph) float morph() { return live.morph.load(); }
