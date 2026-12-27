// The three live numbers the audio thread hands to the window. Written with plain atomics, so neither side ever waits.
#pragma once
#include <atomic>
struct Live {
    std::atomic<float> rms{0};        // loudness of the output now, 0..1
    std::atomic<float> onset{0};      // jumps to 1 when a note or hit starts, then falls to 0 in about a third of a second
    std::atomic<float> morph{0};      // how far the sound has changed from its first state to its last, 0..1
    std::atomic<unsigned> hits{0};    // counts every note or hit, so the window can never miss one between frames
    static_assert(std::atomic<float>::is_always_lock_free);
};
