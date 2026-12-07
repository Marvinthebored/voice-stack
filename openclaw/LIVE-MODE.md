# Optional live voice

Use your own xAI credential in the Gateway's realtime Talk provider configuration, not in the repo or plist. Select xAI and a supported realtime model/voice. The bridge imports internal APIs from a compatible OpenClaw source checkout with dependencies installed; a bundled CLI alone is not enough. Check for relay-based agent consult support.

The bridge opens a Gateway WebSocket with operator write scope. Supply Gateway credentials through protected runtime configuration if required. The relay uses realtime / gateway-relay / agent-consult and dispatches consults to the session in the template. It acknowledges playback marks after playback rather than on receipt.

Point the live example at the bridge's LAN IPv4. Match UDP port 18860 (default); firewall it to the one configured Puck. Source-IP filtering is not authentication. Do not expose unencrypted audio to the Internet. See server/launchd/live.plist.example and [protocol](../server/live/PROTOCOL.md). The fake_puck.py smoke client takes your own 16 kHz mono signed-16 WAV; use a separate test bridge and loopback source.

## Agent instructions to merge

- In house mode, if asked to switch to live mode, set <PUCK_MODE_ENTITY> to live via HA and reply exactly [done] after success. Firmware waits for Assist to finish.
- If a live consult asks to return to house mode, set that same entity to house and confirm the actual outcome. Call it “live mode”; don't name the provider voice.
- The wake word exits live mode after the initial grace period. “Back to house” is a bridge fast path; consult handles looser wording. The optional HA sentence file and example intent provide local entry without the agent.
