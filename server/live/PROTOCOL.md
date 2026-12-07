# Puck live protocol "PL" v1 (UDP, puck <PUCK_IP> <-> live bridge <BRIDGE_IP>:18860)

Firmware side: `firmware/puck_live.h`. Bridge side: `bridge.mts`. Test peer: `fake_puck.py`.

Every datagram starts with an 8-byte header, little-endian:

| Byte | Field | Value |
|---|---|---|
| 0-1 | magic | `P` `L` (0x50 0x4C) |
| 2 | version | 1 |
| 3 | type | ASCII letter, below |
| 4-5 | session | u16 chosen by the puck at each entry into live mode; packets with another session are ignored by both sides |
| 6-7 | seq | u16 per sender, wraps (diagnostic only) |

## Puck -> bridge

| Type | Payload | When |
|---|---|---|
| `H` hello | u16 session, u16 reserved, u8 version, u8 reserved | on entry, every 500 ms until `R` (10 s limit) |
| `A` mic | i8 mic dBFS (TDM slot 0), i8 speaker-reference dBFS (slot 1), 640 bytes s16le 16 kHz mono = 20 ms | continuously from entry (post-AEC stream) |
| `P` ping | 3 x u32: mic ring drops, playback drops, playback underruns | every 1 s |
| `B` bye | u8 exit reason | on exit, sent twice |

## Bridge -> puck

| Type | Payload | When |
|---|---|---|
| `R` ready | none | the realtime provider is ready (sent twice) |
| `A` audio | u8 epoch, u8 reserved, 960 bytes s16le 24 kHz mono = 20 ms | Grok speech, paced at real time + 200 ms lead |
| `F` flush | u8 new epoch | barge-in: the puck drops queued audio and any `A` with another epoch |
| `K` keepalive/state | u8 state: 0 connecting, 1 listening, 2 speaking, 3 consulting | every 500 ms and on change (drives the purple LED effect) |
| `X` exit | u8 reason: 1 exit phrase, 2 silence, 3 provider error, 4 Gateway down, 5 busy, 6 bridge stopping | sent twice |

## Timeouts

- Puck: no `R` within 10 s -> exit 20 (error flash). No packet of any kind for 4 s while live -> exit 21 (error flash). 20 min session cap -> exit 22.
- Bridge: no packet from the puck for 3 s -> closes the Talk session. 30 s without user speech, Grok audio or a consult -> `X` 2.

Local puck exit reasons: 0 select set to house, 23 wake word, 24 mute, 25 HA disconnected, 26 socket error, 27 no memory.
Errors (red flash): 3, 4, 5, 6, 20, 21, 26, 27. All others: bye chime.

## Security note

Plain UDP on the home LAN. The puck uses a connected socket, so it accepts datagrams only from <BRIDGE_IP>:18860. The bridge accepts only <PUCK_IP>. Mic audio is NOT encrypted on the LAN while live mode is on (the HA path is, via the ESPHome API's Noise encryption). Live mode is off unless someone switches it on, and its audio flows only while it is on.
