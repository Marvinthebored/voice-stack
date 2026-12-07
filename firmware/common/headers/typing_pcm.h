#pragma once
#include "typing_pcm_assets.h"
#include <algorithm>
namespace puck_typing {
// Main-loop owned only. No delayed callbacks, heap storage or audio-thread work.
// At most 20ms submitted per tick; existing source ring limited to 20ms.
class Source {
 public:
  template<class Sink> void cancel(Sink &sink) {
    ++generation_; active_ = false; offset_ = 0; sink.stop();
  }
  template<class Sink> void begin(Sink &sink, uint32_t now, uint32_t delay) {
    cancel(sink); active_ = true; due_ = now + delay; clip_ = nullptr;
  }
  template<class Sink> void tick(Sink &sink, uint32_t now, uint32_t random,
                                  uint32_t lo, uint32_t hi) {
    if (!active_ || int32_t(now - due_) < 0) return;
    if (!clip_) { clip_ = &clips[random % 12]; offset_ = 0; }
    const size_t count = std::min(size_t(1920), clip_->size - offset_);
    // A zero-timeout write retains the exact unsent byte offset under backpressure.
    const size_t written = sink.play(clip_->data + offset_, count, 0);
    offset_ += std::min(written, count);
    if (offset_ == clip_->size) {
      clip_ = nullptr;
      due_ = now + (hi > lo ? lo + random % (hi - lo + 1) : lo);
    }
  }
  bool active() const { return active_; }
  uint32_t generation() const { return generation_; }
 private:
  bool active_{false}; uint32_t generation_{0}, due_{0};
  const Clip *clip_{nullptr}; size_t offset_{0};
};
static Source source;
}
