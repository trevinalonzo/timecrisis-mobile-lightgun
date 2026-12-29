#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -x .venv/bin/python ]; then
  echo "run.sh: .venv/bin/python not found. Create the venv first:" >&2
  echo "  /opt/homebrew/bin/python3.11 -m venv .venv && .venv/bin/pip install -r requirements.txt" >&2
  exit 1
fi

exec .venv/bin/python server.py "$@"
