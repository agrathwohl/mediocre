// Draws the face of a plugin: the ASCII art and Ghostty shaders of the movement its sound came from, moved by the sound.
// Order of drawing is the same as in the web player: art, then the text shader, then the background shader.
// Needs an OpenGL 3.2 core context. Without one it draws the art alone with plain JUCE.
#pragma once
#include <juce_opengl/juce_opengl.h>
#include <array>
#include <map>
#include <numeric>
#include <regex>
#include <set>
#include <tuple>
#include "Live.h"

namespace faceplate {
using juce::String;
using Rgb = std::array<float, 3>;
using Palette = std::array<Rgb, 16>;

inline Rgb rgb(const String& hex, Rgb otherwise = {}) {
    auto h = hex.trimCharactersAtStart("#").trim();
    if (h.length() == 3) h = h.substring(0, 1) + h.substring(0, 1) + h.substring(1, 2) + h.substring(1, 2) + h.substring(2) + h.substring(2);
    if (h.length() < 6) return otherwise;
    const int n = h.substring(0, 6).getHexValue32();
    return { float(n >> 16 & 255) / 255, float(n >> 8 & 255) / 255, float(n & 255) / 255 };
}
inline Rgb mix(Rgb a, Rgb b, float t) {
    for (size_t i = 0; i < 3; ++i) a[i] += (b[i] - a[i]) * t;
    return a;
}
inline Rgb brighten(Rgb c, float t) { // to its own full strength first, then a little towards white; black stays black
    const float top = std::max({ c[0], c[1], c[2] });
    return top <= 0 ? c : mix(mix(c, { c[0] / top, c[1] / top, c[2] / top }, t * top), { 1, 1, 1 }, .4f * t * top);
}
inline float ramp(float a, float b, float x) {
    const float t = juce::jlimit(0.f, 1.f, (x - a) / (b - a));
    return t * t * (3 - 2 * t);
}

// ---------------------------------------------------------------- face.json
struct Scene {
    float morph;
    String background, text;
    Rgb bg, fg, cursor;
    Palette palette;
};
struct Art {
    std::vector<std::vector<juce::juce_wchar>> lines;
    int cols = 0, firstShift = 0, lane = -1;
    Rgb color;
    bool ownColor;
    String motion;
    float from, to;
    int rows() const { return int(lines.size()); }
    float height() const { return motion == "sink" ? .66f : motion == "strike" ? .76f : motion == "sag" ? .74f : .84f; }
    // How much of it is seen, and how much of its place it takes. The place outlasts it, so a handover does not push the others about.
    float alpha(float m) const { return fade(m, .02f, .08f); }
    float place(float m) const { return fade(m, .12f, 0); }
    float fade(float m, float outside, float inside) const {
        return (from > 0 ? ramp(from - outside, from + inside, m) : 1.f) * (to < 1 ? 1 - ramp(to - inside, to + outside, m) : 1.f);
    }
};

// The arms of a box drawing character, two bits each (left, right, up, down): 1 light, 2 heavy, 3 double
inline int lineArms(int c) {
    static const String arms = "50a0050a50a0050a50a0050a11211222418142821424182844848888152519161a29262a458549464a89868a519161a1529262a2549464a4589868a8559565a5"
                               "59565a99699666a9a69a6aaa50a0050af00f311333c143c3341c3cc44ccc351f3fc54fcff153f3f45cfcf55fff11414414000000400410018008200260069009";
    return c >= 0x2500 && c < 0x2580 ? arms.substring((c - 0x2500) * 2, (c - 0x2500) * 2 + 2).getHexValue32() : 0;
}

// Shapes were trimmed when they were made, so the first line has lost its indent.
// Put it where its lines go on in the second line, most of it stands on something, and it is as near the middle as possible.
inline int lostIndent(const Art& a) {
    if (a.rows() < 2) return 0;
    auto &one = a.lines[0], &two = a.lines[1];
    int l = 0, r = int(two.size()) - 1;
    while (l < r && two[size_t(l)] == ' ') ++l;
    while (r > l && two[size_t(r)] == ' ') --r;
    if (r - l + 1 < int(one.size()) - 2) return 0;
    int best = 0, bestScore = -1;
    for (int shift = 0; shift <= a.cols - int(one.size()); ++shift) {
        int held = 0;
        for (int i = 0; i < int(one.size()) && i + shift < int(two.size()); ++i) {
            const auto above = one[size_t(i)], below = two[size_t(i + shift)];
            held += (above != ' ' && below != ' ') + ((lineArms(int(above)) & 3) && (lineArms(int(below)) & 12) ? 4 : 0);
        }
        const int score = held * 1000 - std::abs(2 * shift + int(one.size()) - 1 - l - r);
        if (score >= bestScore) { best = shift; bestScore = score; }
    }
    return best;
}

struct Face {
    std::vector<Scene> scenes;
    std::map<String, String> shaders;
    std::vector<Art> art; // sorted by where it comes in
    static constexpr int lanes = 3; // more than three side by side are too small to read

    explicit Face(const juce::var& f) {
        if (auto* s = f["shaders"].getDynamicObject())
            for (auto& p : s->getProperties()) shaders[p.name.toString()] = p.value.toString();
        if (auto* list = f["scenes"].getArray())
            for (auto& s : *list) scenes.push_back(scene(s));
        if (scenes.empty()) scenes.push_back(scene({}));
        std::stable_sort(scenes.begin(), scenes.end(), [](auto& a, auto& b) { return a.morph < b.morph; });
        if (auto* list = f["art"].getArray())
            for (auto& a : *list) addArt(a);
        giveLanes();
    }

private:
    static Scene scene(const juce::var& s) {
        static const char* standard[] = { "1d1f21", "cc6666", "b5bd68", "f0c674", "81a2be", "b294bb", "8abeb7", "c5c8c6",
                                          "666666", "d54e53", "b9ca4a", "e7c547", "7aa6da", "c397d8", "70c0b1", "eaeaea" };
        Scene r { float(s["morph"]), s["background"].toString(), s["text"].toString(), rgb(s["bg"].toString(), rgb("040408")),
                  rgb(s["fg"].toString(), rgb("c5c8c6")), {}, {} };
        r.cursor = rgb(s["cursor"].toString(), r.fg);
        for (int i = 0; i < 16; ++i) r.palette[size_t(i)] = rgb(s["palette"][juce::Identifier(String(i))].toString(), rgb(standard[i]));
        return r;
    }
    void addArt(const juce::var& v) {
        Art a;
        juce::StringArray lines;
        if (auto* l = v["shape"].getArray()) for (auto& line : *l) lines.add(line.toString());
        else lines.addLines(v["shape"].toString());
        for (auto& line : lines) {
            std::vector<juce::juce_wchar> chars;
            for (auto p = line.getCharPointer(); !p.isEmpty();) chars.push_back(p.getAndAdvance());
            while (!chars.empty() && chars.back() == ' ') chars.pop_back();
            a.cols = std::max(a.cols, int(chars.size()));
            a.lines.push_back(std::move(chars));
        }
        if (a.cols == 0) return;
        a.firstShift = lostIndent(a);
        a.ownColor = v["color"].toString().isNotEmpty();
        a.color = rgb(v["color"].toString());
        a.motion = v["motion"].toString();
        a.from = v["morph"].size() == 2 ? float(v["morph"][0]) : 0.f;
        a.to = v["morph"].size() == 2 ? float(v["morph"][1]) : 1.f;
        art.push_back(std::move(a));
    }
    // Art seen at the same time stands side by side. When there is no room left, the newcomer takes the place of the one that
    // has been there longest (one that lands on the hits goes last), or waits, if all of them have only just come.
    void giveLanes() {
        std::stable_sort(art.begin(), art.end(), [](auto& a, auto& b) { return a.from < b.from; });
        std::array<Art*, lanes> last {};
        for (auto& a : art) {
            auto lane = std::find_if(last.begin(), last.end(), [&](auto* o) { return o == nullptr || o->to - a.from <= .1f; });
            if (lane == last.end()) {
                auto age = [&](const Art* o) { return std::tuple(a.from - o->from < .15f, o->motion == "strike", o->from, o->to); };
                lane = std::min_element(last.begin(), last.end(), [&](auto* x, auto* y) { return age(x) < age(y); });
                if (a.from - (*lane)->from >= .15f) (*lane)->to = a.from;
                else {
                    lane = std::min_element(last.begin(), last.end(), [](auto* x, auto* y) { return x->to < y->to; });
                    a.from = (*lane)->to;
                }
            }
            if (a.to - a.from < .1f) continue;
            a.lane = int(lane - last.begin());
            *lane = &a;
        }
        std::erase_if(art, [](auto& a) { return a.lane < 0; });
    }
};

// ---------------------------------------------------------------- what the sound does to the picture
struct Motion {
    double time = 0;                       // the shaders' iTime; only ever grows
    float loud = 0, flash = 0, kick = 0, morph = -1, onset = 0, rms = 0, sinceHit = 10, dt = 0, busy = 0, gain = 0;
    unsigned hits = 0;
    int frame = 0;

    void step(const Live& live, float seconds) {
        dt = juce::jlimit(0.f, .1f, seconds);
        const auto o = std::memory_order_relaxed;
        const auto number = [](float x) { return std::isfinite(x) ? juce::jlimit(0.f, 1.f, x) : 0.f; };
        rms = number(live.rms.load(o)); onset = number(live.onset.load(o));
        const float target = number(live.morph.load(o)), level = std::sqrt(std::min(1.f, rms * 2));
        loud += (level - loud) * (1 - std::exp(-dt / (level > loud ? .05f : .5f)));
        morph = morph < 0 ? target : morph + (target - morph) * (1 - std::exp(-dt / .12f));
        const unsigned n = live.hits.load(o);
        if (frame > 0 && n != hits) {
            gain = 1 / (1 + .4f * busy);   // fast rolls must not strobe
            busy += 1; sinceHit = 0;
        } else sinceHit += dt;
        hits = n;
        busy *= std::exp(-dt);
        flash = gain * std::exp(-sinceHit * 4.5f);
        kick = gain * std::exp(-sinceHit * 9);
        time += dt * (.35 + 1.9 * loud + 1.2 * flash);
        ++frame;
    }
};

// ---------------------------------------------------------------- glyphs, drawn once
class Glyphs {
public:
    static constexpr int W = 24, H = 48, padX = 4, padY = 8, slotW = W + 2 * padX, slotH = H + 2 * padY, across = 16;
    juce::Image image;
    std::map<juce::juce_wchar, int> slot;

    explicit Glyphs(const Face& face) {
        for (auto& a : face.art) for (auto& l : a.lines) for (auto c : l) if (c > ' ') slot[c] = 0;
        int n = 0;
        for (auto& s : slot) s.second = n++;
        image = juce::Image(juce::Image::SingleChannel, across * slotW, std::max(1, (n + across - 1) / across) * slotH, true, juce::SoftwareImageType());
        juce::Graphics g(image);
        g.setColour(juce::Colours::white);
        for (auto [c, s] : slot) {
            juce::Graphics::ScopedSaveState keep(g);
            g.reduceClipRegion(s % across * slotW, s / across * slotH, slotW, slotH);
            g.setOrigin(s % across * slotW + padX, s / across * slotH + padY);
            if (c >= 0x2500 && c < 0x2580) line(g, int(c));
            else if (c >= 0x2580 && c < 0x25a0) block(g, int(c));
            else letter(g, c);
        }
    }

private:
    // Blocks and lines fill the padding too, so neighbours join without gaps at any size.
    static void block(juce::Graphics& g, int c) {
        auto fill = [&](float l, float t, float r, float b) {
            g.fillRect(juce::Rectangle<float>::leftTopRightBottom(l <= 0 ? -padX : l * W, t <= 0 ? -padY : t * H, r >= 1 ? W + padX : r * W, b >= 1 ? H + padY : b * H));
        };
        if (c == 0x2580) fill(0, 0, 1, .5f);
        else if (c <= 0x2588) fill(0, 1 - float(c - 0x2580) / 8, 1, 1);
        else if (c <= 0x258f) fill(0, 0, float(0x2590 - c) / 8, 1);
        else if (c == 0x2590) fill(.5f, 0, 1, 1);
        else if (c <= 0x2593) { // light, medium, dark: a halftone that runs on into the next cell
            const float dot = c == 0x2591 ? 3.6f : c == 0x2592 ? 5.2f : 4.f;
            juce::Path p;
            if (c == 0x2593) { p.addRectangle(-padX, -padY, slotW, slotH); p.setUsingNonZeroWinding(false); }
            for (int row = -2; row < 14; ++row)
                for (int col = -1; col < 5; ++col) p.addEllipse(col * 8 + (row & 1) * 4 - dot / 2, row * 4 - dot / 2, dot, dot);
            g.fillPath(p);
        }
        else if (c == 0x2594) fill(0, 0, 1, .125f);
        else if (c == 0x2595) fill(.875f, 0, 1, 1);
        else {
            static constexpr int quarters[] = { 4, 8, 1, 13, 9, 7, 11, 2, 6, 14 };
            for (int q = 0; q < 4; ++q)
                if (quarters[c - 0x2596] >> q & 1) fill(q % 2 * .5f, q / 2 * .5f, q % 2 * .5f + .5f, q / 2 * .5f + .5f);
        }
    }
    static void line(juce::Graphics& g, int c) {
        const float cx = W / 2.f, cy = H / 2.f, thin = 4; // even, so edges fall on whole pixels
        juce::Path p;
        if (c >= 0x2571 && c <= 0x2573) {
            if (c != 0x2572) { p.startNewSubPath(-2, H + 4); p.lineTo(W + 2, -4); }
            if (c != 0x2571) { p.startNewSubPath(-2, -4); p.lineTo(W + 2, H + 4); }
            g.strokePath(p, juce::PathStrokeType(thin));
            return;
        }
        const int code = lineArms(c);
        const int left = code >> 6, right = code >> 4 & 3, up = code >> 2 & 3, down = code & 3;
        if (c >= 0x256d && c <= 0x2570) {
            const float x = right ? W + padX : -padX, y = down ? H + padY : -padY, rx = right ? cx : -cx, ry = down ? cx : -cx;
            p.startNewSubPath(x, cy);
            p.lineTo(cx + rx, cy);
            p.quadraticTo(cx, cy, cx, cy + ry);
            p.lineTo(cx, y);
            g.strokePath(p, juce::PathStrokeType(thin));
            return;
        }
        const int dashes = c >= 0x254c && c <= 0x254f ? 2 : c >= 0x2504 && c <= 0x2507 ? 3 : c >= 0x2508 && c <= 0x250b ? 4 : 0;
        if (dashes > 0) {
            const float t = left == 2 || up == 2 ? 2 * thin : thin;
            for (int i = 0; i < dashes; ++i) {
                const float a = (i + .2f) / dashes, n = .6f / dashes;
                if (left) g.fillRect(a * W, cy - t / 2, n * W, t); else g.fillRect(cx - t / 2, a * H, t, n * H);
            }
            return;
        }
        // from the middle outwards; a double arm is two lines that meet those of the arms beside it
        auto arm = [&](int weight, int opposite, int before, int after, bool sideways, int way) {
            if (weight == 0) return;
            const float t = weight == 2 ? 2 * thin : thin, mid = sideways ? cx : cy, end = way > 0 ? (sideways ? W + padX : H + padY) : (sideways ? -padX : -padY);
            for (int side : { -1, 1 }) {
                if (weight != 3 && side > 0) break;
                const int beside = side < 0 ? before : after, across = side < 0 ? after : before;
                const float gap = weight == 3 ? side * 4.f : 0;
                float start = -way * t / 2;
                if (weight == 3) start = beside == 3 ? way * 4.f - way * t / 2 : opposite == 0 && across == 3 ? -way * (4.f + t / 2) : start;
                const float a = std::min(mid + start, end), b = std::max(mid + start, end), across0 = (sideways ? cy : cx) + gap - t / 2;
                if (sideways) g.fillRect(a, across0, b - a, t); else g.fillRect(across0, a, t, b - a);
            }
        };
        arm(left, right, up, down, true, -1);
        arm(right, left, up, down, true, 1);
        arm(up, down, left, right, false, -1);
        arm(down, up, left, right, false, 1);
    }
    static void letter(juce::Graphics& g, juce::juce_wchar c) {
        juce::GlyphArrangement a;
        a.addLineOfText(juce::Font(juce::FontOptions(juce::Font::getDefaultMonospacedFontName(), float(H) * .92f, juce::Font::bold)), String::charToString(c), 0, H * .76f);
        juce::Path p;
        a.createPath(p);
        const auto b = p.getBounds();
        if (b.isEmpty()) return;
        const float fit = std::min(1.f, W / b.getWidth()); // a glyph borrowed from another font can be too wide
        g.fillPath(p, juce::AffineTransform::translation(-b.getCentreX(), -b.getCentreY()).scaled(fit).translated(W / 2.f, b.getCentreY()));
    }
};

// ---------------------------------------------------------------- the art, placed and moved
struct Vertex { float x, y, u, v, r, g, b, a; };
using Cell = std::array<Vertex, 4>; // corners, clockwise from the top left

inline float light(Rgb c) { return .3f * c[0] + .59f * c[1] + .11f * c[2]; }

// The art's own colour, moved towards the text colour as far as needed to stand out from the background.
inline Rgb readable(Rgb c, Rgb bg, Rgb fg) {
    const auto towards = [&](float wanted, float end) {
        if (end > .5f ? light(c) >= wanted : light(c) <= wanted) return c;
        const Rgb goal = (end > .5f ? light(fg) >= wanted : light(fg) <= wanted) ? fg : Rgb { end, end, end };
        return mix(c, goal, juce::jlimit(0.f, 1.f, (wanted - light(c)) / (light(goal) - light(c))));
    };
    return mix(towards(light(bg) + .42f, 1), towards(light(bg) - .9f, 0), ramp(.46f, .54f, light(bg)));
}

inline std::vector<Cell> placeArt(const Face& face, const Glyphs& glyphs, const Motion& m, Rgb bg, Rgb fg, float w, float h) {
    auto cellHeight = [h](const Art& a) { return std::min(h * a.height() / a.rows(), h / 8.5f); };
    std::vector<float> lane(size_t(Face::lanes), 0.f), centre(lane);
    for (auto& a : face.art) {
        auto& l = lane[size_t(a.lane)];
        l = std::max(l, a.place(m.morph) * (a.cols * cellHeight(a) / 2 + .05f * w));
    }
    const float total = std::accumulate(lane.begin(), lane.end(), 0.f), shrink = std::min(1.f, w / std::max(1.f, total));
    float x = w / 2 - total * shrink / 2;
    for (size_t i = 0; i < lane.size(); ++i) { centre[i] = x + lane[i] * shrink / 2; x += lane[i] * shrink; }

    std::vector<Cell> cells;
    const float t = float(std::fmod(m.time, 6283.18530718));
    for (auto& a : face.art) {
        const float alpha = a.alpha(m.morph);
        if (alpha <= 0) continue;
        float size = .92f + .08f * alpha, dx = 0, dy = 0, bend = 0, shine = .45f;
        if (a.motion == "breathe") size *= .97f + .015f * std::sin(t * .5f) + .09f * m.loud + .03f * m.kick;
        else if (a.motion == "strike") {
            const float lifted = ramp(.2f, 1.1f, m.sinceHit); // hangs a little above the ground until the next hit
            dy = h * (.05f - .1f * lifted + .03f * m.kick + .008f * lifted * std::sin(t * .7f));
            size *= 1 + .06f * m.kick;
            shine = .9f;
        } else if (a.motion == "sink") dy = h * (.27f * (m.morph - .5f) + .02f * m.kick);
        else if (a.motion == "drift") { dx = w * .015f * std::sin(t * .31f); dy = h * (.03f * std::sin(t * .23f) + .02f * m.kick); }
        else if (a.motion == "sag") { bend = h * (.03f + .05f * m.loud + .07f * m.morph + .03f * m.kick); dy = -bend / 2; }

        const float ch = cellHeight(a) * shrink * size, cw = ch / 2, left = centre[size_t(a.lane)] + dx - a.cols * cw / 2, top = h / 2 + dy - a.rows() * ch / 2;
        const auto color = brighten(readable(a.ownColor ? a.color : fg, bg, fg), shine * m.flash);
        auto corner = [&](int col, int row, float u, float v) {
            const float across = 2.f * col / a.cols - 1;
            return Vertex { left + col * cw, top + row * ch + bend * (1 - across * across), u / glyphs.image.getWidth(), v / glyphs.image.getHeight(), color[0], color[1], color[2], alpha };
        };
        for (int row = 0; row < a.rows(); ++row)
            for (int i = 0; i < int(a.lines[size_t(row)].size()); ++i) {
                const auto c = a.lines[size_t(row)][size_t(i)];
                if (c <= ' ') continue;
                const int s = glyphs.slot.at(c), col = i + (row == 0 ? a.firstShift : 0);
                const float u = float(s % Glyphs::across * Glyphs::slotW + Glyphs::padX), v = float(s / Glyphs::across * Glyphs::slotH + Glyphs::padY);
                cells.push_back({ corner(col, row, u, v), corner(col + 1, row, u + Glyphs::W, v), corner(col + 1, row + 1, u + Glyphs::W, v + Glyphs::H), corner(col, row + 1, u, v + Glyphs::H) });
            }
    }
    return cells;
}

// ---------------------------------------------------------------- the colours of this moment
struct Look {
    const Scene *a, *b;
    float t;
    Rgb bg, fg, cursor;

    Look(const Face& f, const Motion& m) {
        size_t i = 0;
        while (i + 1 < f.scenes.size() && f.scenes[i + 1].morph <= m.morph) ++i;
        a = &f.scenes[i];
        b = &f.scenes[std::min(i + 1, f.scenes.size() - 1)];
        t = b->morph > a->morph ? juce::jlimit(0.f, 1.f, (m.morph - a->morph) / (b->morph - a->morph)) : 0.f;
        bg = mix(a->bg, b->bg, t);
        fg = mix(a->fg, b->fg, t);
        cursor = brighten(mix(a->cursor, b->cursor, t), .5f * m.flash);
    }
};

// Shaders also read single channels of a palette entry as settings (a speed, a depth). Those must not flash.
inline std::set<int> settings(const String& shader) {
    std::set<int> found;
    const auto s = shader.toStdString();
    const std::regex direct(R"(iPalette\[(\d+)\]\s*\.\s*[rgbxyz]\b)"), named(R"((\w+)\s*=\s*iPalette\[(\d+)\])");
    for (std::sregex_iterator i(s.begin(), s.end(), direct), end; i != end; ++i) found.insert(std::stoi((*i)[1]));
    for (std::sregex_iterator i(s.begin(), s.end(), named), end; i != end; ++i)
        if (std::regex_search(s, std::regex("\\b" + (*i)[1].str() + R"(\s*\.\s*[rgbxyz]\b)"))) found.insert(std::stoi((*i)[2]));
    return found;
}

// ---------------------------------------------------------------- OpenGL; made, used and destroyed on the OpenGL thread
class Painter {
public:
    String error; // set when something did not compile

    Painter(juce::OpenGLContext& context, const Face& f, const Glyphs& g) : gl(context), face(f), glyphs(g) {
        using namespace juce::gl;
        glGenVertexArrays(1, &array);
        glBindVertexArray(array);
        glGenBuffers(2, buffers);
        glGenTextures(1, &atlas);
        glBindTexture(GL_TEXTURE_2D, atlas);
        filter(GL_LINEAR_MIPMAP_LINEAR);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAX_LEVEL, 2); // the padding is one pixel wide there
        const juce::Image::BitmapData pixels(glyphs.image, juce::Image::BitmapData::readOnly);
        glPixelStorei(GL_UNPACK_ALIGNMENT, 1);
        glPixelStorei(GL_UNPACK_ROW_LENGTH, pixels.lineStride);
        glTexImage2D(GL_TEXTURE_2D, 0, GL_R8, pixels.width, pixels.height, 0, GL_RED, GL_UNSIGNED_BYTE, pixels.data);
        glPixelStorei(GL_UNPACK_ROW_LENGTH, 0);
        glPixelStorei(GL_UNPACK_ALIGNMENT, 4);
        glGenerateMipmap(GL_TEXTURE_2D);

        const String full = "#version 150\nvoid main(){gl_Position=vec4(gl_VertexID==1?3.0:-1.0,gl_VertexID==2?3.0:-1.0,0.0,1.0);}";
        art = compile("art", "#version 150\nin vec2 pos;in vec2 uv;in vec4 color;uniform vec2 size;out vec2 at;out vec4 ink;\n"
                             "void main(){at=uv;ink=color;gl_Position=vec4(pos.x/size.x*2.0-1.0,1.0-pos.y/size.y*2.0,0.0,1.0);}",
                             "#version 150\nin vec2 at;in vec4 ink;uniform sampler2D atlas;out vec4 o;void main(){o=vec4(ink.rgb,ink.a*texture(atlas,at).r);}");
        last = compile("mix", full, "#version 150\nuniform sampler2D one,two;uniform float t;uniform vec2 size;out vec4 o;\n"
                                    "void main(){vec2 uv=gl_FragCoord.xy/size;o=vec4(mix(texture(one,uv).rgb,texture(two,uv).rgb,t),1.0);}");
        for (auto& s : face.scenes)
            for (auto& id : { s.text, s.background })
                if (id.isNotEmpty() && !shaders.contains(id)) {
                    const auto found = face.shaders.find(id);
                    if (found == face.shaders.end()) { fail(id, "not in face.json"); continue; }
                    shaders[id] = { compile(id, full, "#version 150\n"
                        "uniform vec3 iResolution;uniform float iTime;uniform float iTimeDelta;uniform int iFrame;uniform sampler2D iChannel0;\n"
                        "uniform vec3 iBackgroundColor;uniform vec3 iForegroundColor;uniform vec3 iCursorColor;uniform vec3 iPalette[16];out vec4 _faceColor;\n"
                        + found->second + "\nvoid main(){vec4 c=vec4(0.0,0.0,0.0,1.0);mainImage(c,gl_FragCoord.xy);_faceColor=vec4(c.rgb,1.0);}"), settings(found->second) };
                }
    }
    ~Painter() {
        using namespace juce::gl;
        for (auto& t : targets) t.free();
        glDeleteTextures(1, &atlas);
        glDeleteBuffers(2, buffers);
        glDeleteVertexArrays(1, &array);
    }

    void draw(const Motion& m, int w, int h, GLuint screen) {
        using namespace juce::gl;
        const Look look(face, m);
        glDisable(GL_DEPTH_TEST); glDisable(GL_SCISSOR_TEST); glDisable(GL_CULL_FACE);
        glBindVertexArray(array);
        glViewport(0, 0, w, h);
        for (auto& t : targets) t.resize(w, h);
        drawArt(look, m, w, h);

        glDisable(GL_BLEND);
        glActiveTexture(GL_TEXTURE0);
        const bool same = look.a->background == look.b->background && look.a->text == look.b->text;
        Scene now = *look.a, next = *look.b;
        if (same) for (size_t i = 0; i < 16; ++i) now.palette[i] = mix(now.palette[i], next.palette[i], look.t);
        const bool both = !same && look.t > 0;
        const GLuint one = scene(now, look, m, w, h, targets[1], targets[2]), two = both ? scene(next, look, m, w, h, targets[3], targets[4]) : one;

        glBindFramebuffer(GL_FRAMEBUFFER, screen);
        last->use();
        last->setUniform("size", float(w), float(h));
        last->setUniform("t", both ? look.t : 0.f);
        last->setUniform("one", GLint(0));
        last->setUniform("two", GLint(1));
        glBindTexture(GL_TEXTURE_2D, one);
        glActiveTexture(GL_TEXTURE1);
        glBindTexture(GL_TEXTURE_2D, two);
        glDrawArrays(GL_TRIANGLES, 0, 3);
        glBindTexture(GL_TEXTURE_2D, 0);
        glActiveTexture(GL_TEXTURE0);
        glBindTexture(GL_TEXTURE_2D, 0);
        glUseProgram(0);
        glBindVertexArray(0);
    }

private:
    using Program = std::unique_ptr<juce::OpenGLShaderProgram>;
    struct Shader { Program program; std::set<int> settings; };
    struct Target {
        GLuint texture = 0, buffer = 0;
        int w = 0, h = 0;
        void resize(int newW, int newH) {
            using namespace juce::gl;
            if (w == newW && h == newH) return;
            w = newW; h = newH;
            if (!texture) { glGenTextures(1, &texture); glGenFramebuffers(1, &buffer); }
            glBindTexture(GL_TEXTURE_2D, texture);
            filter(GL_LINEAR);
            glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, w, h, 0, GL_RGBA, GL_UNSIGNED_BYTE, nullptr);
            glBindFramebuffer(GL_FRAMEBUFFER, buffer);
            glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, texture, 0);
        }
        void free() {
            using namespace juce::gl;
            glDeleteTextures(1, &texture);
            glDeleteFramebuffers(1, &buffer);
        }
    };

    static void filter(GLint smaller) {
        using namespace juce::gl;
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, smaller);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
    }
    void fail(const String& id, const String& why) { if (error.isEmpty()) error = "shader " + id + ": " + why; }
    Program compile(const String& id, const String& vertex, const String& fragment) {
        auto p = std::make_unique<juce::OpenGLShaderProgram>(gl);
        if (!(p->addVertexShader(vertex) && p->addFragmentShader(fragment) && p->link())) fail(id, p->getLastError());
        return p;
    }

    void drawArt(const Look& look, const Motion& m, int w, int h) {
        using namespace juce::gl;
        glBindFramebuffer(GL_FRAMEBUFFER, targets[0].buffer);
        glClearColor(look.bg[0], look.bg[1], look.bg[2], 1);
        glClear(GL_COLOR_BUFFER_BIT);
        const auto cells = placeArt(face, glyphs, m, look.bg, look.fg, float(w), float(h));
        if (cells.empty()) return;
        std::vector<GLuint> order;
        for (GLuint i = 0; i < cells.size() * 4; i += 4) order.insert(order.end(), { i, i + 1, i + 2, i, i + 2, i + 3 });
        glBindBuffer(GL_ARRAY_BUFFER, buffers[0]);
        glBufferData(GL_ARRAY_BUFFER, GLsizeiptr(cells.size() * sizeof(Cell)), cells.data(), GL_STREAM_DRAW);
        glBindBuffer(GL_ELEMENT_ARRAY_BUFFER, buffers[1]);
        glBufferData(GL_ELEMENT_ARRAY_BUFFER, GLsizeiptr(order.size() * sizeof(GLuint)), order.data(), GL_STREAM_DRAW);
        art->use();
        art->setUniform("size", float(w), float(h));
        art->setUniform("atlas", GLint(0));
        int offset = 0;
        for (auto [name, n] : { std::pair { "pos", 2 }, { "uv", 2 }, { "color", 4 } }) {
            const auto at = GLuint(glGetAttribLocation(art->getProgramID(), name));
            glEnableVertexAttribArray(at);
            glVertexAttribPointer(at, n, GL_FLOAT, GL_FALSE, sizeof(Vertex), reinterpret_cast<void*>(size_t(offset) * sizeof(float)));
            offset += n;
        }
        glActiveTexture(GL_TEXTURE0);
        glBindTexture(GL_TEXTURE_2D, atlas);
        glEnable(GL_BLEND);
        glBlendEquation(GL_FUNC_ADD);
        glBlendFuncSeparate(GL_SRC_ALPHA, GL_ONE_MINUS_SRC_ALPHA, GL_ONE, GL_ONE);
        glDrawElements(GL_TRIANGLES, GLsizei(order.size()), GL_UNSIGNED_INT, nullptr);
        glBindBuffer(GL_ARRAY_BUFFER, 0);
    }

    // text shader, then background shader; returns the texture that holds the result
    GLuint scene(const Scene& s, const Look& look, const Motion& m, int w, int h, Target& forText, Target& forAll) {
        GLuint now = targets[0].texture;
        if (s.text.isNotEmpty()) now = pass(s, s.text, look, m, w, h, now, forText);
        if (s.background.isNotEmpty()) now = pass(s, s.background, look, m, w, h, now, forAll);
        return now;
    }
    GLuint pass(const Scene& s, const String& id, const Look& look, const Motion& m, int w, int h, GLuint from, Target& to) {
        using namespace juce::gl;
        auto& shader = shaders.at(id);
        auto& p = *shader.program;
        auto color = [&p](const char* name, Rgb c) { p.setUniform(name, c[0], c[1], c[2]); };
        auto palette = s.palette;
        for (int i = 0; i < 16; ++i) if (!shader.settings.contains(i)) palette[size_t(i)] = brighten(palette[size_t(i)], .5f * m.flash);
        glBindFramebuffer(GL_FRAMEBUFFER, to.buffer);
        glBindTexture(GL_TEXTURE_2D, from);
        p.use();
        p.setUniform("iResolution", float(w), float(h), 1.f);
        p.setUniform("iTime", float(m.time));
        p.setUniform("iTimeDelta", m.dt);
        p.setUniform("iFrame", GLint(m.frame));
        p.setUniform("iChannel0", GLint(0));
        color("iBackgroundColor", look.bg);
        color("iForegroundColor", look.fg);
        color("iCursorColor", look.cursor);
        glUniform3fv(glGetUniformLocation(p.getProgramID(), "iPalette"), 16, palette[0].data());
        p.setUniform("iRms", m.rms); // these three only for shaders that declare them
        p.setUniform("iOnset", m.onset);
        p.setUniform("iMorph", m.morph);
        glDrawArrays(GL_TRIANGLES, 0, 3);
        return to.texture;
    }

    juce::OpenGLContext& gl;
    const Face& face;
    const Glyphs& glyphs;
    GLuint array = 0, buffers[2] = {}, atlas = 0;
    Program art, last;
    std::map<String, Shader> shaders;
    Target targets[5]; // the art, then text and background for each of two scenes
};
} // namespace faceplate

// ---------------------------------------------------------------- the component
class Faceplate : public juce::Component, private juce::OpenGLRenderer, private juce::Timer {
public:
    Faceplate(const Live& l, const juce::var& f) : live(l), face(f), glyphs(face) {
        setOpaque(true);
        gl.setPreferredVersion({ 3, 2 });
        gl.setPreferredProfile(juce::OpenGLProfile::core);
        gl.setComponentPaintingEnabled(false); // so the OpenGL thread never waits for the message thread
        gl.setRenderer(this);
        gl.attachTo(*this);
        all.add(this);
        startTimerHz(rate);
    }
    ~Faceplate() override {
        stopTimer();
        all.removeFirstMatchingValue(this);
        gl.detach();
    }

    void paint(juce::Graphics& g) override {
        auto color = [](faceplate::Rgb c, float a = 1) { return juce::Colour::fromFloatRGBA(c[0], c[1], c[2], a); };
        if (!plain) return g.fillAll(color(face.scenes[0].bg)); // motion belongs to the OpenGL thread
        const faceplate::Look look(face, motion);
        g.fillAll(color(look.bg));
        for (auto& cell : faceplate::placeArt(face, glyphs, motion, look.bg, look.fg, float(getWidth()), float(getHeight()))) {
            const auto &p = cell[0], &q = cell[2];
            const int x = juce::roundToInt(p.x), y = juce::roundToInt(p.y);
            g.setColour(color({ p.r, p.g, p.b }, p.a));
            g.drawImage(glyphs.image, x, y, juce::roundToInt(q.x) - x, juce::roundToInt(q.y) - y, juce::roundToInt(p.u * glyphs.image.getWidth()),
                        juce::roundToInt(p.v * glyphs.image.getHeight()), faceplate::Glyphs::W, faceplate::Glyphs::H, true);
        }
    }

private:
    static constexpr int rate = 30;

    void newOpenGLContextCreated() override {
        ++compiling;
        gl.setSwapInterval(0); // all windows share one OpenGL thread; the timer sets the pace
        painter = std::make_unique<faceplate::Painter>(gl, face, glyphs);
        if (painter->error.isNotEmpty()) { problem = painter->error; broken = true; }
        ++frames;
        --compiling;
    }
    void renderOpenGL() override {
        if (painter == nullptr || broken) return;
        advance();
        GLint area[4], screen = 0;
        juce::gl::glGetIntegerv(juce::gl::GL_VIEWPORT, area);
        juce::gl::glGetIntegerv(juce::gl::GL_DRAW_FRAMEBUFFER_BINDING, &screen);
        if (area[2] > 0 && area[3] > 0) painter->draw(motion, area[2], area[3], GLuint(screen));
        ++frames;
    }
    void openGLContextClosing() override { painter.reset(); }

    // called on the OpenGL thread, or on the message thread once OpenGL is off
    void advance() {
        const double now = juce::Time::getMillisecondCounterHiRes();
        motion.step(live, lastStep > 0 ? float(now - lastStep) / 1000 : 0.f);
        lastStep = now;
    }

    void timerCallback() override {
        const bool showing = isShowing() && !getLocalBounds().isEmpty();
        if (showing != wasShowing) { wasShowing = showing; waited = 0; startTimerHz(showing ? rate : 4); }
        if (!showing) return;
        if (plain) { advance(); repaint(); return; }
        const int drawn = frames;
        if (drawn != seen) { waited = 0; alive = true; }
        else if (compiling == 0) ++waited; // the one OpenGL thread has no time for us while it compiles
        seen = drawn;
        if (broken) drawPlain(problem);
        else if (waited > rate / 3 && alive) startAgain();
        else if (waited > 3 * rate) drawPlain("OpenGL 3.2 is not available");
        else gl.triggerRepaint();
    }
    // On Linux JUCE ends the EGL display of the whole process when one window closes, and the others stop.
    // Starting them all again brings them back; one at a time they would only stop each other.
    static void startAgain() {
        for (auto* f : all) f->gl.detach();
        for (auto* f : all) { f->alive = false; if (!f->plain) f->gl.attachTo(*f); }
    }
    void drawPlain(const juce::String& why) {
        gl.detach();
        plain = true;
        juce::Logger::writeToLog("Faceplate: drawing without OpenGL. " + why);
        repaint();
    }

    const Live& live;
    const faceplate::Face face;
    const faceplate::Glyphs glyphs;
    faceplate::Motion motion;
    double lastStep = 0;
    std::unique_ptr<faceplate::Painter> painter;
    juce::String problem;
    std::atomic<bool> broken { false };
    std::atomic<int> frames { 0 };
    inline static std::atomic<int> compiling { 0 };
    inline static juce::Array<Faceplate*> all; // message thread only
    bool plain = false, wasShowing = true, alive = false;
    int seen = 0, waited = 0;
    juce::OpenGLContext gl; // last, so it is gone before anything it draws
    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR(Faceplate)
};
