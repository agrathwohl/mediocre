#include "ScEngine.h"
#include "SC_CoreAudio.h"
#include "SC_HiddenWorld.h"
#include "SC_WorldOptions.h"
#include "SC_Prototypes.h"
#include "SC_GraphDef.h"
#include "SC_World.h"
#include "SC_SndBuf.h"
#include <cstring>
#include <cmath>
#include <mutex>
#include <atomic>
#include <thread>
#include <chrono>

#define BUFMASK(x) ((1 << (31 - CLZ(x))) - 1)
#include "clz.h"
int32 server_timeseed() { return 0x5eed; }
int64 oscTimeNow() { return 0; }
void initializeScheduler() {}
void UIUGens_Load(InterfaceTable*) {}
void UIUGens_Unload() {}
void DiskIO_Load(InterfaceTable*) {}   // no streaming from disk inside a plugin
void DiskIO_Unload() {}
void sc_SetDenormalFlags();
static const int64 kBase = int64(1) << 34;      // 4 s: well away from the "do it now" time tag

class PluginDriver : public SC_AudioDriver {
public:
    PluginDriver(World* w) : SC_AudioDriver(w) {}
    // SuperCollider signals its helper thread once on closing. If the thread is busy at that moment it misses the signal
    // and the close waits forever (seen in testing). So: keep signalling until the thread has really ended.
    ~PluginDriver() override {
        mRunThreadFlag = false;
        std::atomic<bool> ended{false};
        std::thread knock([&] { while (!ended) { mAudioSync.Signal(); std::this_thread::sleep_for(std::chrono::microseconds(200)); } });
        mThread.join(); ended = true; knock.join();
        mThread = SC_Thread([] {});   // the base class joins once more
    }
    bool DriverSetup(int* n, double* s) override { *n = mPreferredHardwareBufferFrameSize; *s = mPreferredSampleRate; return true; }
    bool DriverStart() override { return true; }
    bool DriverStop() override { return true; }
    // The clock is the sample count, so the same notes always give the same sound.
    void block(int64_t pos, double sr) {
        World* w = mWorld;
        auto tag = [&](int64_t p) { return kBase + (int64)std::llround((double)p / sr * 4294967296.0); };
        const int64 t0 = mOSCbuftime = tag(pos), t1 = tag(pos + w->mBufLength);
        mOSCincrement = t1 - t0;
        mFromEngine.Free(); mToEngine.Perform(); mOscPacketsToEngine.Perform();
        int64 st;
        while ((st = mScheduler.NextTime()) < t1) {
            float d = (float)((double)(st - t0) * mOSCtoSamples + 0.5); int o = (int)std::floor(d);
            w->mSampleOffset = std::min(std::max(o, 0), w->mBufLength - 1); w->mSubsampleOffset = d - std::floor(d);
            SC_ScheduledEvent e = mScheduler.Remove(); e.Perform();
        }
        w->mSampleOffset = 0; w->mSubsampleOffset = 0.f;
        World_Run(w); w->mBufCounter++;
        mAudioSync.Signal();
    }
};
SC_AudioDriver* SC_NewAudioDriver(World* w) { return new PluginDriver(w); }

static void nullReply(ReplyAddress*, char*, int) {}
static int quiet(const char*, va_list) { return 0; }
static std::mutex gBoot;

static void put32(std::vector<char>& b, uint32_t v) { for (int i = 3; i >= 0; --i) b.push_back((char)(v >> (8 * i))); }
static void putS(std::vector<char>& b, const char* s) { size_t n = strlen(s); b.insert(b.end(), s, s + n); do b.push_back(0); while (++n % 4); }
static void putF(std::vector<char>& b, float f) { uint32_t u; memcpy(&u, &f, 4); put32(b, u); }

ScEngine::ScEngine(double s, int seed) : sr(s) {
    std::lock_guard<std::mutex> l(gBoot);
    SetPrintFunc(quiet);
    WorldOptions o; o.mPreferredSampleRate = (uint32)sr; o.mBufLength = kBlock; o.mPreferredHardwareBufferFrameSize = kBlock;
    o.mNumInputBusChannels = 0; o.mNumOutputBusChannels = 2; o.mNumBuffers = 128; o.mMaxWireBufs = 512; o.mRealTimeMemorySize = 65536;
    o.mMaxNodes = 4096; o.mMaxGraphDefs = 128; o.mLoadGraphDefs = 0; o.mVerbosity = -2; o.mRealTime = true; o.mSharedMemoryID = 0;
    world = World_New(&o);
    for (uint32 i = 0; i < world->mNumRGens; ++i) world->mRGen[i].init(seed + i);
}
ScEngine::~ScEngine() { std::lock_guard<std::mutex> l(gBoot); if (world) World_Cleanup(world, false); }
std::vector<std::string> ScEngine::addDef(const void* d, int size) {
    std::vector<char> c((const char*)d, (const char*)d + size);
    std::vector<std::string> names;
    if (auto* g = GraphDef_Recv(world, c.data(), nullptr)) {
        for (uint32 i = 0; i < g->mNumParamSpecs; ++i) names.push_back((const char*)g->mParamSpecs[i].mName);
        GraphDef_Define(world, g);
    }
    return names;
}
void ScEngine::setSample(int n, const float* x, int frames, int ch, double s) {
    for (auto* b : { World_GetNRTBuf(world, n), World_GetBuf(world, n) }) {
        if (b == World_GetNRTBuf(world, n)) { b->data = (float*)zalloc((size_t)frames * ch, sizeof(float)); memcpy(b->data, x, sizeof(float) * frames * ch); }
        else b->data = World_GetNRTBuf(world, n)->data;
        b->channels = ch; b->frames = frames; b->samples = frames * ch; b->samplerate = s; b->sampledur = 1.0 / s;
        b->mask = BUFMASK(b->samples); b->mask1 = b->mask - 1; b->coord = 0; b->sndfile = nullptr;
    }
}
void ScEngine::setBus(int b, float v) { world->mControlBus[b] = v; world->mControlBusTouched[b] = world->mBufCounter; }
void ScEngine::send(int64_t at, const std::vector<char>& m) {
    std::vector<char> b; putS(b, "#bundle"); int64 t = kBase + (int64)std::llround((double)at / sr * 4294967296.0);
    put32(b, (uint32_t)(t >> 32)); put32(b, (uint32_t)t); put32(b, (uint32_t)m.size()); b.insert(b.end(), m.begin(), m.end());
    World_SendPacket(world, (int)b.size(), b.data(), nullReply);
}
void ScEngine::newGroup(int64_t at, int id, int target) { std::vector<char> m; putS(m, "/g_new"); putS(m, ",iii"); put32(m, id); put32(m, 1); put32(m, target); send(at, m); }
void ScEngine::synth(int64_t at, const char* def, int id, int target, const std::vector<Arg>& a) {
    std::vector<char> m; putS(m, "/s_new"); std::string t = ",siii"; for (size_t i = 0; i < a.size(); ++i) t += "sf"; putS(m, t.c_str());
    putS(m, def); put32(m, id); put32(m, 1); put32(m, target); for (auto& x : a) { putS(m, x.name); putF(m, x.v); } send(at, m);
}
void ScEngine::set(int64_t at, int id, const char* n, float v) { std::vector<char> m; putS(m, "/n_set"); putS(m, ",isf"); put32(m, id); putS(m, n); putF(m, v); send(at, m); }
void ScEngine::freeNode(int64_t at, int id) { std::vector<char> m; putS(m, "/n_free"); putS(m, ",i"); put32(m, id); send(at, m); }
int ScEngine::liveSynths() const { return (int)world->mNumGraphs; }
void ScEngine::run(float* const* out, int ch) {
    sc_SetDenormalFlags();
    static_cast<PluginDriver*>(world->hw->mAudioDriver)->block(pos, sr); pos += kBlock;
    for (int c = 0; c < ch; ++c) {
        if (c < world->mNumOutputs && world->mAudioBusTouched[c] == world->mBufCounter - 1) memcpy(out[c], world->mAudioBus + c * kBlock, sizeof(float) * kBlock);
        else memset(out[c], 0, sizeof(float) * kBlock);
    }
}
