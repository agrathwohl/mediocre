// The JUCE body around Engine.h. The same file for every plugin: bound.h and face.json make them different.
#include <juce_audio_utils/juce_audio_utils.h>
#include "BinaryData.h"
#include "Engine.h"
#include "Faceplate.h"
using namespace juce;

static std::pair<const char*, int> resource(const String& file) {
    for (int i = 0; i < BinaryData::namedResourceListSize; ++i) if (file == BinaryData::originalFilenames[i]) { int n = 0; auto* d = BinaryData::getNamedResource(BinaryData::namedResourceList[i], n); return { d, n }; }
    return { nullptr, 0 };
}
struct Samples {                                    // decoded once and shared by every copy of the plugin in the host
    std::vector<AudioBuffer<float>> keep; std::vector<rt::Buf> bufs;
    Samples() {
        for (auto& z : bound::zones) {
            auto [d, n] = resource(z.file); std::unique_ptr<AudioFormatReader> r(WavAudioFormat().createReaderFor(new MemoryInputStream(d, (size_t)n, false), true)); const int fr = (int)r->lengthInSamples;
            AudioBuffer<float> b(2, fr), x(1, fr * 2); r->read(&b, 0, fr, 0, true, true); for (int s = 0; s < fr; ++s) for (int c = 0; c < 2; ++c) x.setSample(0, 2 * s + c, b.getSample(c, s));
            keep.push_back(std::move(x)); bufs.push_back({ keep.back().getReadPointer(0), fr, 2, (float)r->sampleRate });
        }
        bufs.push_back({});
    }
};

class Proc : public AudioProcessor {
public:
    AudioProcessorValueTreeState st; Live live;
    Proc() : AudioProcessor(buses()), st(*this, nullptr, "S", layout()) { for (auto& k : bound::knobs) vals.push_back(st.getRawParameterValue(k.id)); delay(48000); }
    void delay(double sr) { setLatencySamples(Engine::N + roundToInt(bound::latency * sr)); }
    static BusesProperties buses() { auto b = BusesProperties().withOutput("Out", AudioChannelSet::stereo()); if (bound::setup.fx) b = b.withInput("In", AudioChannelSet::stereo()); return bound::sidechain ? b.withInput("Sidechain", AudioChannelSet::stereo()) : b; }
    static AudioProcessorValueTreeState::ParameterLayout layout() {
        AudioProcessorValueTreeState::ParameterLayout l;
        for (auto& k : bound::knobs) l.add(std::make_unique<AudioParameterFloat>(ParameterID{ k.id, 1 }, String::fromUTF8(k.name), NormalisableRange<float>(k.lo, k.hi, k.step, k.skew), k.def, AudioParameterFloatAttributes().withLabel(k.unit)));
        return l;
    }
    void prepareToPlay(double sr, int) override { eng = std::make_unique<Engine>(sr, samples->bufs.data()); eng->live = &live; delay(sr); }
    void releaseResources() override {}
    double getTailLengthSeconds() const override { return bound::tail; }
    void processBlock(AudioBuffer<float>& b, MidiBuffer& m) override {
        ScopedNoDenormals flush; if (!eng) { b.clear(); return; }
        for (size_t i = 0; i < vals.size(); ++i) eng->setKnob((int)i, vals[i]->load(std::memory_order_relaxed));
        for (const auto e : m) if (e.numBytes <= 3) eng->midi(e.samplePosition, e.data[0], e.numBytes > 1 ? e.data[1] : 0, e.numBytes > 2 ? e.data[2] : 0);
        if (bound::setup.strikeKnob >= 0) if (auto* h = getPlayHead()) if (auto p = h->getPosition()) {
            const auto sig = p->getTimeSignature().orFallback(AudioPlayHead::TimeSignature{}); eng->transport(p->getIsPlaying() && p->getPpqPosition().hasValue(), p->getPpqPosition().orFallback(0), p->getBpm().orFallback(120) / 60 / getSampleRate(), 4.0 * sig.numerator / sig.denominator);
        }
        auto* l = b.getWritePointer(0); auto* r = b.getWritePointer(1); const float *sl = nullptr, *sr = nullptr;
        if (bound::sidechain) if (auto* bus = getBus(true, 1)) if (bus->isEnabled()) { auto s = getBusBuffer(b, true, 1); if (s.getNumChannels()) { sl = s.getReadPointer(0); sr = s.getReadPointer(s.getNumChannels() - 1); } }
        eng->process(bound::setup.fx ? l : nullptr, r, l, r, b.getNumSamples(), sl, sr);
    }
    AudioProcessorEditor* createEditor() override; bool hasEditor() const override { return true; }
    const String getName() const override { return JucePlugin_Name; } bool acceptsMidi() const override { return bound::setup.voices > 0 && !std::is_same_v<bound::Voice, NoSynth>; } bool producesMidi() const override { return false; }
    int getNumPrograms() override { return 1; } int getCurrentProgram() override { return 0; } void setCurrentProgram(int) override {} const String getProgramName(int) override { return {}; } void changeProgramName(int, const String&) override {}
    void getStateInformation(MemoryBlock& d) override { if (auto x = st.copyState().createXml()) copyXmlToBinary(*x, d); }
    void setStateInformation(const void* d, int n) override { if (auto x = getXmlFromBinary(d, n)) if (x->hasTagName(st.state.getType())) st.replaceState(ValueTree::fromXml(*x)); }
    bool isBusesLayoutSupported(const BusesLayout& l) const override {
        if (bound::sidechain && l.inputBuses.size() > 1) if (auto s = l.getChannelSet(true, 1); !s.isDisabled() && s != AudioChannelSet::mono() && s != AudioChannelSet::stereo()) return false;
        return l.getMainOutputChannelSet() == AudioChannelSet::stereo() && (!bound::setup.fx || l.getMainInputChannelSet() == AudioChannelSet::stereo()); }
private:
    SharedResourcePointer<Samples> samples; std::unique_ptr<Engine> eng; std::vector<std::atomic<float>*> vals;
};

// The colours of the window come from the first scene of the face, so the knobs belong to the picture above them.
struct Ink { Colour back, text, mark; Ink(const var& f) { const auto s = f["scenes"][0]; auto c = [&](const char* k, const char* d) { return Colour::fromString("ff" + s.getProperty(k, d).toString().trimCharactersAtStart("#")); };
    back = c("bg", "#171411"); text = c("fg", "#efe7da"); mark = c("cursor", "#e8a33d"); if (text.getPerceivedBrightness() < back.getPerceivedBrightness()) std::swap(text, back);
    auto far = [&](Colour x) { return std::abs(x.getPerceivedBrightness() - back.getPerceivedBrightness()) > .25f; }; if (!far(text)) text = Colour(0xffefe7da); if (!far(mark)) mark = text; } };
class Look : public LookAndFeel_V4 {
public:
    Ink ink; Look(const Ink& i) : ink(i) {}
    void drawRotarySlider(Graphics& g, int x, int y, int w, int h, float p, float a0, float a1, Slider&) override {
        auto r = Rectangle<int>(x, y, w, h).toFloat().reduced(8); const float R = jmin(r.getWidth(), r.getHeight()) / 2, a = a0 + p * (a1 - a0); const auto c = r.getCentre();
        Path t, v; t.addCentredArc(c.x, c.y, R, R, 0, a0, a1, true); v.addCentredArc(c.x, c.y, R, R, 0, a0, a, true);
        g.setColour(ink.text.withAlpha(.18f)); g.strokePath(t, PathStrokeType(3)); g.setColour(ink.mark); g.strokePath(v, PathStrokeType(3));
        g.setColour(ink.text); g.drawLine(Line<float>(c.getPointOnCircumference(R * .35f, a), c.getPointOnCircumference(R * .78f, a)), 2.5f);
    }
};
class Ed : public AudioProcessorEditor {
    static var readFace() { auto [d, n] = resource("face.json"); return JSON::parse(String::fromUTF8(d, n)); }
    Proc& p; var faceData = readFace(); Ink ink{ faceData }; Look lf{ ink }; Faceplate face; OwnedArray<Slider> s; OwnedArray<Label> l; OwnedArray<AudioProcessorValueTreeState::SliderAttachment> at;
    static constexpr int head = 48, plate = 260, dials = 150;
public:
    Ed(Proc& q) : AudioProcessorEditor(q), p(q), face(q.live, faceData) {
        addAndMakeVisible(face);
        for (auto& k : bound::knobs) {
            auto* x = s.add(new Slider(Slider::RotaryHorizontalVerticalDrag, Slider::TextBoxBelow)); x->setLookAndFeel(&lf); x->setTextBoxStyle(Slider::TextBoxBelow, false, 90, 20);
            x->setColour(Slider::textBoxOutlineColourId, Colours::transparentBlack); x->setColour(Slider::textBoxTextColourId, ink.text.withAlpha(.75f)); addAndMakeVisible(x);
            at.add(new AudioProcessorValueTreeState::SliderAttachment(p.st, k.id, *x));
            const int places = k.step >= 1 || k.hi - k.lo > 40 ? 0 : 2; const String unit = k.unit; x->textFromValueFunction = [places, unit](double v) { return String(v, places) + (unit.isEmpty() ? "" : " " + unit); }; x->updateText();
            auto* n = l.add(new Label({}, String::fromUTF8(k.name))); n->setJustificationType(Justification::centred); n->setColour(Label::textColourId, ink.text); addAndMakeVisible(n);
        }
        setSize(jmax(700, (int)bound::knobs.size() * 104 + 32), head + plate + dials);
    }
    ~Ed() override { for (auto* x : s) x->setLookAndFeel(nullptr); }
    void paint(Graphics& g) override {
        g.fillAll(ink.back); const auto bar = getLocalBounds().removeFromTop(head).reduced(20, 0);
        g.setColour(ink.text); g.setFont(FontOptions(25.f, Font::bold)); g.drawText(String::fromUTF8(bound::setup.name), bar, Justification::centredLeft);
        g.setColour(ink.text.withAlpha(.6f)); g.setFont(FontOptions(13.f)); g.drawText(String::fromUTF8(bound::setup.from), bar, Justification::centredRight);
    }
    void resized() override { face.setBounds(0, head, getWidth(), plate); const int n = s.size(), w = (getWidth() - 32) / n, y = head + plate; for (int i = 0; i < n; ++i) { l[i]->setBounds(16 + i * w, y + 8, w, 20); s[i]->setBounds(16 + i * w, y + 28, w, 114); } }
};
AudioProcessorEditor* Proc::createEditor() { return new Ed(*this); }
AudioProcessor* JUCE_CALLTYPE createPluginFilter() { return new Proc(); }
