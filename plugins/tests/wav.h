#pragma once
#include <cstdint>
#include <cstdio>
#include <fstream>
#include <iterator>
#include <string>
#include <vector>
struct Wav { std::vector<float> x; int channels = 0; float sr = 0; };                 // always given back as stereo
inline Wav readWav(const std::string& path) {
    std::ifstream f(path, std::ios::binary); std::vector<uint8_t> d{std::istreambuf_iterator<char>(f), {}}; Wav w; int bits = 0, fmt = 0;
    auto u = [&](size_t p, int n) { uint32_t v = 0; for (int i = 0; i < n; ++i) v |= (uint32_t)d[p + i] << (8 * i); return v; };
    for (size_t p = 12; p + 8 <= d.size();) { const uint32_t n = u(p + 4, 4); const std::string id(d.begin() + (long)p, d.begin() + (long)p + 4);
        if (id == "fmt ") { fmt = (int)u(p + 8, 2); w.channels = (int)u(p + 10, 2); w.sr = (float)u(p + 12, 4); bits = (int)u(p + 22, 2); }
        if (id == "data") { const int b = bits / 8; for (size_t q = p + 8; q + (size_t)b * w.channels <= p + 8 + n && q < d.size(); q += (size_t)b * w.channels) for (int c = 0; c < 2; ++c) { const size_t at = q + (size_t)b * (c % w.channels); float v;
            if (fmt == 3) { uint32_t r = u(at, 4); memcpy(&v, &r, 4); } else v = (float)((int32_t)(u(at, b) << (32 - bits)) / 2147483648.0); w.x.push_back(v); } }
        p += 8 + n + (n & 1); }
    w.channels = 2; if (w.x.empty()) printf("cannot read %s\n", path.c_str()); return w;
}
