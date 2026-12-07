"""English-only OpenAI-compatible streaming speech adapter."""
import hmac
import json
import os
import struct
import threading
from pathlib import Path

import numpy as np
import ptts
from fastapi import FastAPI, Header, HTTPException
from fastapi.responses import StreamingResponse

tts = ptts.TTS("hf://gradium/phonon-40m-en", device="cpu", quant="q8", lang="en")
voices = ("Edwin", "Teddy")
default_voice = os.environ.get("PHONON_VOICE", voices[0])
if default_voice not in voices:
    raise ValueError("PHONON_VOICE must be Edwin or Teddy")
choice_path = Path(os.environ.get("PHONON_CHOICE_FILE", "~/.config/voice-stack/house-voice")).expanduser()
control_token = os.environ.get("PHONON_CONTROL_TOKEN")
bind = os.environ.get("PHONON_BIND", "127.0.0.1")
if bind != "127.0.0.1" and not control_token:
    raise ValueError("Set PHONON_CONTROL_TOKEN for non-loopback binding")
try:
    house_voice = choice_path.read_text().strip()
except FileNotFoundError:
    house_voice = default_voice
if house_voice not in voices:
    house_voice = default_voice
choice_lock = threading.Lock()
app = FastAPI()
lock = threading.Lock()
here = Path(__file__).parent
markers = set(json.loads((here / "puck_schema_markers.json").read_text())["silent"])

@app.get("/health")
def health():
    return {"status": "ok"}

@app.post("/v1/house-voice")
def set_house_voice(body: dict, authorization: str = Header(default="")):
    global house_voice
    if control_token and not hmac.compare_digest(authorization.encode(), ("Bearer " + control_token).encode()):
        raise HTTPException(401, "Invalid control token")
    selected = body.get("voice")
    if selected not in voices:
        raise HTTPException(400, "Unknown stock voice")
    with choice_lock:
        choice_path.parent.mkdir(parents=True, exist_ok=True)
        temp = choice_path.with_suffix(choice_path.suffix + ".new")
        temp.write_text(selected + "\n")
        temp.replace(choice_path)
        house_voice = selected
    return {"house": selected}


LOCK_TIMEOUT_S=60
def cancellable(make_gen):
    import queue
    from starlette.concurrency import run_in_threadpool
    q=queue.Queue(maxsize=64); cancel=threading.Event(); DONE=object()
    def put(item):
        while not cancel.is_set():
            try: q.put(item,timeout=0.5); return True
            except queue.Full: continue
        return False
    def produce():
        g=None
        try:
            g=make_gen()
            for b in g:
                if cancel.is_set() or not put(b): break
        except Exception as e:
            put(e)
        finally:
            if g is not None: g.close()
            if not put(DONE):   # consumer gone: just make sure a waiting take() can finish
                try: q.put_nowait(DONE)
                except queue.Full: pass
    threading.Thread(target=produce,daemon=True).start()
    def take():
        while True:
            try: return q.get(timeout=1.0)
            except queue.Empty:
                if cancel.is_set(): return DONE
    async def agen():
        try:
            while True:
                item=await run_in_threadpool(take)
                if item is DONE: break
                if isinstance(item,Exception): raise item
                yield item
        finally:
            cancel.set()
    return agen()
@app.post("/v1/audio/speech")
def speech(body: dict):
    text = body.get("input")
    fmt = body.get("response_format", "wav")
    if not isinstance(text, str) or not 1 <= len(text) <= 4096 or fmt not in ("pcm", "wav"):
        raise HTTPException(400, "Invalid input or output format")
    voice = body.get("voice", "House")
    if voice == "House":
        voice = house_voice
    if voice not in voices:
        raise HTTPException(400, "Unknown stock voice")

    def generate():
        if not lock.acquire(timeout=LOCK_TIMEOUT_S):
            raise RuntimeError("Synthesis lock timed out")
        try:
            if fmt == "wav":
                yield struct.pack("<4sI4s4sIHHIIHH4sI", b"RIFF", 0xffffffff, b"WAVE", b"fmt ",
                                  16, 1, 1, tts.sample_rate, tts.sample_rate * 2, 2, 16, b"data", 0xffffffff)
            if text.strip().lower() in markers:
                yield bytes(int(tts.sample_rate * 0.05) * 2)
                return
            with tts.stream(text, voice=voice) as audio:
                for chunk in audio:
                    yield (np.clip(chunk, -1, 1) * 32767).astype("<i2").tobytes()
        finally:
            lock.release()
    return StreamingResponse(cancellable(generate), media_type="audio/wav" if fmt == "wav" else "application/octet-stream")

if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host=bind, port=int(os.environ.get("PHONON_PORT", "8890")))
