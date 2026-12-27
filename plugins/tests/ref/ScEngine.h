// Runs SuperCollider's own sound engine (scsynth 3.13) inside a plugin. GPLv3.
#pragma once
#include <vector>
#include <cstdint>
#include <string>
struct World;
class ScEngine {
public:
    static constexpr int kBlock = 64;
    ScEngine(double sr, int randSeed);
    ~ScEngine();
    std::vector<std::string> addDef(const void* data, int size);   // gives back the names of its arguments
    void setSample(int bufnum, const float* interleaved, int frames, int channels, double sr);
    void setBus(int bus, float v);
    // args are (name,value) pairs; "at" is an absolute sample position
    struct Arg { const char* name; float v; };
    void newGroup(int64_t at, int id, int target);
    void synth(int64_t at, const char* def, int id, int target, const std::vector<Arg>& args);
    void set(int64_t at, int id, const char* name, float v);
    void freeNode(int64_t at, int id);
    void run(float* const* out, int channels);   // makes one block of 64
    int64_t position() const { return pos; }
    int liveSynths() const;
private:
    void send(int64_t at, const std::vector<char>& msg);
    World* world = nullptr; double sr; int64_t pos = 0;
};
