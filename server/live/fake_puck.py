"""Fake puck for offline bridge tests: speaks the PL v1 UDP protocol exactly like the firmware (PROTOCOL.md).

Usage: python3 -I fake_puck.py --bridge 127.0.0.1:18860 --out run.wav q1.wav [q2.wav ...]
Each WAV (16 kHz mono s16) is sent as mic audio at real time, followed by silence until the reply ends
(or --gap seconds). Logs: hello -> READY, end of speech -> first reply packet, flushes, EXIT. Writes the received
reply audio (24 kHz) to --out. --idle N: after the last WAV, stay connected silent for N s (tests silence exit).
"""
import argparse, socket, struct, time, wave, random, sys

ap = argparse.ArgumentParser()
ap.add_argument("--bridge", default="127.0.0.1:18860")
ap.add_argument("--out", default="fake-puck-reply.wav")
ap.add_argument("--gap", type=float, default=20.0)
ap.add_argument("--idle", type=float, default=0.0)
ap.add_argument("--settle", type=float, default=3.0)
ap.add_argument("--barge", default="", help="WAV spoken over the first reply, --barge-after s after it starts")
ap.add_argument("--barge-after", type=float, default=2.0)
ap.add_argument("wavs", nargs="*")
a = ap.parse_args(); SETTLE = a.settle
host, port = a.bridge.split(":"); port = int(port)

T_HELLO, T_AUDIO, T_BYE, T_PING, T_READY, T_FLUSH, T_KEEP, T_EXIT = b"H"[0], b"A"[0], b"B"[0], b"P"[0], b"R"[0], b"F"[0], b"K"[0], b"X"[0]
sid = random.randrange(1, 65535)
seq = 0
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.setblocking(False)
t0 = time.time()
def log(*x): print(f"{time.time() - t0:7.3f}", *x, flush=True)

def send(t, payload=b""):
    global seq
    s.sendto(struct.pack("<BBBBHH", 0x50, 0x4C, 1, t, sid, seq & 0xFFFF) + payload, (host, port)); seq += 1

out = wave.open(a.out, "wb"); out.setnchannels(1); out.setsampwidth(2); out.setframerate(24000)
state = {"ready": None, "epoch": 0, "exit": None, "last_audio": 0.0, "first": None, "speech_end": None, "bytes": 0, "kstate": None, "ksince": 0.0}

def pump():
    while True:
        try:
            d, _ = s.recvfrom(2048)
        except BlockingIOError:
            return
        if len(d) < 8 or d[0] != 0x50 or d[1] != 0x4C: continue
        t = d[3]; psid = struct.unpack_from("<H", d, 4)[0]
        if psid != sid: continue
        now = time.time()
        if t == T_READY and state["ready"] is None:
            state["ready"] = now; log(f"READY {1000 * (now - hello_at):.0f} ms after hello")
        elif t == T_AUDIO:
            if d[8] != state["epoch"]: continue
            pcm = d[10:]
            if state["first"] is None and state["speech_end"]:
                state["first"] = now; log(f"FIRST REPLY PACKET {1000 * (now - state['speech_end']):.0f} ms after end of speech")
            state["last_audio"] = now; state["bytes"] += len(pcm); out.writeframes(pcm)
        elif t == T_FLUSH:
            state["epoch"] = d[8]; log(f"FLUSH epoch {d[8]}")
        elif t == T_KEEP:
            if d[8] != state["kstate"]: state["kstate"] = d[8]; state["ksince"] = now; log(f"state {['connecting','listening','speaking','consulting'][d[8]] if d[8] < 4 else d[8]}")
        elif t == T_EXIT and state["exit"] is None:
            state["exit"] = d[8]; log(f"EXIT reason {d[8]}")

def mic_frame(pcm640):
    send(T_AUDIO, b"\xd8\xb0" + pcm640)  # fake levels -40/-80 dBFS

hello_at = time.time()
send(T_HELLO, struct.pack("<IH", random.getrandbits(32), 1))
nxt = time.time()
silence = bytes(640)
while state["ready"] is None and time.time() - hello_at < 12 and state["exit"] is None:
    pump(); mic_frame(silence); nxt += 0.02; time.sleep(max(0, nxt - time.time()))
if state["ready"] is None:
    log("no READY"); send(T_BYE, b"\x01"); sys.exit(1)

def stream(pcm, until_reply_done):
    global nxt, barge
    for i in range(0, len(pcm) - 639, 640):
        pump();
        if state["exit"] is not None: return
        mic_frame(pcm[i:i + 640]); nxt += 0.02; time.sleep(max(0, nxt - time.time()))
    state["speech_end"] = time.time(); state["first"] = None; log("end of speech")
    end = time.time() + a.gap
    while time.time() < end and state["exit"] is None:
        pump(); mic_frame(silence); nxt += 0.02; time.sleep(max(0, nxt - time.time()))
        if barge and state["first"] and time.time() - state["first"] > a.barge_after:
            b, barge[:] = bytes(barge), b""; log("BARGE-IN speech starts")
            for j in range(0, len(b) - 639, 640):
                pump(); mic_frame(b[j:j + 640]); nxt += 0.02; time.sleep(max(0, nxt - time.time()))
            state["speech_end"] = time.time(); state["first"] = None; log("barge-in speech ends")
            end = time.time() + a.gap; continue
        if until_reply_done and state["first"] and state["kstate"] == 1 and time.time() - max(state["last_audio"], state["ksince"]) > SETTLE:
            log(f"reply done ({state['bytes'] / 48000:.1f} s received so far)"); break

barge = bytearray()
if a.barge:
    with wave.open(a.barge) as f: barge = bytearray(f.readframes(f.getnframes()))
for w in a.wavs:
    with wave.open(w) as f:
        assert f.getframerate() == 16000 and f.getnchannels() == 1 and f.getsampwidth() == 2, w
        stream(f.readframes(f.getnframes()), True)
    if state["exit"] is not None: break
end = time.time() + a.idle
while time.time() < end and state["exit"] is None:
    pump(); mic_frame(silence); nxt += 0.02; time.sleep(max(0, nxt - time.time()))
if state["exit"] is None:
    send(T_BYE, b"\x00"); log("BYE sent")
out.close()
log(f"done: {state['bytes'] / 48000:.1f} s of reply audio -> {a.out}")
