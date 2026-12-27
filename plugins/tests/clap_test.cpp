// Opens finished .clap files as a host does and counts every malloc/free on the audio thread while notes, bends and knobs change.
// g++ -std=c++20 -O2 -I <clap>/include tests/clap_test.cpp -ldl -o clap_test && ./clap_test "The Thousand.clap" ...
#include <clap/clap.h>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <dlfcn.h>
#include <random>
#include <string>
#include <thread>
#include <vector>
extern "C" void* __libc_malloc(size_t); extern "C" void __libc_free(void*); extern "C" void* __libc_calloc(size_t, size_t); extern "C" void* __libc_realloc(void*, size_t);
static thread_local bool watch = false; static std::atomic<int> caught{ 0 };
extern "C" void* malloc(size_t n) { if (watch) ++caught; return __libc_malloc(n); }
extern "C" void free(void* p) { if (watch && p) ++caught; __libc_free(p); }
extern "C" void* calloc(size_t a, size_t b) { if (watch) ++caught; return __libc_calloc(a, b); }
extern "C" void* realloc(void* p, size_t n) { if (watch) ++caught; return __libc_realloc(p, n); }

struct Events { std::vector<std::vector<char>> e; clap_input_events in{ this, [](const clap_input_events* l) { return (uint32_t)((Events*)l->ctx)->e.size(); }, [](const clap_input_events* l, uint32_t i) { return (const clap_event_header*)((Events*)l->ctx)->e[i].data(); } };
    template <class T> void add(const T& t) { e.emplace_back((const char*)&t, (const char*)&t + sizeof t); } };
template <class T> static T event(uint32_t time, uint16_t type) { T t{}; t.header = { sizeof t, time, CLAP_CORE_EVENT_SPACE_ID, type, 0 }; return t; }
static const clap_host host{ CLAP_VERSION_INIT, nullptr, "clap_test", "mediocre", "", "1", [](const clap_host*, const char*) -> const void* { return nullptr; }, [](const clap_host*) {}, [](const clap_host*) {}, [](const clap_host*) {} };

static int test(const char* file) {
    void* lib = dlopen(file, RTLD_NOW | RTLD_LOCAL); if (!lib) { printf("NOT LOADED %s\n", dlerror()); return 1; }
    auto* entry = (const clap_plugin_entry*)dlsym(lib, "clap_entry"); entry->init(file); auto* f = (const clap_plugin_factory*)entry->get_factory(CLAP_PLUGIN_FACTORY_ID); auto* d = f->get_plugin_descriptor(f, 0);
    auto* p = f->create_plugin(f, &host, d->id); if (!p || !p->init(p)) return 1;
    auto* par = (const clap_plugin_params*)p->get_extension(p, CLAP_EXT_PARAMS); auto* ports = (const clap_plugin_audio_ports*)p->get_extension(p, CLAP_EXT_AUDIO_PORTS); auto* notes = (const clap_plugin_note_ports*)p->get_extension(p, CLAP_EXT_NOTE_PORTS);
    std::vector<clap_param_info> info(par->count(p)); for (size_t i = 0; i < info.size(); ++i) par->get_info(p, (uint32_t)i, &info[i]);
    const bool in = ports->count(p, true) > 0, keys = notes && notes->count(p, true) > 0; int bad = 0; const int start = caught.load(); double peak = 0, tail = 0, speed = 0;
    for (double sr : { 44100., 48000., 96000. }) {
        p->activate(p, sr, 1, 1024);
        std::thread audio([&] {
            std::mt19937 r(7); std::vector<float> a(1024), b(1024), c(1024), e(1024); float *I[2]{ a.data(), b.data() }, *O[2]{ c.data(), e.data() }; clap_audio_buffer bi{ I, nullptr, 2, 0, 0 }, bo{ O, nullptr, 2, 0, 0 };
            p->start_processing(p); int64_t pos = 0; const int64_t play = (int64_t)(sr * 12), all = (int64_t)(sr * 40); std::vector<int> down; double busy = 0, last = 0;
            while (pos < all) {
                const uint32_t n = 1 + r() % 1024; Events ev;
                if (pos < play) {
                    if (keys && r() % 6 == 0) { auto x = event<clap_event_note>(r() % n, CLAP_EVENT_NOTE_ON); x.note_id = -1; x.key = (int16_t)(24 + r() % 48); x.velocity = .2 + .8 * (r() % 100) / 100.; down.push_back(x.key); ev.add(x); }
                    else if (!down.empty() && r() % 7 == 0) { auto x = event<clap_event_note>(r() % n, CLAP_EVENT_NOTE_OFF); x.note_id = -1; x.key = (int16_t)down.back(); down.pop_back(); ev.add(x); }
                    if (keys && r() % 5 == 0) { auto x = event<clap_event_midi>(n - 1, CLAP_EVENT_MIDI); x.data[0] = 0xE0; x.data[1] = r() % 128; x.data[2] = r() % 128; ev.add(x); }
                    if (!info.empty() && r() % 3 == 0) { auto& q = info[r() % info.size()]; auto x = event<clap_event_param_value>(n - 1, CLAP_EVENT_PARAM_VALUE); x.param_id = q.id; x.cookie = q.cookie; x.note_id = -1; x.port_index = x.channel = x.key = -1; x.value = q.min_value + (q.max_value - q.min_value) * (r() % 1000) / 999.; ev.add(x); }
                } else while (!down.empty()) { auto x = event<clap_event_note>(0, CLAP_EVENT_NOTE_OFF); x.note_id = -1; x.key = (int16_t)down.back(); down.pop_back(); ev.add(x); }
                for (uint32_t i = 0; i < n; ++i) a[i] = b[i] = in && pos + i < play ? .3f * std::sin((float)((pos + i) % (int64_t)sr) * 6.2831853f * 110.f / (float)sr) * ((pos + i) % (int64_t)(sr / 2) < sr / 8) : 0.f;
                clap_event_transport t{}; t.header = { sizeof t, 0, CLAP_CORE_EVENT_SPACE_ID, CLAP_EVENT_TRANSPORT, 0 }; t.flags = CLAP_TRANSPORT_HAS_TEMPO | CLAP_TRANSPORT_HAS_BEATS_TIMELINE | CLAP_TRANSPORT_HAS_TIME_SIGNATURE | (pos < play ? CLAP_TRANSPORT_IS_PLAYING : 0); t.tempo = 120; t.song_pos_beats = (clap_beattime)((double)pos / sr * 2 * CLAP_BEATTIME_FACTOR); t.tsig_num = t.tsig_denom = 4;
                clap_output_events oe{ nullptr, [](const clap_output_events*, const clap_event_header*) { return true; } }; clap_process pr{ pos, n, &t, &bi, &bo, in ? 1u : 0u, 1, &ev.in, &oe };
                const auto t0 = std::chrono::steady_clock::now(); watch = true; p->process(p, &pr); watch = false; busy += std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
                for (uint32_t i = 0; i < n; ++i) for (int k = 0; k < 2; ++k) { if (!std::isfinite(O[k][i])) bad = 1; peak = std::max(peak, (double)std::abs(O[k][i])); if (pos + i > (int64_t)(sr * 38)) last = std::max(last, (double)std::abs(O[k][i])); }
                pos += n;
            }
            p->stop_processing(p); tail = std::max(tail, last); speed = 40 / busy;
        });
        audio.join(); p->deactivate(p);
    }
    p->destroy(p); const int n = caught.load() - start;
    printf("%s %-18s %zu knobs, %s%s | %d allocations on the audio thread | peak %.2f | level 26 s after the last note %.6f | %.0fx real time\n", bad || n ? "FAIL" : "ok  ", d->name, info.size(), keys ? "notes " : "", in ? "audio in" : "", n, peak, tail, speed); fflush(stdout);
    return bad || n;
}
int main(int n, char** a) {
    watch = true; void* volatile check = malloc(9); watch = false; free(check); if (caught.exchange(0) != 1) { puts("the counter does not work"); return 1; }
    int bad = 0; for (int i = 1; i < n; ++i) bad += test(a[i]); return bad;
}
