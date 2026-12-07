#!/bin/sh
set -eu
cd "$(dirname "$0")"
exec "${STT_PYTHON:?Set STT_PYTHON}" stt_test.py "${KEEPWARM_WAV:?Use your own short speech WAV}" "${STT_PORT:-10300}" >/dev/null
