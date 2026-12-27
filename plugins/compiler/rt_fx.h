// Based on SuperCollider (https://supercollider.github.io), Copyright James McCartney and the SuperCollider developers; rewritten here in 2026.
// Its behaviour follows SuperCollider's UGens, so this file is under GPL-3.0-or-later, not the MIT licence of package.json. See LICENSING.md.
// Effect blocks; included inside namespace rt from rt.h.
inline float fold2(float x, float b) {                           // reflect into -b..b
    if (x >= b) { x = b + b - x; if (x >= -b) return x; } else if (x < -b) { x = -b - b - x; if (x < b) return x; } else return x;
    if (b == 0) return 0; float r = 2 * b, z = x + b, c = z - 2 * r * std::floor(z / (2 * r)); return (c >= r ? 2 * r - c : c) - b; }
struct Reso { double y1, y2, a, b, c; float f, q;                // two-pole resonant lowpass
    static void co(double sr, float f, float q, double* t) { double w = f * (6.283185307179586 / sr), D = std::tan(w * mx(.001f, q) * .5), C = (1 - D) / (1 + D); t[1] = (1 + C) * std::cos(w); t[2] = -C; t[0] = (1 + C - t[1]) * .25; }
    void ctor(double sr, const float* in, float fr, float qq, float* o) { f = fr; q = qq; double t[3]; co(sr, f, q, t); a = t[0]; b = t[1]; c = t[2]; y1 = zap(a * in[0]); y2 = 0; o[0] = (float)y1; }
    void next(double sr, const float* in, float fr, float qq, float* o) { double t[3] = {a, b, c}, da = 0, db = 0, dc = 0, A = a, B = b, C = c, u = y1, w = y2;
        if (fr != f || qq != q) { f = fr; q = qq; co(sr, f, q, t); da = (t[0] - a) / 21; db = (t[1] - b) / 21; dc = (t[2] - c) / 21; }
        for (int i = 0; i < N; ++i) { double s = A * in[i] + B * u + C * w; o[i] = (float)(s + 2 * u + w); w = u; u = s; if (i % 3 == 2) { A += da; B += db; C += dc; } }
        y1 = zap(u); y2 = zap(w); a = t[0]; b = t[1]; c = t[2]; } };
struct AmpK { float e, up, dn; void ctor(double kr, const float* in, float at, float rl, float* o) { up = at == 0 ? 0.f : (float)std::exp(std::log(.1) / (at * kr)); dn = rl == 0 ? 0.f : (float)std::exp(std::log(.1) / (rl * kr)); *o = e = std::fabs(in[0]); }
    void next(const float* in, float* o) { float p = e; for (int i = 0; i < N; ++i) { float v = std::fabs(in[i]); p = v + (p - v) * (v < p ? dn : up); } *o = e = p; } };
struct Limit { std::vector<float> m; int n, pos, seg; float lv, sl, pm, cm;       // look-ahead limiter: two segments of delay
    void ctor(double sr, const float* in, float top, float t, float* o) { n = (int)std::ceil((double)t * sr); m.assign(3 * n, 0.f); pos = seg = 0; lv = 1; sl = pm = cm = 0; next(in, top, o, 1); }
    void next(const float* in, float top, float* o, int c = N) { for (int i = 0; i < c;) { int k = c - i < n - pos ? c - i : n - pos; float *w = &m[(size_t)(seg % 3) * n + pos]; const float* r = &m[(size_t)((seg + 1) % 3) * n + pos];
        for (int j = 0; j < k; ++j, ++i) { float v = in[i]; o[i] = lv * r[j]; w[j] = v; lv += sl; v = std::fabs(v); if (v > cm) cm = v; }
        pos += k; if (pos >= n) { pos = 0; ++seg; if (seg >= 6) seg -= 3; float p = mx(pm, cm); pm = cm; cm = 0; sl = ((p > top ? top / p : 1.f) - lv) * (1.f / n); } } } };
struct Fade { float p, l, a, b; void ctor(const float* x, const float* y, float ps, float lv, float* o) { p = ps; l = lv; int i = Pan::ix(ps); a = lv * tab.s[2048 - i]; b = lv * tab.s[i]; o[0] = x[0] * a + y[0] * b; }
    void next(const float* x, const float* y, float ps, float lv, float* o) { float da = 0, db = 0, na = a, nb = b;
        if (ps != p || lv != l) { p = ps; l = lv; int i = Pan::ix(ps); na = lv * tab.s[2048 - i]; nb = lv * tab.s[i]; da = (na - a) * (1.f / N); db = (nb - b) * (1.f / N); }
        for (int i = 0; i < N; ++i) o[i] = x[i] * (a + da * (float)i) + y[i] * (b + db * (float)i); a = na; b = nb; } };
struct AllpassH : Line_ { float ds, dt, dc, g; bool primed; static float fb(float t, float d) { return t == 0 || d == 0 ? 0.f : std::copysign((float)std::exp(std::log(.001) * t / std::fabs(d)), d); }
    void ctor(double sr, float mxt, float t, float d, float* o) { size(sr, mxt); dt = t; dc = d; ds = Delay<4>::cl(sr, t, mask + 1); g = fb(t, d); primed = false; *o = 0; }
    void next(double sr, const float* in, float t, float d, float* o) { float s = 0, h = 0; if (t != dt || d != dc) { s = (Delay<4>::cl(sr, t, mask + 1) - ds) * (1.f / N); h = (fb(t, d) - g) * (1.f / N); dt = t; dc = d; } float* q = m.data();
        for (int i = 0; i < N; ++i) { ds += s; g += h; int k = (int)ds; uint32_t r = w - k; float v = hermite(ds - k, q[(r + 1) & mask], q[r & mask], q[(r - 1) & mask], q[(r - 2) & mask]);
            float z = in[i] + g * v; q[w & mask] = z; o[i] = !primed && (int)(w + 1) < k ? 0.f : v - g * z; ++w; }   // silent until the first echo is due
        if (w > (uint32_t)mask) primed = true; } };
struct Verb { std::vector<float> m; struct Cell { int at, n, i; float a, b; } c[24];   // Schroeder-Moorer: 8 combs and 4 allpasses a side
    void ctor(const float* x, const float* y, float mix, float room, float damp, float* o, float* q) { static const int len[12] = {1617, 1557, 1491, 1422, 1277, 1116, 1188, 1356, 556, 441, 341, 225}; int t = 0;
        for (int k = 0; k < 24; ++k) { int n = len[k % 12] + (k >= 12 ? 23 : 0); c[k] = {t, n, 0, 0, 0}; t += n; } m.assign(t, 0.f); next(x, y, mix, room, damp, o, q, 1); }
    void next(const float* x, const float* y, float mix, float room, float damp, float* o, float* q, int n = N) { mix = clip(mix, 0, 1); float fb = .7f + .28f * clip(room, 0, 1), d = .4f * clip(damp, 0, 1), e = 1 - d;
        for (int s = 0; s < 2; ++s) { const float* dry = s ? y : x; float* out = s ? qtmp : otmp; Cell* z = c + 12 * s; float sum[N] = {};
            for (int k = 0; k < 8; ++k) { Cell& u = z[k]; float *b = &m[u.at], A = u.a, B = u.b; int i = u.i; for (int j = 0; j < n; ++j) { if (++i == u.n) i = 0; float t = b[i]; B = e * A + d * B; b[i] = .015f * (x[j] + y[j]) + fb * B; A = t; sum[j] += t; } u.a = A; u.b = B; u.i = i; }
            for (int k = 8; k < 12; ++k) { Cell& u = z[k]; float *b = &m[u.at], A = u.a; int i = u.i; for (int j = 0; j < n; ++j) { if (++i == u.n) i = 0; float t = b[i]; b[i] = .5f * A + sum[j]; A = t; sum[j] = t - sum[j]; } u.a = A; u.i = i; }
            for (int j = 0; j < n; ++j) out[j] = (1 - mix) * dry[j] + mix * sum[j]; }
        memcpy(o, otmp, sizeof(float) * n); memcpy(q, qtmp, sizeof(float) * n); }
    float otmp[N], qtmp[N]; };
struct Shift : Line_ { struct Head { float d, s, r, g; } h[4]; float sl; int c, st, fr;   // four overlapping triangular windows
    void ctor(double sr, const float* in, float win, float* o) { win = mx(win, 3.f / (float)sr); int z = 1, n = (int)std::ceil(win * sr * 3 + 3) + N; while (z < n) z <<= 1; m.assign(z, 0.f); mask = z - 1; w = 0; m[0] = in[0]; o[0] = 0;
        fr = ((int)(win * sr) + 2) & ~3; sl = 2.f / fr; st = 3; c = fr >> 2; h[0] = {2, 1, .5f, -sl}; h[1] = {2, 1, 1, -sl}; h[2] = {2, 1, .5f, sl}; h[3] = {2, 1, 0, sl}; }
    void next(Ctx& x, const float* in, float win, float ratio, float pd, float td, float* o) { float* q = m.data(); td = clip(td, 0, win) * (float)x.sr;
        for (int i = 0; i < N; ++i) { if (c <= 0) { c = fr >> 2; st = (st + 1) & 3; float p = ratio; if (pd != 0) p += pd * x.bi(); p = clip(p, 0, 4) - 1; float a = (p < 0 ? 2.f : fr * p + 2.f) + td * x.uni(); h[st] = {a, -p, 0, sl}; h[(st + 2) & 3].g = -sl; }
            --c; w = (w + 1) & mask; float v = 0; for (auto& e : h) { e.d += e.s; int k = (int)e.d; float f = e.d - k, a = q[(w - k) & mask], b = q[(w - k - 1) & mask]; v += (a + f * (b - a)) * e.r; e.r += e.g; } q[w] = in[i]; o[i] = v * .5f; } } };
template <int C> struct Local { float b[C][N]; bool full = false; void read(const float* d, float* const* o, int n) { for (int c = 0; c < C; ++c) if (full) memcpy(o[c], b[c], sizeof(float) * n); else for (int i = 0; i < n; ++i) o[c][i] = d[c]; full = false; }
    void write(const float* const* in) { for (int c = 0; c < C; ++c) memcpy(b[c], in[c], sizeof(float) * N); full = true; } };
