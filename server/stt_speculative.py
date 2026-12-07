"""Speculative STT for wyoming_mlx_whisper (29 Oct 2026).

HA streams mic audio to us live, but the stock handler transcribes only on AudioStop,
i.e. after HA's end-of-speech wait. Here we transcribe as soon as the audio goes quiet
for SPEC_SILENCE_MS; on AudioStop the cached text is used if no voiced audio arrived
after the snapshot, else we transcribe the full buffer as before.

Audit: after a hit, the full buffer is transcribed in the background and any mismatch
is logged ("SPEC MISMATCH"), so the shortcut can be checked against the stock result.

Run: python -m stt_speculative <same args as wyoming_mlx_whisper>
"""

import asyncio
import logging
import os
import time
from concurrent.futures import ThreadPoolExecutor

import numpy as np
from wyoming.asr import Transcript
from wyoming.audio import AudioChunk

import wyoming_mlx_whisper.server as server
from wyoming_mlx_whisper.handler import WhisperEventHandler, _pcm_to_float

_LOGGER = logging.getLogger("stt_speculative")

SPEC_SILENCE_MS = 250  # quiet tail before we start transcribing
VOICE_REL = 0.1  # chunk is voiced if RMS >= 10% of the loudest chunk so far (-20 dB)
VOICE_ABS = 100  # ... and above this absolute int16 RMS
NO_VOICE_PEAK = 1000  # Retune from measured speech/noise peaks for your room.
_BYTES_PER_MS = 32  # 16 kHz, 16-bit mono

# One thread for all MLX work: speculative, final and audit transcriptions never overlap.
_MLX = ThreadPoolExecutor(max_workers=1, thread_name_prefix="mlx")


class SpeculativeHandler(WhisperEventHandler):
    def _reset(self) -> None:
        super()._reset()
        self._peak = 0.0
        self._voiced_end = 0  # byte offset just after the last voiced chunk
        self._spec = None  # (snapshot_len, future)
        self._t_stop = None

    def __init__(self, *args, **kwargs) -> None:
        super().__init__(*args, **kwargs)
        self._reset()

    async def _handle_audio_chunk(self, event) -> bool:
        chunk = self._audio_converter.convert(AudioChunk.from_event(event))
        self._audio += chunk.audio
        rms = float(np.sqrt(np.mean(np.frombuffer(chunk.audio, np.int16).astype(np.float32) ** 2))) if chunk.audio else 0.0
        self._peak = max(self._peak, rms)
        if rms >= VOICE_ABS and rms >= VOICE_REL * self._peak:
            self._voiced_end = len(self._audio)
        quiet_ms = (len(self._audio) - self._voiced_end) / _BYTES_PER_MS
        if self._voiced_end and quiet_ms >= SPEC_SILENCE_MS and (self._spec is None or self._spec[0] < self._voiced_end):
            snap = self._audio
            loop = asyncio.get_running_loop()
            self._spec = (len(snap), loop.run_in_executor(_MLX, self._timed, _pcm_to_float(snap)))
            _LOGGER.debug("spec start at %.2fs audio", len(snap) / _BYTES_PER_MS / 1000)
        return True

    def _timed(self, audio):
        t = time.time()
        if os.environ.get("PUCK_JAPANESE") == "1":
            from shared_transcribe import transcribe
            text = str(transcribe(audio, path_or_hf_repo=self._model,
                                  initial_prompt=self._initial_prompt)["text"])
        else:
            text = self._transcribe(audio)
        return text, time.time() - t

    async def _handle_audio_stop(self) -> bool:
        t0 = time.time()
        loop = asyncio.get_running_loop()
        spec = self._spec
        hit = spec is not None and self._voiced_end <= spec[0]
        if not self._voiced_end or self._peak < NO_VOICE_PEAK:
            # No chunk ever reached speech level: return nothing rather than let Whisper
            # invent "Thank you." from silence (that fed the 29-Oct "Huh?" loop).
            _LOGGER.info("NO VOICE audio=%.2fs peak_rms=%.0f -> empty transcript",
                         len(self._audio) / _BYTES_PER_MS / 1000, self._peak)
            await self.write_event(Transcript(text="").event())
            self._reset()
            return False
        if hit:
            text, took = await spec[1]
        else:
            text, took = await loop.run_in_executor(_MLX, self._timed, _pcm_to_float(self._audio))
        waited = time.time() - t0
        _LOGGER.info("%s waited=%.3fs whisper=%.3fs audio=%.2fs peak_rms=%.0f", "SPEC HIT" if hit else "SPEC MISS",
                     waited, took, len(self._audio) / _BYTES_PER_MS / 1000, self._peak)
        await self.write_event(Transcript(text=text).event())
        if hit:
            full = _pcm_to_float(self._audio)
            loop.run_in_executor(_MLX, self._audit, full, text)
        self._reset()
        return False

    def _audit(self, audio, spec_text):
        full_text, _ = self._timed(audio)
        norm = lambda s: " ".join("".join(c for c in s.lower() if c.isalnum() or c.isspace()).split())
        if norm(full_text) != norm(spec_text):
            _LOGGER.warning("SPEC MISMATCH")


server.WhisperEventHandler = SpeculativeHandler

if __name__ == "__main__":
    from wyoming_mlx_whisper.__main__ import run

    run()
