"""wyoming_openai with sentence-end flushing (29 Oct 2026).

Stock streaming holds the last sentence until the next one starts or the stream stops.
For a tool turn ("Setting the temperature to twenty-seven." -> tool call -> second model call)
that parks the announcement until the second call's text arrives. Here a sentence is
spoken as soon as the accumulated text ends with . ? ! or an ellipsis.

Guard: "27." is held (could be "27.5"); spoken numbers are words in replies.

Run: python -m tts_bridge <same args as wyoming_openai>
"""

import asyncio
import logging
import re

from wyoming.audio import AudioChunk, AudioStart, AudioStop
from wyoming_openai import handler

# Millisecond timestamps for latency work (wyoming_openai's basicConfig has no time).
_basic = logging.basicConfig
logging.basicConfig = lambda **kw: _basic(**{**kw, "format": "%(asctime)s.%(msecs)03d %(levelname)s %(name)s: %(message)s", "datefmt": "%H:%M:%S"})

_LOGGER = logging.getLogger("tts_bridge")
_SENTENCE_END = re.compile(r"(?:(?<!\d)[.?!…]|[。！？])[\"'”’)」』]*\s*$")

_orig_chunk = handler.OpenAIEventHandler._handle_synthesize_chunk


async def _handle_synthesize_chunk(self, synthesize_chunk):
    ok = await _orig_chunk(self, synthesize_chunk)
    acc = self._text_accumulator
    if ok and self._is_synthesizing and acc.strip() and _SENTENCE_END.search(acc):
        self._text_accumulator = ""
        _LOGGER.info("Sentence end, speaking now")
        lang = self._synthesis_voice.language if self._synthesis_voice else None
        return await self._process_ready_sentences([acc], lang)
    return ok


handler.OpenAIEventHandler._handle_synthesize_chunk = _handle_synthesize_chunk

# P2 (11 Nov 2026): never send text without a letter or digit to the TTS server (e.g. the blank line
# between a tool announcement and its answer). Tested: Phonon returns no audio for it anyway; this is tidy-up.
_orig_ready = handler.OpenAIEventHandler._process_ready_sentences


async def _process_ready_sentences(self, sentences, language=None):
    sentences = [x for x in sentences if any(c.isalnum() for c in x)]
    if not sentences:
        return True
    return await _orig_ready(self, sentences, language)


handler.OpenAIEventHandler._process_ready_sentences = _process_ready_sentences

_orig_write = handler.OpenAIEventHandler.write_event
KEEPALIVE_GAP = 0.15   # s without audio before we pad with silence
KEEPALIVE_CHUNK = 0.10  # s of silence per pad
import json as _json, os as _os
# Stop padding after this long without real audio, so a dead upstream ends the stream (puck schema).
KEEPALIVE_CAP = _json.load(open(_os.path.join(_os.path.dirname(__file__), "puck_schema_markers.json")))["keepalive_cap_s"]


async def _keepalive(self):
    """Pad gaps (e.g. a tool call between "Let me check." and the answer) with silence so the
    satellite's 100 ms playback buffer does not run dry and end the announcement early (29 Oct)."""
    import time
    try:
        while getattr(self, "_ka_on", False):
            await asyncio.sleep(0.05)
            fmt = getattr(self, "_ka_fmt", None)
            if fmt and time.monotonic() - getattr(self, "_ka_real", 0) > KEEPALIVE_CAP:
                if not getattr(self, "_ka_capped", False):
                    self._ka_capped = True
                    _LOGGER.warning("keepalive cap: no real audio for %ss, padding stopped", KEEPALIVE_CAP)
                continue
            if fmt and time.monotonic() - self._ka_last >= KEEPALIVE_GAP:
                rate, width, ch = fmt
                pcm = bytes(int(rate * KEEPALIVE_CHUNK) * width * ch)
                await _orig_write(self, AudioChunk(rate=rate, width=width, channels=ch, audio=pcm).event())
                self._ka_last = time.monotonic()
    except Exception:
        pass


async def _write_event(self, event):
    import time
    if AudioStart.is_type(event.type):
        self._first_chunk_logged = False
        st = AudioStart.from_event(event)
        self._ka_fmt = (st.rate, st.width, st.channels)
        self._ka_last = self._ka_real = time.monotonic()
        self._ka_capped = False
        if not getattr(self, "_ka_on", False):
            self._ka_on = True
            asyncio.create_task(_keepalive(self))
        _LOGGER.info("AudioStart -> HA")
    elif AudioChunk.is_type(event.type):
        self._ka_last = self._ka_real = time.monotonic()
        if not getattr(self, "_first_chunk_logged", True):
            self._first_chunk_logged = True
            _LOGGER.info("first AudioChunk -> HA")
    elif AudioStop.is_type(event.type):
        self._ka_on = False
        self._ka_fmt = None
    return await _orig_write(self, event)


handler.OpenAIEventHandler.write_event = _write_event

if __name__ == "__main__":
    from wyoming_openai.__main__ import main

    asyncio.run(main())
