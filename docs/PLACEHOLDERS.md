# Placeholders (20)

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
