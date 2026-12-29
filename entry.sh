#!/usr/bin/env bash
# Simple menu launcher for Time Crisis (1995) and Time Crisis II.
set -euo pipefail

SCRIPT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "$SCRIPT_DIR/timecris-gyro/play.sh" ]; then
  APP="$SCRIPT_DIR/timecris-gyro"
elif [ -f "$SCRIPT_DIR/play.sh" ] && [ -f "$SCRIPT_DIR/play-ngrok.sh" ]; then
  APP="$SCRIPT_DIR"
else
  echo "entry.sh: cannot find the app directory (expected sibling timecris-gyro/ or a copy in the app directory)." >&2
  exit 1
fi
PY="$APP/.venv/bin/python"

show_menu() {
  printf '%s\n' \
    'Time Crisis launcher' \
    '1) Time Crisis (1995) — Local Wi-Fi' \
    '2) Time Crisis II — Solo — Local Wi-Fi' \
    '3) Time Crisis II — Linked (2 players) — Local Wi-Fi' \
    '4) Time Crisis II — Solo — ngrok tunnel' \
    '5) Time Crisis II — Linked (2 players) — ngrok tunnel' \
    'q) Quit' >&2
}

usage() {
  echo "Usage: $(basename "$0") [1|2|3|4|5|q]" >&2
}

invalid_choice() {
  printf 'entry.sh: invalid choice %q; enter 1-5 or q.\n' "$1" >&2
  usage
  show_menu
  exit 2
}

setup_hint() {
  echo "Setup: see README.md prerequisites; create the app venv with:" >&2
  echo "  cd \"$APP\" && python3.11 -m venv .venv && .venv/bin/pip install -r requirements.txt" >&2
}

require_exec() {
  if [ ! -x "$1" ]; then
    echo "entry.sh: missing or not executable $2: $1" >&2
    setup_hint
    exit 1
  fi
}

require_file() {
  if [ ! -f "$1" ]; then
    echo "entry.sh: missing $2: $1" >&2
    setup_hint
    exit 1
  fi
}

if [ "$#" -gt 1 ]; then
  echo "entry.sh: expected at most one choice argument." >&2
  usage
  show_menu
  exit 2
fi

if [ "$#" -eq 0 ]; then
  show_menu
  printf 'Choose [1-5/q]: ' >&2
  if ! IFS= read -r choice; then
    printf '\nentry.sh: no choice entered; enter 1-5 or q.\n' >&2
    show_menu
    exit 2
  fi
else
  choice="$1"
fi

case "$choice" in
  q)
    exit 0
    ;;
  1)
    require_exec "$PY" "app venv python"
    require_exec "$APP/play.sh" "TC1 launcher"
    require_exec "$APP/run.sh" "TC1 server entrypoint"
    cd "$APP"
    exec "$APP/play.sh" --game timecris
    ;;
  2)
    require_exec "$PY" "app venv python"
    require_file "$APP/play-phones.py" "TC2 phone launcher"
    cd "$APP"
    exec "$PY" "$APP/play-phones.py" --mode solo
    ;;
  3)
    require_exec "$PY" "app venv python"
    require_file "$APP/play-phones.py" "TC2 phone launcher"
    cd "$APP"
    exec "$PY" "$APP/play-phones.py" --mode linked
    ;;
  4)
    require_exec "$APP/play-ngrok.sh" "ngrok launcher"
    require_file "$APP/play-phones.py" "TC2 phone launcher"
    require_exec "$PY" "app venv python"
    cd "$APP"
    exec "$APP/play-ngrok.sh" start solo
    ;;
  5)
    require_exec "$APP/play-ngrok.sh" "ngrok launcher"
    require_file "$APP/play-phones.py" "TC2 phone launcher"
    require_exec "$PY" "app venv python"
    cd "$APP"
    exec "$APP/play-ngrok.sh" start linked
    ;;
  *)
    invalid_choice "$choice"
    ;;
esac
