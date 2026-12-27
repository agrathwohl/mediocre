// Draws faces made from real movements (docs/mahler-stott/assets/mvt1..3.json) with made-up sound values, saves them as PNG and checks them.
// Needs a display (Xvfb is enough) and ImageMagick for the pictures of the windows.
// Usage: face_test <folder for the PNGs> <mvt1.json> <mvt2.json> <mvt3.json> [face.json ...] [--without-opengl]
#include "../engine/Faceplate.h"
#include <ctime>
#include <iostream>
#include <malloc.h>
using namespace juce;
using namespace faceplate;

static int failures = 0;
static void check(bool ok, const String& what) {
    std::cout << (ok ? "ok    " : "FAIL  ") << what << std::endl;
    failures += !ok;
}
static File out;
static void save(const Image& image, const String& name) {
    const auto file = out.getChildFile(name + ".png");
    file.deleteFile();
    FileOutputStream stream(file);
    PNGImageFormat().writeImageToStream(image, stream);
}
static double difference(const Image& a, const Image& b) {
    double sum = 0;
    for (int y = 0; y < a.getHeight(); ++y)
        for (int x = 0; x < a.getWidth(); ++x) {
            const auto p = a.getPixelAt(x, y), q = b.getPixelAt(x, y);
            sum += std::abs(p.getRed() - q.getRed()) + std::abs(p.getGreen() - q.getGreen()) + std::abs(p.getBlue() - q.getBlue());
        }
    return sum / (3.0 * a.getWidth() * a.getHeight());
}
static int colours(const Image& a) {
    std::set<uint32> seen;
    for (int y = 0; y < a.getHeight(); y += 2) for (int x = 0; x < a.getWidth(); x += 2) seen.insert(a.getPixelAt(x, y).getARGB());
    return int(seen.size());
}

static var object(std::initializer_list<std::pair<const char*, var>> fields) {
    auto* o = new DynamicObject();
    for (auto& [k, v] : fields) o->setProperty(k, v);
    return o;
}
static var sceneFrom(const var& movement, int state, double morph) {
    const auto& s = movement["ghostty"]["timeline"][state];
    auto* palette = new DynamicObject();
    if (auto* list = s["palette"].getArray()) for (auto& p : *list) palette->setProperty(p["index"].toString(), p["color"]);
    return object({ { "morph", morph }, { "label", s["label"] }, { "background", s["backgroundShader"] }, { "text", s["textShader"] },
                    { "bg", s["background"] }, { "fg", s["foreground"] }, { "cursor", s["cursor"] }, { "palette", palette } });
}
static var artFrom(const var& movement, const String& id, const char* motion, double from, double to, const char* color = "") {
    for (auto& p : movement["choreography"]["templates"]["objects"].getDynamicObject()->getProperties())
        if (p.name.toString().endsWith(id))
            return object({ { "name", id }, { "shape", p.value["shape"] }, { "color", color }, { "motion", motion }, { "morph", Array<var> { from, to } } });
    check(false, "art " + id);
    return {};
}
static var faceFrom(const var& movement, Array<var> scenes, Array<var> art) {
    return object({ { "scenes", scenes }, { "shaders", movement["ghostty"]["shaders"] }, { "art", art } });
}

struct Sound { const char* name; float rms, onset, morph; bool hit; };

// Runs its checks on the OpenGL thread of a real window, drawing into a buffer of its own.
struct Bench : Component, OpenGLRenderer {
    std::vector<std::pair<String, var>> faces, states;
    OpenGLContext gl;
    WaitableEvent done;
    int w = 700, h = 260;

    Bench() {
        gl.setPreferredVersion({ 3, 2 });
        gl.setPreferredProfile(OpenGLProfile::core);
        gl.setComponentPaintingEnabled(false);
        gl.setRenderer(this);
        setSize(200, 100);
    }
    ~Bench() override { gl.detach(); }
    void openGLContextClosing() override {}
    void renderOpenGL() override {}

    Image read(GLuint buffer) {
        std::vector<uint8> bytes(size_t(w * h * 4));
        gl::glBindFramebuffer(gl::GL_FRAMEBUFFER, buffer);
        gl::glReadPixels(0, 0, w, h, gl::GL_RGBA, gl::GL_UNSIGNED_BYTE, bytes.data());
        Image image(Image::RGB, w, h, false);
        for (int y = 0; y < h; ++y) for (int x = 0; x < w; ++x) {
            const auto* p = &bytes[size_t(((h - 1 - y) * w + x) * 4)];
            image.setPixelAt(x, y, Colour(p[0], p[1], p[2]));
        }
        return image;
    }
    // two seconds of sound, the hit just before the picture
    Image play(Painter& painter, Motion& m, Sound s, GLuint buffer, double* ms = nullptr) {
        Live live;
        live.hits = m.hits; live.rms = s.rms; live.morph = s.morph;
        for (int i = 0; i < 60; ++i) m.step(live, 1 / 30.f);
        if (s.hit) { ++live.hits; live.onset = 1; }
        m.step(live, 1 / 30.f);
        painter.draw(m, w, h, buffer);
        gl::glFinish();
        if (ms != nullptr) {
            const double start = Time::getMillisecondCounterHiRes();
            for (int i = 0; i < 20; ++i) { m.step(live, 1 / 30.f); painter.draw(m, w, h, buffer); gl::glFinish(); }
            *ms = (Time::getMillisecondCounterHiRes() - start) / 20;
        }
        return read(buffer);
    }
    void newOpenGLContextCreated() override {
        using namespace juce::gl;
        std::cout << glGetString(GL_RENDERER) << ", OpenGL " << glGetString(GL_VERSION) << std::endl;
        GLuint texture, buffer;
        glGenTextures(1, &texture); glGenFramebuffers(1, &buffer);
        glBindTexture(GL_TEXTURE_2D, texture);
        glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, w, h, 0, GL_RGBA, GL_UNSIGNED_BYTE, nullptr);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
        glBindFramebuffer(GL_FRAMEBUFFER, buffer);
        glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, texture, 0);

        for (auto& [name, json] : states) { // every shader of every movement
            const Face face(json);
            const Glyphs glyphs(face);
            Painter painter(gl, face, glyphs);
            check(painter.error.isEmpty(), name + ": " + String(face.shaders.size()) + " shaders compile " + painter.error);
            for (size_t i = 0; i < face.scenes.size(); ++i) {
                Motion m;
                double ms = 0;
                const auto& s = face.scenes[i];
                const auto image = play(painter, m, { "", .2f, 0, s.morph, false }, buffer, &ms);
                save(image, name + "_state" + String(int(i)));
                check(glGetError() == GL_NO_ERROR && colours(image) > 3, name + " " + s.background + " + " + s.text + ": " + String(colours(image)) + " colours, " + String(ms, 1) + " ms");
            }
        }
        for (auto& [name, json] : faces) {
            const Face face(json);
            const Glyphs glyphs(face);
            Painter painter(gl, face, glyphs);
            check(painter.error.isEmpty(), name + " compiles " + painter.error);
            std::map<String, Image> images;
            for (auto s : { Sound { "silence", 0, 0, 0, false }, { "steady", .25f, 0, 0, false }, { "hit", .25f, 1, 0, true }, { "morph25", .2f, 0, .25f, false },
                            { "morph50", .2f, 0, .5f, false }, { "morph75", .2f, 0, .75f, false }, { "morph100", .2f, 0, 1, false }, { "morph100hit", .5f, 1, 1, true } }) {
                Motion m; // the same start for each, so only the sound can make a difference
                double ms = 0;
                images[s.name] = play(painter, m, s, buffer, &ms);
                Motion again;
                images[s.name] = play(painter, again, s, buffer);
                save(images[s.name], name + "_" + s.name);
                std::cout << "      " << name << " " << s.name << ": " << String(ms, 1) << " ms a frame" << std::endl;
            }
            auto differ = [&](const char* a, const char* b) {
                const double d = difference(images[a], images[b]);
                check(d > 1, name + ": " + a + " and " + b + " differ by " + String(d, 1) + " of 255");
            };
            differ("silence", "hit"); differ("steady", "hit"); differ("morph100", "morph100hit");
            differ("silence", "morph50"); differ("morph50", "morph100"); differ("silence", "morph100");
            Motion m;
            const auto one = play(painter, m, { "", 0, 0, 0, false }, buffer), two = play(painter, m, { "", 0, 0, 0, false }, buffer);
            check(difference(one, two) > .02, name + ": silence still moves (" + String(difference(one, two), 2) + ")");
            check(glGetError() == GL_NO_ERROR, name + ": no OpenGL error");
        }
        glDeleteFramebuffers(1, &buffer);
        glDeleteTextures(1, &texture);
        done.signal();
    }
};

static void wait(int ms) { MessageManager::getInstance()->runDispatchLoopUntil(ms); }
static double load() {
    const auto start = std::clock();
    wait(2000);
    return double(std::clock() - start) / CLOCKS_PER_SEC / 2;
}
static int64 memory() {
    malloc_trim(0);
    StringArray f;
    f.addTokens(File("/proc/self/statm").loadFileAsString(), " ", "");
    return f[1].getLargeIntValue() * 4 / 1024;
}
static Image seen(Component& c) { // what is on the screen, OpenGL included
    const auto file = File::createTempFile("png");
    ChildProcess shot;
    shot.start("import -window root " + file.getFullPathName());
    shot.waitForProcessToFinish(10000);
    const auto image = ImageFileFormat::loadFrom(file).getClippedImage(c.getScreenBounds());
    file.deleteFile();
    return image;
}
static std::unique_ptr<Faceplate> open(const Live& live, const var& face, int x, int y) {
    auto p = std::make_unique<Faceplate>(live, face);
    p->setBounds(x, y, 700, 260);
    p->addToDesktop(ComponentPeer::windowIsTemporary);
    p->setVisible(true);
    return p;
}

struct Log : Logger { StringArray lines; void logMessage(const String& s) override { lines.add(s); std::cout << "      log: " << s.upToFirstOccurrenceOf("\n", false, false) << std::endl; } };

int main(int argc, char** argv) {
    ScopedJuceInitialiser_GUI gui;
    Log log;
    Logger::setCurrentLogger(&log);
    const bool withoutOpenGL = String(argv[argc - 1]) == "--without-opengl"; // run with __EGL_VENDOR_LIBRARY_FILENAMES=none
    argc -= withoutOpenGL;
    const auto here = File::getCurrentWorkingDirectory();
    out = here.getChildFile(argv[1]);
    out.createDirectory();
    var m[3];
    for (int i = 0; i < 3; ++i) m[i] = JSON::parse(here.getChildFile(argv[2 + i]));

    std::vector<std::pair<String, var>> faces {
        { "march", faceFrom(m[0], { sceneFrom(m[0], 0, 0), sceneFrom(m[0], 3, .5), sceneFrom(m[0], 12, 1) },
            { artFrom(m[0], "p9mwezfj0", "breathe", 0, .6), artFrom(m[0], "88nlqpxx9", "breathe", .6, 1), artFrom(m[0], "275pmjvty", "strike", 0, 1) }) },
        { "tape", faceFrom(m[1], { sceneFrom(m[1], 0, 0), sceneFrom(m[1], 11, .5), sceneFrom(m[1], 20, 1) },
            { artFrom(m[1], "1yxsgtlkc", "sink", 0, 1), artFrom(m[1], "h3h57pskp", "drift", 0, .5), artFrom(m[1], "tty5ii7x9", "sag", .5, 1) }) },
        { "ascent", faceFrom(m[2], { sceneFrom(m[2], 0, 0), sceneFrom(m[2], 9, .5), sceneFrom(m[2], 15, 1) },
            { artFrom(m[2], "hfb1v49es", "breathe", 0, .4), artFrom(m[2], "vj4hfra7a", "sag", .4, .8), artFrom(m[2], "186oj44fu", "breathe", .8, 1), artFrom(m[2], "cvkevmdrx", "strike", .8, 1) }) },
    };
    for (int i = 5; i < argc; ++i) faces.push_back({ here.getChildFile(argv[i]).getParentDirectory().getFileName(), JSON::parse(here.getChildFile(argv[i])) });
    Live live;
    if (withoutOpenGL) {
        auto w = open(live, faces[0].second, 0, 0);
        wait(5000);
        save(w->createComponentSnapshot(w->getLocalBounds()), "without_opengl");
        check(log.lines.size() == 1 && log.lines[0].contains("not available"), "without OpenGL: one line in the log");
        check(colours(w->createComponentSnapshot(w->getLocalBounds())) > 8, "without OpenGL: the art is drawn");
        Logger::setCurrentLogger(nullptr);
        return failures != 0;
    }
    {
        Bench bench;
        bench.faces = faces;
        for (int i = 0; i < 3; ++i) {
            Array<var> scenes;
            StringArray have;
            const auto& timeline = *m[i]["ghostty"]["timeline"].getArray();
            for (int s = 0; s < timeline.size(); ++s) {
                const bool fresh = have.addIfNotAlreadyThere(timeline[s]["backgroundShader"].toString()) | have.addIfNotAlreadyThere(timeline[s]["textShader"].toString());
                if (fresh) scenes.add(sceneFrom(m[i], s, 0));
            }
            for (int s = 0; s < scenes.size(); ++s) scenes[s].getDynamicObject()->setProperty("morph", double(s) / (scenes.size() - 1));
            const char* id[] = { "p9mwezfj0", "1yxsgtlkc", "vj4hfra7a" };
            bench.states.push_back({ "mvt" + String(i + 1), faceFrom(m[i], scenes, { artFrom(m[i], id[i], "still", 0, 1) }) });
        }
        bench.addToDesktop(ComponentPeer::windowIsTemporary);
        bench.setVisible(true);
        bench.gl.attachTo(bench);
        while (!bench.done.wait(0)) wait(20);
    }

    { // three windows at once; closing one must not hurt the others
        live.rms = .3f;
        std::vector<std::unique_ptr<Faceplate>> windows;
        for (int i = 0; i < 3; ++i) windows.push_back(open(live, faces[size_t(i)].second, 0, i * 262));
        wait(1500);
        for (int i = 0; i < 3; ++i) {
            const auto before = seen(*windows[size_t(i)]);
            wait(500);
            const auto after = seen(*windows[size_t(i)]);
            save(after, "window" + String(i));
            check(colours(after) > 50 && difference(before, after) > .02, "window " + String(i) + " of three draws and moves");
        }
        windows.erase(windows.begin());
        wait(1500);
        const auto before = seen(*windows[0]);
        wait(600);
        check(difference(before, seen(*windows[0])) > .02, "the second window goes on after the first is closed");
        windows[0]->setSize(500, 180);
        wait(500);
        save(seen(*windows[0]), "resized");
        check(colours(seen(*windows[0])) > 50, "draws after a change of size");
        for (auto& w : windows) w->setVisible(false);
        wait(500);
        const double hidden = load();
        for (auto& w : windows) w->setVisible(true);
        wait(1500);
        const auto shown = seen(*windows[1]);
        wait(500);
        check(difference(shown, seen(*windows[1])) > .02, "draws again when shown again");
        const double visible = load();
        windows.clear();
        const double none = load();
        check(hidden < none + .03, "processor use, percent of one core: no window " + String(none * 100, 1) + ", two hidden " + String(hidden * 100, 1) + ", two shown " + String(visible * 100, 1));
    }
    int64 start = 0;
    for (int i = 0; i < 70; ++i) { // the first 20 only fill the driver's caches
        auto w = open(live, faces[size_t(i % 3)].second, 0, 0);
        wait(i % 5 == 0 ? 0 : 150);
        if (i == 19) start = memory();
    }
    check(memory() - start < 40, "50 times opened and closed, memory " + String(start) + " -> " + String(memory()) + " MB");
    check(log.lines.isEmpty(), "OpenGL was used every time");

    { // a shader that does not compile: the art is drawn without OpenGL, one line in the log
        auto broken = JSON::parse(JSON::toString(faces[0].second));
        broken["shaders"].getDynamicObject()->setProperty("dry-room", "void mainImage(out vec4 c,in vec2 p){c=nothing;}");
        auto w = open(live, broken, 0, 0);
        for (int i = 0; i < 100 && log.lines.isEmpty(); ++i) wait(100);
        wait(500);
        const auto before = w->createComponentSnapshot(w->getLocalBounds());
        ++live.hits;
        live.rms = .8f;
        wait(150);
        const auto after = w->createComponentSnapshot(w->getLocalBounds());
        save(after, "plain");
        check(log.lines.size() == 1, "one line in the log: " + String(log.lines.size()));
        check(difference(before, after) > .5 && colours(after) > 8, "the plain drawing shows the art and moves");
    }
    Logger::setCurrentLogger(nullptr);
    std::cout << (failures == 0 ? "all passed" : String(failures) + " failed") << std::endl;
    return failures != 0;
}
