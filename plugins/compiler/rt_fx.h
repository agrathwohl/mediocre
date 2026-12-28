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
    void next(const float* x, const float* y, float mix, float room, float damp, float* o, float* q, int n = N, int sides = 2) { mix = clip(mix, 0, 1); float fb = .7f + .28f * clip(room, 0, 1), d = .4f * clip(damp, 0, 1), e = 1 - d;
        for (int s = 0; s < sides; ++s) { const float* dry = s ? y : x; float* out = s ? qtmp : otmp; Cell* z = c + 12 * s; float sum[N] = {};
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
// ---- two-pole sections: s = p in + b1 y1 + b2 y2, out = a0 s + a1 y1 + a2 y2 + d in; the seven numbers move in 21 steps over an audio block ----
template <void (*C)(double, float, float, float, double*), int M> struct Two { double y1, y2, c[7]; float f, g, h;     // M: at a control step the new numbers count 0 at once, 1 from the next step on
    template <class A> void ctor(Ctx& x, double sr, A in, float a, float b, float e, float* o) { y1 = y2 = 0; f = a; g = b; h = e; C(sr, a, b, e, c); double t[7]; memcpy(t, c, sizeof t);
        if (M) { c[4] = c[5] = 0; if (M == 2) c[1] = c[3] = 0; } next(x, sr, at(in, 0), a, b, e, o, 1); memcpy(c, t, sizeof t); }
    template <class A> void next(Ctx&, double sr, A in, float a, float b, float e, float* o, int n) { double t[7], d[7] = {}; const bool go = a != f || b != g || e != h;
        if (go) { f = a; g = b; h = e; C(sr, a, b, e, t); if (n > 1) for (int k = 0; k < 7; ++k) d[k] = (t[k] - c[k]) * (1.0 / 21); else if (!M) memcpy(c, t, sizeof t); }
        double u = y1, w = y2, z[7]; memcpy(z, c, sizeof z);
        for (int i = 0; i < n; ++i) { double v = at(in, i), s = z[0] * v + z[4] * u + z[5] * w; o[i] = (float)(z[1] * s + z[2] * u + z[3] * w + z[6] * v); w = u; u = s; if (go && i % 3 == 2) for (int k = 0; k < 7; ++k) z[k] += d[k]; }
        y1 = zap(u); y2 = zap(w); if (go) memcpy(c, t, sizeof t); } };
inline void put(double* t, double p, double a0, double a1, double a2, double b1, double b2, double d = 0) { t[0] = p; t[1] = a0; t[2] = a1; t[3] = a2; t[4] = b1; t[5] = b2; t[6] = d; }
inline double decayc(double sr, float t) { return t == 0.f ? 0.0 : std::exp(std::log(.001) / (t * sr)); }
inline void ring(double w, double R, double& b1, double& b2) { b1 = 2 * R * (2 * R * std::cos(w)) / (1 + R * R); b2 = -R * R; }
inline void resonzc(double sr, float f, float q, float, double* t) { double w = f * (6.283185307179586 / sr), R = 1 - w * q * .5, b, c; ring(w, R, b, c); double a = (1 - R * R) * .5; put(t, 1, a, 0, -a, b, c); }
inline void ringzc(double sr, float f, float d, float, double* t) { double b, c; ring(f * (6.283185307179586 / sr), decayc(sr, d), b, c); put(t, 1, .5, 0, -.5, b, c); }
inline void bpfc(double sr, float f, float q, float, double* t) { double w = f * (6.283185307179586 / sr), C = 1 / std::tan(q * w * .5), a = 1 / (1 + C); put(t, 1, a, 0, -a, C * 2 * std::cos(w) * a, (1 - C) * a); }
inline void brfc(double sr, float f, float q, float, double* t) { double w = f * (6.283185307179586 / sr), C = std::tan(q * w * .5), a = 1 / (1 + C), b = -2 * std::cos(w) * a; put(t, 1, a, b, a, -b, -(1 - C) * a); }
inline void midc(double sr, float f, float q, float g, double* t) { bpfc(sr, f, q, 0, t); double a = std::pow(10.f, g * .05f) - 1.f; t[1] *= a; t[3] *= a; t[6] = 1; }
inline void rlpfc(double sr, float f, float q, float, double* t) { double w = f * (6.283185307179586 / sr), D = std::tan(w * mx(.001f, q) * .5), C = (1 - D) / (1 + D), b = (1 + C) * std::cos(w); put(t, (1 + C - b) * .25, 1, 2, 1, b, -C); }
inline void rhpfc(double sr, float f, float q, float, double* t) { rlpfc(sr, f, q, 0, t); t[0] = (1 - t[5] + t[4]) * .25; t[2] = -2; }
inline void twopc(double sr, float f, float r, float, double* t) { put(t, 1, 1, 0, 0, 2 * r * std::cos(f * (6.283185307179586 / sr)), -(r * r)); }
template <void (*C)(double, float, double*)> inline void plainc(double sr, float f, float, float, double* t) { double u[5]; C(sr, f, u); put(t, 1, u[0], u[1], u[2], u[3], u[4]); }
using Resonz = Two<resonzc, 2>; using Ringz = Two<ringzc, 1>; using BPF = Two<bpfc, 0>; using BRF = Two<brfc, 0>; using MidEQ = Two<midc, 2>; using RHPF = Two<rhpfc, 0>; using RLPFk = Two<rlpfc, 0>; using TwoPole = Two<twopc, 1>; using LPFk = Two<plainc<lpc>, 0>; using HPFk = Two<plainc<hpc>, 0>;
inline void blpc(double sr, float f, float q, float, double* t) { double w = 6.283185307179586 * f * (1 / sr), i = 1 - std::cos(w), al = std::sin(w) * .5 * q, z = 1 / (1 + al); t[0] = t[2] = i * .5 * z; t[1] = i * z; t[3] = (1 - i) * 2 * z; t[4] = -(1 - al) * z; }
inline void bhpc(double sr, float f, float q, float, double* t) { double w = 6.283185307179586 * f * (1 / sr), i = 1 + std::cos(w), al = std::sin(w) * .5 * q, z = 1 / (1 + al); t[0] = t[2] = i * .5 * z; t[1] = -i * z; t[3] = (i - 1) * 2 * z; t[4] = -(1 - al) * z; }
inline double band(double w, float bw) { return std::sin(w) * std::sinh(.34657359027997 * bw * w / std::sin(w)); }
inline void bbpc(double sr, float f, float q, float, double* t) { double w = 6.283185307179586 * f * (1 / sr), al = band(w, q), z = 1 / (1 + al); t[0] = al * z; t[1] = 0; t[2] = -t[0]; t[3] = std::cos(w) * 2 * z; t[4] = -(1 - al) * z; }
inline void bbsc(double sr, float f, float q, float, double* t) { double w = 6.283185307179586 * f * (1 / sr), al = band(w, q), z = 1 / (1 + al); t[0] = t[2] = z; t[3] = std::cos(w) * 2 * z; t[1] = -t[3]; t[4] = -(1 - al) * z; }
inline void bapc(double sr, float f, float q, float, double* t) { double w = 6.283185307179586 * f * (1 / sr), al = std::sin(w) * .5 * q, z = 1 / (1 + al); t[0] = (1 - al) * z; t[3] = std::cos(w) * 2 * z; t[1] = -t[3]; t[2] = 1; t[4] = -t[0]; }
inline void lowc(double sr, float f, float s, float g, double* t) { double a = std::pow(10., g * .025), w = 6.283185307179586 * f * (1 / sr), cw = std::cos(w), al = std::sin(w) * .5 * std::sqrt((a + 1 / a) * (s - 1.0) + 2), i = (a + 1) * cw, j = (a - 1) * cw, k = 2 * std::sqrt(a) * al, z = 1 / ((a + 1) + j + k);
    t[0] = a * ((a + 1) - j + k) * z; t[1] = 2 * a * ((a - 1) - i) * z; t[2] = a * ((a + 1) - j - k) * z; t[3] = 2 * ((a - 1) + i) * z; t[4] = -((a + 1) + j - k) * z; }
using BLowPass = Eq<blpc>; using BHiPass = Eq<bhpc>; using BBandPass = Eq<bbpc>; using BBandStop = Eq<bbsc>; using BAllPass = Eq<bapc>; using BLowShelf = Eq<lowc>;
struct SOS { double y1, y2, c[5]; template <class A> void ctor(Ctx& x, double r, A in, float a, float b, float e, float g, float h, float* o) { y1 = y2 = 0; c[0] = a; c[1] = b; c[2] = e; c[3] = g; c[4] = h; next(x, r, at(in, 0), a, b, e, g, h, o, 1); }
    template <class A> void next(Ctx&, double, A in, float a, float b, float e, float g, float h, float* o, int n) { const float t[5] = {a, b, e, g, h}; double d[5]; for (int k = 0; k < 5; ++k) if (n == 1) c[k] = t[k]; else d[k] = (t[k] - c[k]) * (1.0 / 21);
        for (int i = 0; i < n; ++i) { double s = at(in, i) + c[3] * y1 + c[4] * y2; o[i] = (float)(c[0] * s + c[1] * y1 + c[2] * y2); y2 = y1; y1 = s; if (i % 3 == 2) for (int k = 0; k < 5; ++k) c[k] += d[k]; } y1 = zap(y1); y2 = zap(y2); } };
struct Formlet { Two<ringzc, 0> r, a; template <class A> void ctor(Ctx& x, double sr, A in, float f, float at_, float dc, float* o) { r.ctor(x, sr, in, f, dc, 0.f, o); a.ctor(x, sr, in, f, at_, 0.f, o); *o = 0; }
    template <class A> void next(Ctx& x, double sr, A in, float f, float at_, float dc, float* o, int n) { float v[N], w[N]; r.next(x, sr, in, f, dc, 0.f, v, n); a.next(x, sr, in, f, at_, 0.f, w, n); for (int i = 0; i < n; ++i) o[i] = .5f * (v[i] - w[i]); } };
struct Fir { double u, w; template <class A> void ctor(Ctx& x, double r, A in, float a, float b, float c, float* o) { u = w = at(in, 0); next(x, r, at(in, 0), a, b, c, o, 1); }
    template <class A> void next(Ctx&, double, A in, float a, float b, float c, float* o, int n) { for (int i = 0; i < n; ++i) { double v = at(in, i); o[i] = (float)(a * v + b * u + c * w); w = u; u = v; } } };
template <int K> struct One { double y, b;                      // K: 0 OnePole, 1 OneZero, 2 Integrator, 3 Decay, 4 LeakDC
    double x1; float t; static double co(double sr, float t) { return K == 3 ? decayc(sr, t) : t; }
    template <class A> void ctor(Ctx& x, double sr, A in, float c, float* o) { t = c; y = K == 1 ? at(in, 0) : 0; x1 = at(in, 0); b = co(sr, c); if (K == 2) { *o = at(in, 0); return; } next(x, sr, at(in, 0), c, o, 1); }
    template <class A> void next(Ctx&, double sr, A in, float c, float* o, int n) { double to = c == t ? b : co(sr, c), d = (to - b) * slope(n), g = K == 4 && n == 1 ? to : b, z = y; t = c;
        for (int i = 0; i < n; ++i, g += d) { double v = at(in, i); if (K == 0) z = (1 - std::fabs(g)) * v + g * z; else if (K == 4) { z = v - x1 + g * z; x1 = v; } else if (K > 1) z = v + g * z; if (K == 1) { o[i] = (float)((1 - std::fabs(g)) * v + g * z); z = v; } else o[i] = (float)z; }
        y = K == 1 ? z : zap(z); b = to; } };
using OnePole = One<0>; using OneZero = One<1>; using Integrator = One<2>; using Decay = One<3>; using LeakDCk = One<4>;
struct Decay2 { One<3> a, b; template <class A> void ctor(Ctx& x, double sr, A in, float at_, float dc, float* o) { a.ctor(x, sr, in, dc, o); b.ctor(x, sr, in, at_, o); *o = 0; }
    template <class A> void next(Ctx&, double sr, A in, float at_, float dc, float* o, int n) { double A1 = a.b, B1 = b.b, da = 0, db = 0, u = a.y, w = b.y, ta = A1, tb = B1; if (dc != a.t || at_ != b.t) { a.t = dc; b.t = at_; ta = decayc(sr, dc); tb = decayc(sr, at_); da = (ta - A1) * slope(n); db = (tb - B1) * slope(n); }
        for (int i = 0; i < n; ++i) { double v = at(in, i); u = v + A1 * u; w = v + B1 * w; o[i] = (float)(u - w); A1 += da; B1 += db; } a.y = zap(u); b.y = zap(w); a.b = ta; b.b = tb; } };
template <int K> struct LagN { double y[K], b; float t; template <class A> void ctor(Ctx&, double sr, A in, float c, float* o) { for (auto& v : y) v = at(in, 0); t = c; b = lagc(sr, c); *o = at(in, 0); }
    template <class A> void next(Ctx&, double sr, A in, float c, float* o, int n) { double to = b, d = 0, g = b; if (c != t) { t = c; to = lagc(sr, c); d = (to - b) * slope(n); }
        for (int i = 0; i < n; ++i) { g += d; double v = at(in, i); for (auto& u : y) v = u = v + g * (u - v); o[i] = (float)v; } b = to; for (auto& u : y) u = zap(u); } };
using Lag = LagN<1>; using Lag2 = LagN<2>; using Lag3 = LagN<3>;
struct LagUD { double y, u, d; float a, b; template <class A> void ctor(Ctx&, double sr, A in, float up, float dn, float* o) { a = up; b = dn; u = lagc(sr, up); d = lagc(sr, dn); y = at(in, 0); *o = (float)y; }
    template <class A> void next(Ctx&, double sr, A in, float up, float dn, float* o, int n) { double tu = u, td = d; if (up != a || dn != b) { a = up; b = dn; tu = lagc(sr, up); td = lagc(sr, dn); } double su = (tu - u) * slope(n), sd = (td - d) * slope(n);
        for (int i = 0; i < n; ++i) { u += su; d += sd; double v = at(in, i); y = v + (v > y ? u : d) * (y - v); o[i] = (float)y; } u = tu; d = td; y = zap(y); } };
struct RampTo { double v, s; int c; template <class A> void ctor(Ctx&, double, A in, float, float* o) { v = at(in, 0); s = 0; c = 1; *o = (float)v; }
    template <class A> void next(Ctx&, double sr, A in, float t, float* o, int n) { for (int i = 0; i < n; ++i) { o[i] = (float)v; v += s; if (--c <= 0) { c = (int)(t * sr); if (c < 1) c = 1; s = (at(in, i + 1 < n ? i + 1 : i) - v) / c; } } } };
struct Slew { double v; template <class A> void ctor(Ctx& x, double r, A in, float u, float d, float* o) { v = at(in, 0); *o = (float)v; }
    template <class A> void next(Ctx&, double r, A in, float u, float d, float* o, int n) { const float q = (float)(1 / r), up = u * q, dn = -d * q; for (int i = 0; i < n; ++i) { double s = at(in, i) - v; v += s < dn ? dn : s > up ? up : s; o[i] = (float)v; } } };
struct Moog { double s[4], a, b; float f, k; template <class A> void ctor(Ctx& x, double sr, A in, float fr, float g, float rs, float* o) { for (auto& v : s) v = 0; f = NAN; k = g; next(x, sr, at(in, 0), fr, g, rs, o, 1); }
    template <class A> void next(Ctx&, double sr, A in, float fr, float g, float rs, float* o, int n) { g = clip(g, 0, 4); if (rs > 0) for (auto& v : s) v = 0; if (f != fr) { f = fr; double w = 2 * std::tan(3.141592653589793 / sr * fr); if (w < 0) w = 0; b = w / (w + 2); a = (w - 2) / (w + 2); }
        double d = (g - k) * slope(n), q = k, b4 = b * b * b * b; for (int i = 0; i < n; ++i, q += d) { double v = at(in, i), y = (b4 * v + s[3] + b * (s[2] + b * (s[1] + b * s[0]))) / (1 + b4 * q), p = v - q * y; o[i] = (float)y;
            for (int j = 0; j < 4; ++j) { double z = j == 3 ? y : b * p + s[j]; s[j] = b * p - a * z; p = z; } } k = g; for (auto& v : s) v = zap(v); } };
template <int P> struct Klank { float y1[P], y2[P], b1[P], b2[P], a[P], u, w;                                 // e: freq scale, freq offset, decay scale, then freq/amp/time per mode
    void ctor(double sr, const float*, const float* e, float* o) { u = w = 0; *o = 0; const double r = 6.283185307179586 / sr; const float fs = (float)(e[0] * r), fo = (float)(e[1] * r);
        for (int i = 0; i < P; ++i) { const float *q = e + 3 + 3 * i, W = q[0] * fs + fo, t = q[2] * e[2], R = t == 0 ? 0.f : (float)std::exp(std::log(.001) / (t * (float)sr)), R2 = R * R, c = (float)(2 * R * std::cos((double)W) / (1 + R2)); y1[i] = y2[i] = 0; b1[i] = 2 * R * c; b2[i] = -R2; a[i] = q[1] * .25f; } }
    void next(const float* in, float* o) { float s[N] = {}; for (int j = 0; j < P; ++j) { float p = y1[j], q = y2[j], A = a[j], B = b1[j], C = b2[j]; for (int i = 0; i < N; ++i) { float v = in[i] + B * p + C * q; s[i] += A * v; q = p; p = v; } y1[j] = (float)zap(p); y2[j] = (float)zap(q); }
        for (int i = 0; i < N; ++i) { o[i] = s[i] - w; w = u; u = s[i]; } } };
template <int P> struct Klang { float y1[P], y2[P], b[P]; void ctor(double sr, const float* e, float* o) { const double r = 6.283185307179586 / sr; const float fs = (float)(e[0] * r), fo = (float)(e[1] * r); float s = 0;
        for (int i = 0; i < P; ++i) { const float *q = e + 2 + 3 * i, w = q[0] * fs + fo; s += (float)(q[1] * std::sin((double)q[2])); y1[i] = q[1] * std::sin(q[2] - w); y2[i] = q[1] * std::sin(q[2] - w - w); b[i] = (float)(2. * std::cos(w)); } *o = s; }
    void next(float* o) { memset(o, 0, sizeof(float) * N); for (int j = 0; j < P; ++j) { float p = y1[j], q = y2[j], B = b[j]; for (int i = 0; i < N; ++i) { float v = B * p - q; o[i] += v; q = p; p = v; } y1[j] = p; y2[j] = q; } } };
struct AmpA { float e, up, dn, tu, td; static float co(double r, float t) { return t == 0 ? 0.f : (float)std::exp(std::log(.1) / (t * r)); }
    template <class A> void ctor(Ctx&, double r, A in, float a, float d, float* o) { tu = a; td = d; up = co(r, a); dn = co(r, d); *o = e = std::fabs(at(in, 0)); }
    template <class A> void next(Ctx&, double r, A in, float a, float d, float* o, int n) { if (a != tu) up = co(r, tu = a); if (d != td) dn = co(r, td = d); const int m = aud<A> ? N : n; for (int i = 0; i < m; ++i) { float v = std::fabs(at(in, i)); e = v + (e - v) * (v < e ? dn : up); o[n == 1 ? 0 : i] = e; } } };
// ---- delays, combs and allpasses ----
template <int I, int K> struct Echo : Line_ { float ds, dt, dc, g; bool primed;                                  // I: 1 no, 2 linear, 4 cubic interpolation; K: 0 delay, 1 comb, 2 allpass
    float cut(double sr, float t) const { return clip(t * (float)sr, I == 4 ? 2.f : 1.f, (float)(mask + 1)); }
    template <class A, class T> void ctor(Ctx&, double sr, A, float mxt, T t, float d, float* o) { size(sr, mxt); dt = at(t, 0); dc = d; ds = cut(sr, dt); g = K ? AllpassH::fb(dt, d) : 0.f; primed = false; *o = 0; }
    template <class A, class T> void next(Ctx&, double sr, A in, float, T t, float d, float* o, int n) { float s = 0, h = 0, *q = m.data(); if constexpr (!aud<T>) if (t != dt || d != dc) { s = (cut(sr, t) - ds) * slope(n); if (K) h = (AllpassH::fb(t, d) - g) * slope(n); dt = t; dc = d; }
        for (int i = 0; i < n; ++i, ++w) { if constexpr (aud<T>) { ds = cut(sr, t[i]); if (K) g = t[i] == dt && d == dc ? g : AllpassH::fb(t[i], d); dt = t[i]; dc = d; } else { ds += s; g += h; }
            const int k = (int)ds; const uint32_t r = w - k; const float f = ds - k, v = at(in, i); if (!K) q[w & mask] = v;
            const float a = q[r & mask], y = I == 1 ? a : I == 2 ? a + f * (q[(r - 1) & mask] - a) : hermite(f, q[(r + 1) & mask], a, q[(r - 1) & mask], q[(r - 2) & mask]);
            if (!K) { o[i] = y; continue; } const float z = v + g * y; q[w & mask] = z; o[i] = K == 1 ? y : I == 4 && !primed && (int)(w + 1) < k ? 0.f : y - g * z; }
        if (w > (uint32_t)mask) primed = true; } };
struct Verb1 : Verb { float z[N] = {}, y[N]; void ctor(const float* x, float mix, float room, float damp, float* o) { Verb::ctor(x, z, mix, room, damp, o, y); } void next(const float* x, float mix, float room, float damp, float* o) { Verb::next(x, z, mix, room, damp, o, y, N, 1); } };
// ---- panning ----
template <int K> struct Pan2A { float l; template <class P> void ctor(const float* x, P p, float lv, float* o, float* q) { l = lv; next(x, p, lv, o, q, 1); }      // K: 0 equal power with an audio position, 1 linear
    static void go(float p, float l, float& a, float& b) { if (K) { b = l * (p * .5f + .5f); a = l - b; } else { int i = Pan::ix(p); a = l * tab.s[2048 - i]; b = l * tab.s[i]; } }
    template <class P> void next(const float* x, P p, float lv, float* o, float* q, int n = N) { float d = (lv - l) * (1.f / N); for (int i = 0; i < n; ++i) { float a, b, v = x[i]; go(at(p, i), l, a, b); o[i] = v * a; q[i] = v * b; l += d; } l = lv; } };
struct LinPan { float a, b; void ctor(const float* x, float p, float l, float* o, float* q) { Pan2A<1>::go(p, l, a, b); o[0] = x[0] * a; q[0] = x[0] * b; }
    void next(const float* x, float p, float l, float* o, float* q) { float c, d; Pan2A<1>::go(p, l, c, d); float s = (c - a) * (1.f / N), t = (d - b) * (1.f / N); for (int i = 0; i < N; ++i) { float v = x[i]; o[i] = v * (a + s * (float)i); q[i] = v * (b + t * (float)i); } a = c; b = d; } };
struct Rotate { float p, s, c; static void go(float p, float& s, float& c) { int i = 8191 & (int)(p * 4096.f); s = tab.s[i]; c = tab.s[8191 & (2048 + i)]; } void ctor(const float* x, const float* y, float ps, float* o, float* q) { p = ps; go(p, s, c); o[0] = c * x[0] + s * y[0]; q[0] = c * y[0] - s * x[0]; }
    void next(const float* x, const float* y, float ps, float* o, float* q) { float t = s, d = c; if (ps != p) go(p = ps, t, d); float a = (t - s) * (1.f / N), b = (d - c) * (1.f / N); for (int i = 0; i < N; ++i) { float u = x[i], v = y[i]; o[i] = c * u + s * v; q[i] = c * v - s * u; s += a; c += b; } s = t; c = d; } };
template <int K> struct FadeA { float l; template <class P> void ctor(const float* x, const float* y, P p, float lv, float* o) { l = lv; next(x, y, p, lv, o, 1); }                       // K as in Pan2A
    template <class P> void next(const float* x, const float* y, P p, float lv, float* o, int n = N) { float d = (lv - l) * (1.f / N); for (int i = 0; i < n; ++i) { float a, b, t = at(p, i); Pan2A<K>::go(K ? clip(t, -1, 1) : t, l, a, b); o[i] = x[i] * a + y[i] * b; l += d; } l = lv; } };
// XFade2.kr (K = 0) and LinXFade2.kr (K = 1): a new position is heard one block later, as in SuperCollider
template <int K> struct FadeK { float p, l, a, b; void set(float ps, float lv) { p = ps; l = lv; if (K) { b = clip(ps, -1, 1) * .5f + .5f; a = 0; } else { int i = Pan::ix(ps); a = lv * tab.s[2048 - i]; b = lv * tab.s[i]; } }
    void ctor(float x, float y, float ps, float lv, float* o) { set(ps, lv); *o = K ? x + b * (y - x) : x * a + y * b; }
    void next(float x, float y, float ps, float lv, float* o) { *o = K ? x + b * (y - x) : x * a + y * b; if (ps != p || lv != l) set(ps, lv); } };
struct LinX { float a; void ctor(const float* x, const float* y, float p, float* o) { a = clip(p, -1, 1) * .5f + .5f; o[0] = x[0] + a * (y[0] - x[0]); }
    void next(const float* x, const float* y, float p, float* o) { float b = clip(p, -1, 1) * .5f + .5f, d = (b - a) * (1.f / N); for (int i = 0; i < N; ++i, a += d) o[i] = x[i] + a * (y[i] - x[i]); a = b; } };
struct XMix { float p; void ctor(float f) { p = f; } void next(Ctx& x, float bus, float f, const float* const* in, int c) { float d = (f - p) * (1.f / N); for (int j = 0; j < c; ++j) { float v[N], b[N]; x.ain(bus, j, b, N); for (int i = 0; i < N; ++i) v[i] = b[i] + (p + d * (float)i) * (in[j][i] - b[i]); if (p != 0 || f != p) x.aout(bus, j, v, true); } p = f; } };
