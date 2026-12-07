"""Low-latency Assist replies. Remove this component and its
configuration.yaml line to restore stock behaviour.

1. Start TTS streaming on the first reply text. HA waits for 60 characters, so short
   replies ("Yes. The AC is off.") waited for the whole response. Our Wyoming TTS
   bridge splits sentences itself, so speech starts at the end of the first sentence.

2. Let the TTS ffmpeg conversion emit audio immediately. With a piped input, ffmpeg
   probes up to 5 MB (or EOF) before writing anything, so the puck received no audio
   until the whole reply had been synthesised. "-probesize 32" ends the probe at once
   (test 29 Oct: first FLAC bytes 2.04 s -> 0.03 s). If HA changes the function, the
   patch is skipped with a warning and stock behaviour remains.

3. No automatic re-listen after the conversation agent's "not for me" reply. HA re-opens the mic
   (continue_conversation) whenever a reply ends with "?". the conversation agent answers overheard
   speech with exactly "Huh?", so silence -> "Thank you." -> "Huh?" looped (29 Oct 14:13).
"""
import inspect
import logging
import textwrap

from homeassistant.components import tts
from homeassistant.components.conversation.chat_log import ChatLog
from homeassistant.components.assist_pipeline import pipeline

_LOGGER = logging.getLogger(__name__)
DOMAIN = "stream_first_sentence"
_ANCHOR = 'command.extend(["-i", "pipe:0"])'


def _patch_ffmpeg_probe() -> None:
    src = textwrap.dedent(inspect.getsource(tts._async_convert_audio))
    if _ANCHOR not in src:
        _LOGGER.warning("tts._async_convert_audio changed; ffmpeg probe patch skipped")
        return
    src = src.replace(_ANCHOR, 'command.extend(["-probesize", "32", "-i", "pipe:0"])')
    namespace = dict(vars(tts))
    exec(compile(src, tts.__file__, "exec"), namespace)
    tts._async_convert_audio = namespace["_async_convert_audio"]
    _LOGGER.info("TTS ffmpeg conversion patched: -probesize 32 for piped input")


_stock_continue = ChatLog.continue_conversation.fget


def _continue_conversation(self) -> bool:
    # Puck conversation schema v1: the puck firmware alone owns the follow-up window.
    # HA must never re-open the mic itself (stock HA did it after any reply ending in "?").
    return False


async def async_setup(hass, config):
    pipeline.STREAM_RESPONSE_CHARS = 0
    _patch_ffmpeg_probe()
    ChatLog.continue_conversation = property(_continue_conversation)
    return True
