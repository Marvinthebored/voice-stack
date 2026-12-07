#!/usr/bin/env python3
"""Send a 16kHz mono WAV through a Wyoming STT server and print the transcript."""
import asyncio, sys, time, wave
from wyoming.client import AsyncTcpClient
from wyoming.asr import Transcribe, Transcript
from wyoming.audio import AudioChunk, AudioStart, AudioStop

WAV = sys.argv[1]
HOST, PORT = "127.0.0.1", int(sys.argv[2]) if len(sys.argv) > 2 else 10300


async def main():
    w = wave.open(WAV, "rb")
    rate, width, ch = w.getframerate(), w.getsampwidth(), w.getnchannels()
    t0 = time.monotonic()
    async with AsyncTcpClient(HOST, PORT) as client:
        await client.write_event(Transcribe(language="en").event())
        await client.write_event(AudioStart(rate=rate, width=width, channels=ch).event())
        while chunk := w.readframes(1024):
            await client.write_event(AudioChunk(rate=rate, width=width, channels=ch, audio=chunk).event())
        await client.write_event(AudioStop().event())
        while event := await client.read_event():
            if Transcript.is_type(event.type):
                dt = time.monotonic() - t0
                print(f"latency: {dt:.2f}s")
                return
    raise SystemExit("no transcript")


asyncio.run(main())
