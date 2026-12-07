# Rebuild the Puck voice stack

Private-use handoff. This is a reference build with stock wake and voice assets downloaded upstream, not a copy of the original installation.

**Signal path:** Waveshare mics → esp_audio_stack / AEC → microWakeWord → HA Assist → Wyoming STT → HA local intents or conversation agent → Wyoming sentence-streaming TTS bridge → HA ffmpeg → ESPHome announcement/media pipeline → speaker.

## Build order

1. Validate and flash the example Puck using [ESPHome](https://esphome.io/) and the [Waveshare board documentation](https://www.waveshare.com/wiki/ESP32-S3-AUDIO-Board). Copy the example secrets to the device directory, then replace its test values before flashing. Start with stock HA Assist; check microphone, wake, LED state and speaker before enabling custom services.
2. On the voice server, use separate environments for [wyoming-mlx-whisper](https://pypi.org/project/wyoming-mlx-whisper/) (source environment 1.5.0), [wyoming-openai](https://pypi.org/project/wyoming-openai/) (0.6.1), and [Gradium ptts](https://github.com/gradium-ai/xn-ptts/releases) (0.4.2 Python bindings, plus NumPy, FastAPI and Uvicorn). Download [Whisper](https://huggingface.co/mlx-community/whisper-large-v3-turbo) and [Phonon](https://huggingface.co/gradium/phonon-40m-en) upstream. Start STT and the engine first, then the TTS bridge. Use the launchd templates as argument lists on other init systems. Keep the unauthenticated Wyoming listeners on a trusted interface and restrict access to HA.
3. Add both Wyoming services in HA and select them in one pipeline. See [pipeline notes](home-assistant/PIPELINE.md). Test a complete turn before adding the streaming patch and the optional [OpenClaw agent](openclaw/VOICE-AGENT.md).
4. Test short replies, a sentence before a tool call, interruption during playback, silence/noise, cancellation mid-stream, and a second reply after cancellation. Check time to first audible audio, not just HA's TTS-start event.

## Hard-won lessons

- Use the exact board pin map in `firmware/boards/waveshare-s3-audio.yaml`. TDM uses 32-bit words and slots at 48 kHz; slot 0 is the selected mic, slot 1 is the analog playback reference, slot 2 is the other mic. The processed mic is 16 kHz. If slot 1 does not rise during playback, AEC cannot cancel it. Do not substitute the larger AFE blindly: its frame size can exceed the audio stack's DMA descriptor budget.
- ESPHome package list order is real: lists concatenate in include order; mappings merge. Preserve the includes, intervals and mixer ordering when changing the profile. Relative paths resolve from the device file. Use [stock wake models](https://github.com/esphome/micro-wake-word-models) or create your own with [microWakeWord training](https://github.com/kahrendt/microWakeWord). No private manifests or model weights ship.
- `wyoming-mlx-whisper` ignores HA's language field in this integration version; use its startup language option. Speculative STT starts after 250 ms of quiet and discards stale speculation if speech resumes. The peak RMS gate returns an empty transcript for noise; measure your own noise and speech after setting gain rather than copying the threshold as gospel.
- HA waits for 60 characters before streaming on the captured version. Set it to zero only with a downstream sentence splitter. The bridge flushes complete punctuation-terminated sentences without treating a bare decimal prefix as finished. The ffmpeg `-probesize 32` patch is for piped audio only. Recheck the private function anchor after upgrades.
- Reply stalls need fixes across layers: bounded Wyoming silence padding across inter-sentence gaps, Phonon generator closure/lock release on client cancellation, a 100 ms initial media buffer, and a reader no-data fuse. Firmware detects replies with no audible playback using slot 1 and stops stale turns. Follow-up starts after playback, not the early HA run-end event. Keep only one follow-up owner.
- Snapshot validation covered ESPHome schema and source syntax; not a full compile, hardware replay, or a live HA/server install.

## Voice switching

Select the Wyoming House voice and merge [the HA package](home-assistant/packages/voice_switch.yaml).
The local PuckVoice intent pushes the change before speaking the confirmation. The dropdown pushes on changes and HA startup; the fast agent can set input_select.puck_voice for unmatched phrasing. Keep the HA choices and server allowlist aligned. The firmware only interprets reply markers; it needs no regeneration.

## Live mode

Use [the live device example](firmware/devices/puck-example-live.yaml) and [relay notes](openclaw/LIVE-MODE.md). The bridge handles **one Puck only**. House Assist stays connected; live audio uses a separate, unencrypted LAN path.

## Personal choices

| Choice in the original stack | Stock alternative |
|---|---|
| Phonon 40M and a chosen voice (not shipped) | HA Piper with a stock voice; this export shows Phonon with an upstream voice |
| Separate fast agent (Fastbot), low-latency API, minimal bootstrap, OpenAI-compatible endpoint and Extended OpenAI Conversation | Built-in HA conversation agent for local intents, or HA's standard OpenAI Conversation integration |
| Daily reset of the isolated voice session | Leave the normal session policy in place |
| Local MLX Whisper on Apple Silicon; speculative STT and warm probe | Stock Wyoming Whisper or HA Cloud STT |
| Custom wake word | ESPHome stock wake models |
| Japanese mode | One supported pipeline language and matching STT/TTS |
| Grok live bridge | Normal Assist turns; omit the opt-in live package and bridge |
| External speaker | Onboard audio path |
| Wake dashcam | Off; no wake recording |
| Typing filler (off by default; enable the ESPHome Typing switch) | No filler |
| Chimes (set enable_chimes to false to silence) | LED feedback or stock Assist sounds |
| Firmware follow-up window and reply markers | HA's stock continuation behavior; replace the custom flow when reverting to HA ownership |
| Full-duplex AEC and wake barge-in | Stock half-duplex turn-taking with a compatible board profile |
