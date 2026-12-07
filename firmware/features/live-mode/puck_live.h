#pragma once
#define PUCK_LIVE_ENABLED 1
// Puck live mode (hot-swap, 16 Nov 2026). Design: projects/voice-assistant/LIVE-HOTSWAP.md, wire format: PROTOCOL.md.
//
// House mode never touches this code except one relaxed atomic load per mic chunk (on_mic) and one compare per
// main-loop tick (idle()). In live mode the puck stays an HA voice satellite (the ESPHome API client is never
// dropped); this controller opens a second, independent audio path:
//   mic (post-AEC 16 kHz s16, the same stream the wake word and Assist use) -> UDP -> live bridge -> Grok
//   Grok 24 kHz s16 -> UDP -> this controller -> x2 linear upsample -> live mixer source (48 kHz) -> speaker
// The speaker output passes the same I2S/TDM path as everything else, so the hardware playback reference (TDM
// slot 1) carries Grok's voice and the AEC keeps cancelling it.
//
// Threading: on_mic() runs in the audio task: lock-free SPSC copy into a preallocated ring, no heap, no logging,
// no blocking. Everything else runs in the main loop (tick() from a 10 ms interval). Memory: two rings allocated
// once at boot (PSRAM on the device, 65 KB in total), never freed; the static object itself is ~150 bytes. One UDP socket, opened on entry and closed on exit.
#include <algorithm>
#include <atomic>
#include <cerrno>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#ifdef ESP_PLATFORM
#include "esp_heap_caps.h"
#include "lwip/sockets.h"
#include "lwip/inet.h"
#else
#include <arpa/inet.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>
#endif

namespace puck_live {

// Exit reasons. 1..6 come from the bridge (PROTOCOL.md); 20+ are local.
enum Exit : int {
  EXIT_NONE = -1, EXIT_USER = 0, EXIT_PHRASE = 1, EXIT_SILENCE = 2, EXIT_PROVIDER = 3, EXIT_GATEWAY = 4,
  EXIT_BUSY = 5, EXIT_BRIDGE_STOP = 6, EXIT_NO_READY = 20, EXIT_BRIDGE_LOST = 21, EXIT_MAX_TIME = 22,
  EXIT_WAKE = 23, EXIT_MUTE = 24, EXIT_HA = 25, EXIT_SOCKET = 26, EXIT_NOMEM = 27,
};
// Failures get the red error flash; deliberate/normal ends get the bye chime.
inline bool exit_is_error(int r) { return (r >= 3 && r <= 6) || r == 20 || r == 21 || r == 26 || r == 27; }
enum Ui : uint8_t { UI_CONNECTING = 0, UI_LISTENING = 1, UI_SPEAKING = 2, UI_CONSULTING = 3 };

constexpr uint8_t MAGIC0 = 0x50, MAGIC1 = 0x4C, VER = 1;
constexpr uint8_t T_HELLO = 'H', T_AUDIO = 'A', T_BYE = 'B', T_PING = 'P', T_READY = 'R', T_FLUSH = 'F', T_KEEP = 'K',
                  T_EXIT = 'X';
constexpr size_t MIC_RING = 16384;       // 512 ms of 16 kHz s16 (power of two: counters may wrap)
constexpr size_t OUT_RING = 48000;       // 1 s of 24 kHz s16
constexpr size_t MIC_PKT = 640;          // 20 ms
constexpr size_t OUT_FRAME = 960;        // 20 ms of 24 kHz
constexpr size_t PREBUFFER = 2880;       // 60 ms of 24 kHz before playback (re)starts
constexpr size_t CONV_IN = 480;          // input samples converted per step (20 ms)
constexpr uint32_t HELLO_EVERY_MS = 500, READY_TIMEOUT_MS = 10000, BRIDGE_TIMEOUT_MS = 4000, PING_EVERY_MS = 1000;
constexpr uint32_t MAX_SESSION_MS = 20u * 60u * 1000u;

class Controller {
 public:
  // ---- boot (main loop, before any mic consumer starts) ----
  bool init(const char *bridge_ip, uint16_t port) {
    if (mic_buf_) return true;
    mic_buf_ = static_cast<uint8_t *>(alloc_(MIC_RING));
    out_buf_ = static_cast<uint8_t *>(alloc_(OUT_RING));
    conv_ = static_cast<uint8_t *>(alloc_(CONV_IN * 4));
    std::memset(&dst_, 0, sizeof(dst_));
    dst_.sin_family = AF_INET;
    dst_.sin_port = htons(port);
    dst_.sin_addr.s_addr = inet_addr(bridge_ip);
    ok_ = mic_buf_ && out_buf_ && conv_;
    return ok_;
  }

  // ---- audio task: called for every mic chunk; must stay allocation/lock/log free ----
  void on_mic(const uint8_t *d, size_t n) {
    if (!capturing_.load(std::memory_order_acquire)) return;
    const uint32_t w = mic_w_.load(std::memory_order_relaxed), r = mic_r_.load(std::memory_order_acquire);
    if (n > MIC_RING - (w - r)) { mic_drops_.fetch_add(1, std::memory_order_relaxed); return; }
    const size_t pos = w % MIC_RING, first = std::min(n, MIC_RING - pos);
    std::memcpy(mic_buf_ + pos, d, first);
    std::memcpy(mic_buf_, d + first, n - first);
    mic_w_.store(w + uint32_t(n), std::memory_order_release);
  }

  // ---- requests (main loop: select set_action, wake word, mute, HA disconnect) ----
  void request_live() { if (ok_ && st_ == OFF) st_ = PENDING; }
  void request_house(int reason = EXIT_USER) {
    if (st_ == PENDING) { st_ = OFF; exit_ = reason; return; }
    if (st_ != OFF) stop_(reason);
  }
  bool idle() const { return st_ == OFF; }
  bool active() const { return st_ == CONNECTING || st_ == LIVE; }  // owns the speaker/mic path
  bool pending() const { return st_ == PENDING; }
  // Suppress false wakes immediately after switching to live mode.
  static constexpr uint32_t WAKE_GRACE_MS = 5000;
  bool in_wake_grace(uint32_t now) const { return active() && now - started_ < WAKE_GRACE_MS; }
  uint8_t ui() const { return st_ == LIVE ? ui_ : uint8_t(UI_CONNECTING); }
  // One-shot events for the YAML glue: -1 = none.
  int take_exit() { int r = exit_; exit_ = EXIT_NONE; return r; }
  bool take_entered() { bool e = entered_; entered_ = false; return e; }

  // ---- main loop, every 10 ms. can_enter: house is idle (no Assist run, no pending turn end). ----
  template<class Sink> void tick(Sink &sink, uint32_t now, bool can_enter, float mic_db, float ref_db) {
    if (st_ == OFF) return;
    if (st_ == PENDING) {
      if (can_enter) start_(now);
      return;
    }
    now_ = now;
    rx_(sink);
    if (st_ == OFF) return;
    tx_mic_(mic_db, ref_db);
    play_(sink);
    if (now - last_ping_ >= PING_EVERY_MS) ping_();
    if (st_ == CONNECTING) {
      if (now - last_hello_ >= HELLO_EVERY_MS) hello_();
      if (now - started_ >= READY_TIMEOUT_MS) stop_(EXIT_NO_READY);
    } else if (now - last_rx_ >= BRIDGE_TIMEOUT_MS) {
      stop_(EXIT_BRIDGE_LOST);
    } else if (now - started_ >= MAX_SESSION_MS) {
      stop_(EXIT_MAX_TIME);
    }
    if (st_ == OFF) stop_sink_(sink);
  }
  // Exit path for the YAML glue after take_exit(): stop the live mixer source (it never times out on its own).
  template<class Sink> void stop_sink_(Sink &sink) { if (sink_running_) { sink.stop(); sink_running_ = false; } }

  // ---- diagnostics ----
  uint32_t mic_drops() const { return mic_drops_.load(std::memory_order_relaxed); }
  uint32_t out_drops() const { return out_drops_; }
  uint32_t underruns() const { return underruns_; }
  uint32_t rx_packets() const { return rx_packets_; }
  uint32_t lost() const { return lost_; }
  uint16_t session() const { return sid_; }

 private:
  enum State : uint8_t { OFF, PENDING, CONNECTING, LIVE };

  static void *alloc_(size_t n) {
#ifdef ESP_PLATFORM
    void *p = heap_caps_malloc(n, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    return p ? p : heap_caps_malloc(n, MALLOC_CAP_8BIT);
#else
    return std::malloc(n);
#endif
  }

  void start_(uint32_t now) {
    sock_ = ::socket(AF_INET, SOCK_DGRAM, 0);
    if (sock_ < 0) { st_ = OFF; exit_ = EXIT_SOCKET; return; }
    int fl = fcntl(sock_, F_GETFL, 0);
    fcntl(sock_, F_SETFL, fl | O_NONBLOCK);
    // connect(): the stack then delivers only datagrams from the bridge address/port.
    if (::connect(sock_, reinterpret_cast<sockaddr *>(&dst_), sizeof(dst_)) < 0) {
      ::close(sock_); sock_ = -1; st_ = OFF; exit_ = EXIT_SOCKET; return;
    }
    sid_ = uint16_t((now * 2654435761u) >> 16) | 1u;
    seq_ = 0; epoch_ = 0; ui_ = UI_CONNECTING;
    out_r_ = out_w_ = 0; conv_len_ = conv_off_ = 0; playing_ = false; prev_ = 0;
    out_drops_ = underruns_ = rx_packets_ = lost_ = 0; have_seq_ = false;
    mic_r_.store(mic_w_.load(std::memory_order_acquire), std::memory_order_release);  // discard stale audio
    capturing_.store(true, std::memory_order_release);
    started_ = last_rx_ = now_ = now;
    last_ping_ = now;
    st_ = CONNECTING;
    entered_ = true;
    hello_();
  }

  void stop_(int reason) {
    capturing_.store(false, std::memory_order_release);
    if (sock_ >= 0) {
      uint8_t p[9]; hdr_(p, T_BYE); p[8] = uint8_t(reason & 0xff);
      ::send(sock_, p, sizeof(p), 0); ::send(sock_, p, sizeof(p), 0);
      ::close(sock_); sock_ = -1;
    }
    st_ = OFF;
    exit_ = reason;
    out_r_ = out_w_ = 0; conv_len_ = conv_off_ = 0; playing_ = false;
  }

  void hdr_(uint8_t *p, uint8_t type) {
    p[0] = MAGIC0; p[1] = MAGIC1; p[2] = VER; p[3] = type;
    p[4] = uint8_t(sid_); p[5] = uint8_t(sid_ >> 8);
    p[6] = uint8_t(seq_); p[7] = uint8_t(seq_ >> 8);
    seq_++;
  }
  void hello_() {
    uint8_t p[14]; hdr_(p, T_HELLO);
    p[8] = uint8_t(sid_); p[9] = uint8_t(sid_ >> 8); p[10] = 0; p[11] = 0;  // nonce (reserved)
    p[12] = VER; p[13] = 0;
    ::send(sock_, p, sizeof(p), 0);
    last_hello_ = now_;
  }
  void ping_() {
    uint8_t p[24]; hdr_(p, T_PING);
    const uint32_t v[4] = {mic_drops(), out_drops_, underruns_, lost_};
    std::memcpy(p + 8, v, sizeof(v));
    ::send(sock_, p, sizeof(p), 0);
    last_ping_ = now_;
  }

  void tx_mic_(float mic_db, float ref_db) {
    uint8_t p[8 + 2 + MIC_PKT];
    for (int k = 0; k < 8; k++) {  // bounded: at most 160 ms of backlog per tick
      const uint32_t r = mic_r_.load(std::memory_order_relaxed), w = mic_w_.load(std::memory_order_acquire);
      if (w - r < MIC_PKT) return;
      hdr_(p, T_AUDIO);
      p[8] = uint8_t(int8_t(std::max(-127.f, std::min(0.f, mic_db))));
      p[9] = uint8_t(int8_t(std::max(-127.f, std::min(0.f, ref_db))));
      const size_t pos = r % MIC_RING, first = std::min(MIC_PKT, MIC_RING - pos);
      std::memcpy(p + 10, mic_buf_ + pos, first);
      std::memcpy(p + 10 + first, mic_buf_, MIC_PKT - first);
      mic_r_.store(r + MIC_PKT, std::memory_order_release);
      ::send(sock_, p, sizeof(p), 0);  // non-blocking; a full lwIP queue just drops this 20 ms
    }
  }

  template<class Sink> void rx_(Sink &sink) {
    uint8_t p[1100];
    for (int k = 0; k < 16; k++) {  // bounded per tick; lwIP holds 6 datagrams, the bridge sends 1 per 20 ms
      const int n = ::recv(sock_, p, sizeof(p), 0);
      if (n < 0) return;  // EAGAIN (nothing waiting) or a transient error
      if (n < 8 || p[0] != MAGIC0 || p[1] != MAGIC1 || p[2] != VER) continue;
      if ((uint16_t(p[4]) | uint16_t(p[5]) << 8) != sid_) continue;  // stale session
      last_rx_ = now_;
      rx_packets_++;
      switch (p[3]) {
        case T_READY:
          if (st_ == CONNECTING) { st_ = LIVE; ui_ = UI_LISTENING; }
          break;
        case T_AUDIO:
          if (n == int(10 + OUT_FRAME) && p[8] == epoch_ && st_ == LIVE) {
            // byte 9 = per-epoch frame counter (bridge >= 16 Nov 19:1x; older bridges send 0 -> no counting)
            if (have_seq_ && p[9] != 0) lost_ += uint32_t((int(p[9]) - int(last_seq_) - 1 + 255) % 255);  // seq 1..255
            have_seq_ = p[9] != 0 || have_seq_; last_seq_ = p[9];
            push_out_(p + 10, OUT_FRAME);
          }
          break;
        case T_FLUSH:
          if (n >= 9) { epoch_ = p[8]; out_r_ = out_w_ = 0; conv_len_ = conv_off_ = 0; playing_ = false; have_seq_ = false; }
          break;
        case T_KEEP:
          if (n >= 9 && st_ == LIVE) ui_ = p[8];
          break;
        case T_EXIT:
          stop_(n >= 9 ? int(p[8]) : int(EXIT_BRIDGE_STOP));
          stop_sink_(sink);
          return;
        default:
          break;
      }
    }
  }

  size_t out_avail_() const { return out_w_ - out_r_; }
  void push_out_(const uint8_t *d, size_t n) {
    if (out_w_ - out_r_ + n > OUT_RING) { out_drops_++; return; }  // bridge paces at real time; overflow = bug
    for (size_t i = 0; i < n; i++) out_buf_[(out_w_ + i) % OUT_RING] = d[i];
    out_w_ += n;
  }

  // 24 kHz -> 48 kHz, linear (each output pair = midpoint(prev, x), x). Zero-timeout writes; a partial write keeps
  // the exact unsent offset (same contract as the typing source).
  template<class Sink> void play_(Sink &sink) {
    for (int step = 0; step < 3; step++) {
      if (conv_off_ < conv_len_) {
        const size_t w = sink.play(conv_ + conv_off_, conv_len_ - conv_off_, 0);
        sink_running_ = true;
        conv_off_ += std::min(w, conv_len_ - conv_off_);
        if (conv_off_ < conv_len_) return;  // mixer source full: try next tick
      }
      if (!playing_) {
        if (out_avail_() < PREBUFFER) return;
        playing_ = true;
      }
      const size_t in = std::min(out_avail_() / 2, CONV_IN);
      if (in == 0) {
        // Our ring is empty, but the mixer source may still hold up to 100 ms: keep feeding as audio arrives.
        // Only a mixer that has run dry is a real underrun; then re-prebuffer.
        if (sink.has_buffered_data()) return;
        playing_ = false; underruns_++; return;
      }
      int16_t *o = reinterpret_cast<int16_t *>(conv_);
      for (size_t i = 0; i < in; i++) {
        const size_t a = (out_r_ + 2 * i) % OUT_RING;
        const int16_t x = int16_t(uint16_t(out_buf_[a]) | uint16_t(out_buf_[(a + 1) % OUT_RING]) << 8);
        o[2 * i] = int16_t((int32_t(prev_) + x) / 2);
        o[2 * i + 1] = x;
        prev_ = x;
      }
      out_r_ += 2 * in;
      conv_len_ = 4 * in; conv_off_ = 0;
    }
  }

  // state (main loop)
  State st_{OFF};
  bool ok_{false}, entered_{false}, playing_{false}, sink_running_{false};
  int exit_{EXIT_NONE};
  int sock_{-1};
  sockaddr_in dst_{};
  uint16_t sid_{0}, seq_{0};
  uint8_t epoch_{0}, ui_{UI_CONNECTING};
  uint32_t now_{0}, started_{0}, last_rx_{0}, last_hello_{0}, last_ping_{0};
  uint8_t *out_buf_{nullptr};
  size_t out_r_{0}, out_w_{0};
  uint8_t *conv_{nullptr};  // 1920 bytes, allocated with the rings (keeps internal RAM free)
  size_t conv_len_{0}, conv_off_{0};
  int16_t prev_{0};
  uint32_t out_drops_{0}, underruns_{0}, rx_packets_{0}, lost_{0};
  bool have_seq_{false}; uint8_t last_seq_{0};
  // shared with the audio task
  uint8_t *mic_buf_{nullptr};
  std::atomic<bool> capturing_{false};
  std::atomic<uint32_t> mic_w_{0}, mic_r_{0}, mic_drops_{0};
};

static Controller ctl;

}  // namespace puck_live
