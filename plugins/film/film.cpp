// Records a plugin: plays a script through the real plugin code and saves the sound and every picture of its window.
// film script.json OUT_DIR   script: {"seconds":8,"notes":[[start,length,key,velocity]],"knobs":[[from,to,"id",value,value]],"input":"in.wav","tempo":120}
#include <deque>
#define JucePlugin_Name bound::setup.name
#include "../engine/Plugin.cpp"
using namespace faceplate;
struct Film : OpenGLRenderer {
    var script; File out; Proc proc; std::unique_ptr<AudioProcessorEditor> ed{ proc.createEditor() }; std::deque<Live> seen; WaitableEvent done; OpenGLContext gl;
    static constexpr double sr = 48000; static constexpr int fps = 30, S = 2, per = (int)sr / fps;
    struct Clock : AudioPlayHead { double beat = 0, bpm = 120; Optional<PositionInfo> getPosition() const override { PositionInfo p; p.setIsPlaying(true); p.setBpm(bpm); p.setPpqPosition(beat); p.setTimeSignature(TimeSignature{ 4, 4 }); return p; } } clock;
    int frames = 0; std::vector<Image> below;
    void play() {                                                     // sound first, one picture's worth at a time
        const double secs = script["seconds"]; frames = (int)(secs * fps); clock.bpm = script.getProperty("tempo", 120); proc.setPlayHead(&clock); proc.setRateAndBufferSizeDetails(sr, per); proc.prepareToPlay(sr, per);
        AudioBuffer<float> all(2, frames * per), in(2, frames * per); in.clear(); AudioFormatManager fm; fm.registerBasicFormats();
        if (script["input"].toString().isNotEmpty()) { std::unique_ptr<AudioFormatReader> r(fm.createReaderFor(File::getCurrentWorkingDirectory().getChildFile(script["input"].toString()))); r->read(&in, 0, jmin((int)r->lengthInSamples, in.getNumSamples()), 0, true, true); }
        for (int f = 0; f < frames; ++f) {
            const double t = f / (double)fps, t1 = (f + 1) / (double)fps; MidiBuffer m; clock.beat = t * clock.bpm / 60;
            for (auto& k : *script["knobs"].getArray()) if (t >= (double)k[0] && t <= (double)k[1] + 1. / fps) { auto* p = proc.st.getParameter(k[2].toString()); const double a = jlimit(0., 1., (t - (double)k[0]) / jmax(1e-6, (double)k[1] - (double)k[0])); p->setValueNotifyingHost(p->convertTo0to1((float)((double)k[3] + a * ((double)k[4] - (double)k[3])))); }
            for (auto& n : *script["notes"].getArray()) { const double a = n[0], b = a + (double)n[1]; if (a >= t && a < t1) m.addEvent(MidiMessage::noteOn(1, (int)n[2], (uint8)(int)n[3]), (int)((a - t) * sr)); if (b >= t && b < t1) m.addEvent(MidiMessage::noteOff(1, (int)n[2]), (int)((b - t) * sr)); }
            AudioBuffer<float> b(2, per); for (int c = 0; c < 2; ++c) b.copyFrom(c, 0, in, c, f * per, per); proc.processBlock(b, m); for (int c = 0; c < 2; ++c) all.copyFrom(c, f * per, b, c, 0, per);
            auto& l = seen.emplace_back(); l.rms = proc.live.rms.load(); l.onset = proc.live.onset.load(); l.morph = proc.live.morph.load(); l.hits = proc.live.hits.load();
            MessageManager::getInstance()->runDispatchLoopUntil(5); below.push_back(ed->createComponentSnapshot(ed->getLocalBounds(), true, (float)S));
        }
        out.getChildFile("sound.wav").deleteFile(); std::unique_ptr<OutputStream> o = out.getChildFile("sound.wav").createOutputStream(); WavAudioFormat wav; auto w = wav.createWriterFor(o, AudioFormatWriterOptions{}.withSampleRate(sr).withNumChannels(2).withBitsPerSample(24)); w->writeFromAudioSampleBuffer(all, 0, all.getNumSamples());
    }
    void newOpenGLContextCreated() override {
        using namespace juce::gl; auto [d, n] = resource("face.json"); const Face face(JSON::parse(String::fromUTF8(d, n))); const Glyphs glyphs(face); Painter painter(gl, face, glyphs); if (painter.error.isNotEmpty()) std::cout << painter.error << std::endl;
        Component* plate = nullptr; for (auto* c : ed->getChildren()) if (dynamic_cast<Faceplate*>(c)) plate = c; const int w = plate->getWidth() * S, h = plate->getHeight() * S;
        GLuint tex, buf; glGenTextures(1, &tex); glGenFramebuffers(1, &buf); glBindTexture(GL_TEXTURE_2D, tex); glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, w, h, 0, GL_RGBA, GL_UNSIGNED_BYTE, nullptr); glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST); glBindFramebuffer(GL_FRAMEBUFFER, buf); glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, tex, 0);
        Motion m; MemoryBlock px((size_t)(w * h * 4));
        for (int f = 0; f < frames; ++f) {
            m.step(seen[(size_t)f], 1.f / fps); painter.draw(m, w, h, buf); glBindFramebuffer(GL_FRAMEBUFFER, buf); glReadPixels(0, 0, w, h, GL_RGBA, GL_UNSIGNED_BYTE, px.getData());
            Image& im = below[(size_t)f]; { Image::BitmapData d2(im, Image::BitmapData::writeOnly); const auto* s = (const uint8*)px.getData(); for (int y = 0; y < h; ++y) for (int x = 0; x < w; ++x) { const auto* q = s + 4 * ((h - 1 - y) * w + x); d2.setPixelColour(x + plate->getX() * S, y + plate->getY() * S, Colour(q[0], q[1], q[2])); } }
            FileOutputStream o(out.getChildFile(String(f).paddedLeft('0', 5) + ".jpg")); o.setPosition(0); o.truncate(); JPEGImageFormat j; j.setQuality(.95f); j.writeImageToStream(im, o); im = {};
        }
        done.signal();
    }
    void renderOpenGL() override {} void openGLContextClosing() override {}
};
int main(int, char** a) {
    ScopedJuceInitialiser_GUI gui; Film f; f.script = JSON::parse(File::getCurrentWorkingDirectory().getChildFile(a[1])); f.out = File::getCurrentWorkingDirectory().getChildFile(a[2]); f.out.createDirectory(); f.play();
    Component c; c.setBounds(0, 0, 64, 64); f.gl.setPreferredVersion({ 3, 2 }); f.gl.setPreferredProfile(OpenGLProfile::core); f.gl.setRenderer(&f); c.addToDesktop(0); c.setVisible(true); f.gl.attachTo(c); while (!f.done.wait(0)) MessageManager::getInstance()->runDispatchLoopUntil(20); f.gl.detach(); f.ed.reset(); return 0;
}
