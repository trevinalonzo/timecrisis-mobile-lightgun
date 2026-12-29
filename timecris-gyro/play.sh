#!/usr/bin/env bash
# Start the timecris-gyro server (and, for Time Crisis, MAME) with the terminal
# QR code visible BEFORE MAME is launched.
#
# - Game choice is offered before the QR/server starts.
# - Time Crisis II is calibration/test only: this script never launches MAME
#   for it and the server never posts OS input in that profile.
# - For Time Crisis: the server is started first and prints the QR. You pair
#   the phone, then press Enter (or, non-interactively, MAME starts windowed)
#   so the QR/link is never hidden by a fullscreen game.
# - MAME is launched windowed by default so the terminal QR stays available.
#   Set TC_MAME_FULLSCREEN=1 to launch without -window after you have paired.
# - MAME is never launched with --dry-run.
set -euo pipefail
cd "$(dirname "$0")"

MAME_DEFAULT="/opt/homebrew/bin/mame"
MAME_LOG="/tmp/mame-timecris-gyro.log"
SERVER_PID=""
MAME_PID=""

die() {
  echo "play.sh: $*" >&2
  exit 1
}

cleanup() {
  local rc=$?
  trap - EXIT INT TERM
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill -TERM "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  if [ -n "$MAME_PID" ] && kill -0 "$MAME_PID" 2>/dev/null; then
    echo "Server stopped; MAME was left running (quit it from its window)."
  fi
  exit "$rc"
}

# Parse the server arguments without changing what is forwarded to run.sh.
GAME=""
GAME_EXPLICIT=0
DRY_RUN=0
PORT=8443
ARGS=("$@")
i=0
while [ "$i" -lt "${#ARGS[@]}" ]; do
  a="${ARGS[$i]}"
  case "$a" in
    -h|--help)
      exec ./run.sh "$@"
      ;;
    --game)
      if [ $((i + 1)) -lt "${#ARGS[@]}" ]; then
        GAME="${ARGS[$((i + 1))]}"
        GAME_EXPLICIT=1
        i=$((i + 2))
        continue
      fi
      ;;
    --game=*)
      GAME="${a#--game=}"
      GAME_EXPLICIT=1
      ;;
    --port)
      if [ $((i + 1)) -lt "${#ARGS[@]}" ]; then
        PORT="${ARGS[$((i + 1))]}"
        i=$((i + 2))
        continue
      fi
      ;;
    --port=*)
      PORT="${a#--port=}"
      ;;
    --dry-run)
      DRY_RUN=1
      ;;
  esac
  i=$((i + 1))
done
case "$PORT" in
  ''|*[!0-9]*) PORT=8443 ;;
esac

# Game choice before any QR code or server start.
if [ "$GAME_EXPLICIT" -eq 0 ]; then
  if [ -t 0 ] && [ -t 1 ]; then
    echo "Choose game profile:"
    echo "  1) Time Crisis (timecris) - 1 player, real MAME output [default]"
    echo "  2) Time Crisis II (timecrs2) - 2 phones P1/P2, TEST/CALIBRATION ONLY"
    echo "     (never launches MAME, never posts OS mouse input)"
    read -r -p "Selection [1]: " selection || selection=""
    case "$selection" in
      2|tc2|timecrs2) GAME="timecrs2" ;;
      *) GAME="timecris" ;;
    esac
  else
    GAME="timecris"
  fi
  ARGS+=("--game" "$GAME")
fi

case "$GAME" in
  timecrs2)
    echo "TC2 TEST/CALIBRATION ONLY: Time Crisis II never launches MAME and never"
    echo "posts OS mouse input; no gameplay output is supported. Two labeled P1/P2"
    echo "QR links will be printed below for two phones (each calibrates its own"
    echo "playfield)."
    exec ./run.sh ${ARGS[@]+"${ARGS[@]}"}
    ;;
  timecris)
    ;;
  *)
    # Let server.py fail closed with its own argument error.
    exec ./run.sh ${ARGS[@]+"${ARGS[@]}"}
    ;;
esac

if [ "$DRY_RUN" -eq 1 ]; then
  echo "Dry-run: server only, MAME will not be launched."
  exec ./run.sh ${ARGS[@]+"${ARGS[@]}"}
fi

# A real Time Crisis session needs MAME for output.
resolve_mame() {
  if [ -n "${MAME_BIN:-}" ]; then
    [ -x "$MAME_BIN" ] || die "MAME_BIN is not executable: $MAME_BIN"
    printf '%s\n' "$MAME_BIN"
    return 0
  fi
  if command -v mame >/dev/null 2>&1; then
    command -v mame
    return 0
  fi
  if [ -x "$MAME_DEFAULT" ]; then
    printf '%s\n' "$MAME_DEFAULT"
    return 0
  fi
  return 1
}

MAME_BIN_PATH="$(resolve_mame || true)"
if [ -z "$MAME_BIN_PATH" ]; then
  die "MAME not found. Install MAME or set MAME_BIN=/path/to/mame, then rerun."
fi

# Version sanity check only; never launches the game.
MAME_VERSION="$("$MAME_BIN_PATH" -version 2>/dev/null | head -n 1 || true)"
case "$MAME_VERSION" in
  *MAME*) ;;
  *) die "MAME sanity check failed for $MAME_BIN_PATH (set MAME_BIN to a working MAME binary)." ;;
esac
echo "MAME: $MAME_VERSION ($MAME_BIN_PATH)"

mame_pid_running() {
  pgrep -f "[m]ame.*timecris" 2>/dev/null | head -n 1 || true
}

RUNNING_PID="$(mame_pid_running)"
if [ -n "$RUNNING_PID" ]; then
  echo "MAME timecris is already running (pid $RUNNING_PID); not launching another."
  echo "The server will print its QR link below; keep the terminal visible for it."
  exec ./run.sh ${ARGS[@]+"${ARGS[@]}"}
fi

# Wait until our server process is listening (bounded, no network probe).
wait_for_server_listen() {
  local tries=0
  while [ "$tries" -lt 60 ]; do
    if ! kill -0 "$SERVER_PID" 2>/dev/null; then
      echo "play.sh: server exited before it was ready." >&2
      wait "$SERVER_PID" || true
      exit 1
    fi
    if [ "$PORT" = "0" ]; then
      sleep 1
      return 0
    fi
    if command -v lsof >/dev/null 2>&1; then
      if lsof -nP -a -p "$SERVER_PID" -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
        sleep 0.3
        return 0
      fi
    else
      sleep 1
      return 0
    fi
    sleep 0.25
    tries=$((tries + 1))
  done
  echo "play.sh: timed out waiting for the server to listen on port $PORT." >&2
  return 1
}

# Read-only poll for our MAME process's on-screen layer-0 window.
# Exit: 0 window ready, 1 timeout, 2 MAME exited, 3 no Quartz/pyobjc fallback.
wait_for_mame_window() {
  local pid="$1" timeout="${2:-30}" rc=0
  if [ ! -x .venv/bin/python ]; then
    return 3
  fi
  .venv/bin/python - "$pid" "$timeout" <<'PY' || rc=$?
import os
import sys
import time

pid = int(sys.argv[1])
deadline = time.monotonic() + float(sys.argv[2])
try:
    import Quartz
except Exception:
    sys.exit(3)

while time.monotonic() < deadline:
    try:
        os.kill(pid, 0)
    except OSError:
        sys.exit(2)
    windows = Quartz.CGWindowListCopyWindowInfo(
        Quartz.kCGWindowListOptionOnScreenOnly
        | Quartz.kCGWindowListExcludeDesktopElements,
        Quartz.kCGNullWindowID,
    ) or []
    for w in windows:
        if w.get("kCGWindowOwnerPID") != pid:
            continue
        if w.get("kCGWindowLayer", 0) != 0:
            continue
        bounds = w.get("kCGWindowBounds") or {}
        if bounds.get("Width", 0) >= 200 and bounds.get("Height", 0) >= 120:
            sys.exit(0)
    time.sleep(0.4)
sys.exit(1)
PY
  return "$rc"
}

echo "Starting the timecris-gyro server first so the QR code is visible..."
./run.sh ${ARGS[@]+"${ARGS[@]}"} &
SERVER_PID=$!
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

wait_for_server_listen

echo
echo "The server is running and the QR code + phone URL are printed above."
echo "On your phone: scan the QR (or open the URL), allow motion, and pair."
if [ -t 0 ]; then
  read -r -p "Press Enter to launch MAME timecris, or Ctrl-C to stop the server: " _ || true
else
  echo "Non-interactive stdin: launching MAME windowed without waiting for Enter."
fi

# MAME may have been started manually while waiting.
RUNNING_PID="$(mame_pid_running)"
if [ -n "$RUNNING_PID" ]; then
  echo "MAME timecris is already running (pid $RUNNING_PID); not launching another."
else
  MAME_FLAGS=(-window -mouse)
  if [ "${TC_MAME_FULLSCREEN:-0}" = "1" ]; then
    echo "TC_MAME_FULLSCREEN=1: launching MAME without -window (QR may be hidden)."
    MAME_FLAGS=(-mouse)
  fi
  echo "Launching: $MAME_BIN_PATH timecris ${MAME_FLAGS[*]} (log: $MAME_LOG)"
  echo "MAME must stay frontmost to receive input; bring it to the front after pairing."
  "$MAME_BIN_PATH" timecris "${MAME_FLAGS[@]}" >"$MAME_LOG" 2>&1 &
  MAME_PID=$!

  if wait_for_mame_window "$MAME_PID" 30; then
    echo "MAME window detected; server is still running."
  else
    rc=$?
    if [ "$rc" -eq 2 ]; then
      echo "play.sh: MAME exited during startup; see $MAME_LOG" >&2
    elif [ "$rc" -eq 3 ]; then
      echo "play.sh: window polling unavailable; waiting briefly for MAME to stay up."
      loops=0
      while [ "$loops" -lt 20 ]; do
        if ! kill -0 "$MAME_PID" 2>/dev/null; then
          echo "play.sh: MAME exited during startup; see $MAME_LOG" >&2
          break
        fi
        sleep 0.25
        loops=$((loops + 1))
      done
    else
      echo "play.sh: MAME window not detected after 30s; continuing. Check $MAME_LOG and use --rect x,y,w,h if needed." >&2
    fi
  fi
fi

set +e
wait "$SERVER_PID"
SERVER_RC=$?
set -e
exit "$SERVER_RC"
