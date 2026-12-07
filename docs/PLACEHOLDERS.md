# Placeholders

| Name | Fill in |
|---|---|
| wifi_ssid | Your Wi-Fi network name in firmware/devices/secrets.yaml |
| wifi_password | Its password |
| api_encryption_key | A freshly generated base64-encoded 32-byte ESPHome key; never use the all-zero example on hardware |
| ota_password | A fresh OTA password |
| name | Unique ESPHome node name; example voice-puck |
| friendly_name | Display name; example Voice Puck |
| <CUSTOM_WAKE_MANIFEST> | Optional locally trained model manifest; leave commented for stock |
| <SERVER_DIR> | Absolute checkout server directory on your own host |
| <PHONON_PYTHON> | Absolute Python path with ptts and FastAPI dependencies |
| <STT_PYTHON> | Absolute Python path with Wyoming MLX Whisper |
| <TTS_PYTHON> | Absolute Python path with Wyoming OpenAI |
| <WYOMING_BIND> | Trusted voice server interface address reachable by HA |
| <STT_PORT> / <TTS_PORT> | Two free, distinct Wyoming ports; STT warm probe uses the same STT port |
| <LOG_DIR> | Existing private writable logs directory |
| <KEEPWARM_WAV> | Optional short, self-generated or consented speech clip, 16 kHz mono PCM |
| <GATEWAY_URL>, <GATEWAY_TOKEN>, <AGENT_ID>, <VOICE_USER> | Optional authenticated OpenClaw endpoint, secret, dedicated agent and client user ID |
| PHONON_CHOICE_FILE | Optional persisted choice path, writable by the server; defaults to ~/.config/voice-stack/house-voice |
| PHONON_VOICE | Initial stock voice without a persisted choice: Edwin (default) or Teddy |
| PHONON_BIND / PHONON_PORT | Adapter bind address and port; defaults loopback and 8890. Keep the Wyoming URL aligned |
| PHONON_CONTROL_TOKEN / phonon_control_authorization | Fresh secret in server environment; in HA secrets prefix the same value with Bearer and a space |
| phonon_house_voice_url | HA secret containing the adapter URL ending in /v1/house-voice |
| live_bridge_ip / <BRIDGE_IP> | Bridge LAN IPv4; example loopback is validation only |
| live_bridge_port / PUCK_LIVE_PORT | Match firmware and bridge UDP port; default 18860 |
| <PUCK_IP> / PUCK_LIVE_PUCK_IP | LAN IPv4 of the one Puck, used as the bridge's source filter |
| <NODE_BIN> / <OC_ROOT> | Absolute Node executable and compatible OpenClaw source checkout |
| <LIVE_CONSULT_SESSION> / PUCK_LIVE_SESSION | Session key for your own agent, e.g. agent:<AGENT_ID>:puck-live |
| <PUCK_MODE_ENTITY> | HA select for this Puck's live/house mode |
| OPENCLAW_GATEWAY_TOKEN / OPENCLAW_GATEWAY_PASSWORD | Optional Gateway WebSocket credentials; supply at runtime, never commit |
