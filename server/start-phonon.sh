#!/bin/sh
set -eu
cd "$(dirname "$0")"
exec "${PHONON_PYTHON:?Set PHONON_PYTHON to your runtime Python}" -u phonon-server.py
