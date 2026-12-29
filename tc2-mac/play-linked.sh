#!/bin/bash
# ---------------------------------------------------------------------------
# Time Crisis II local link-play launcher for macOS (native arm64 build).
#
# Opens TWO visible, windowed, sound-enabled MAME instances:
#   RED  (LEFT/RED,  cwd cabinets/red )  - TCP listener on 127.0.0.1:9876
#   BLUE (RIGHT/BLUE, cwd cabinets/blue) - connects to 127.0.0.1:9876 ~3 s later
#
# Isolation / safety:
#   * loopback only (red binds 127.0.0.1 explicitly, never 0.0.0.0)
#   * per-cabinet cfg/nvram/snapshot/state/input dirs under ./cabinets
#   * -noreadconfig, explicit -rompath; nothing written outside this folder
#   * port availability checked passively with lsof (never connects to a game)
#   * the listener is accepted only if its PID is this run's RED child and it
#     is bound exclusively to 127.0.0.1; the link is confirmed via the
#     loopback ESTABLISHED pair (own PIDs) + both emulator logs
#   * only its own two child PIDs (identity + cwd re-checked) are signalled
#   * ambient NAMCOS23_PATCH_* switches are cleared (verified defaults only)
#   * no ROM downloads, no installs, no elevation; optional post-link window
#     placement uses Accessibility only if already trusted (never prompts) and
#     touches only this run's two PIDs
#
# Environment overrides (optional):
#   TC2_BIN         path to mametc2      (default ./src/mametc2; must be inside kit root)
#   TC2_ROMPATH     ROM directory        (default ~/mame/roms; read-only)
#   TC2_CABINETS    cabinet state root   (default ./cabinets; relative OK, must be inside kit root)
#   TC2_PORT        loopback TCP port    (default 9876)
#   TC2_STAGGER     red->blue seconds    (default 3)
#   TC2_RESOLUTION  window size          (default 800x600)
#   TC2_VIDEO       MAME -video value    (default auto -> SDL OpenGL on macOS)
#   TC2_SOUND       MAME -sound value    (default sdl -> SDL3 audio; explicit
#                   none/auto/coreaudio values are passed through unchanged)
#   TC2_ARRANGE     on|off linked window placement RED left / BLUE right (default on)
#   TC2_PYTHON      python3 with PyObjC for the window helper (default
#                   ../timecris-gyro/.venv/bin/python3 (sibling checkout) if
#                   present, else python3)
#   TC2_PHONE_DIR   opt-in phone input bridge dir (absolute private fresh dir
#                   directly under kit root, basename phone-session-*). When
#                   set, both cabinets load ./phone.lua with TC2_PHONE_SIDE=red
#                   or blue and read <dir>/red.txt or blue.txt each frame. When
#                   unset, launcher behaviour and MAME args are unchanged.
# ---------------------------------------------------------------------------
set -u

# Clear ambient fork test/debug switches so behaviour matches verified defaults.
while IFS='=' read -r _name _; do
    case "$_name" in NAMCOS23_PATCH_*) unset "$_name" ;; esac
done < <(env)
unset TC2_PHONE_SIDE

abspath() { python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$1"; }

ROOT="$(abspath "$(dirname "$0")")"
BIN="$(abspath "${TC2_BIN:-$ROOT/src/mametc2}")"
ROM="$(abspath "${TC2_ROMPATH:-$HOME/mame/roms}")"
CABROOT="${TC2_CABINETS:-$ROOT/cabinets}"
PORT="${TC2_PORT:-9876}"
STAGGER="${TC2_STAGGER:-3}"
RES="${TC2_RESOLUTION:-800x600}"
VIDEO_OPT="${TC2_VIDEO:-auto}"
SOUND_OPT="${TC2_SOUND:-sdl}"

red_pid=""
blue_pid=""

die() { echo "ERROR: $*" >&2; exit 1; }

inside_root() { # $1 = absolute path
    case "$1" in
        "$ROOT"|"$ROOT"/*) return 0 ;;
        *) return 1 ;;
    esac
}

# Identity check: the PID must still be our mametc2 binary running in $2.
own_pid() {
    local p="$1" dir="$2" comm cwd
    [ -n "$p" ] || return 1
    kill -0 "$p" 2>/dev/null || return 1
    comm="$(ps -p "$p" -o comm= 2>/dev/null | sed 's/^ *//')"
    [ "$comm" = "$BIN" ] || return 1
    cwd="$(lsof -a -p "$p" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1)"
    [ "$cwd" = "$dir" ] || return 1
    return 0
}

cleanup() {
    # Only ever signal the two PIDs this script started in this run, and only
    # while they still look like our own mametc2 process in its cabinet dir.
    local p dir i alive
    for p in "$blue_pid" "$red_pid"; do
        if [ -n "$p" ]; then
            if [ "$p" = "$blue_pid" ]; then dir="$BLUE_DIR"; else dir="$RED_DIR"; fi
            if own_pid "$p" "$dir"; then kill "$p" 2>/dev/null || true; fi
        fi
    done
    # Give them up to 4 s to exit, then force-kill only our own PIDs.
    # NOTE: MAME has no reliable SIGTERM shutdown path; a signalled cabinet
    # may exit without saving cfg/NVRAM; close both windows normally to persist settings.
    for i in $(seq 1 20); do
        alive=0
        for p in "$blue_pid" "$red_pid"; do
            if [ -n "$p" ]; then
                if [ "$p" = "$blue_pid" ]; then dir="$BLUE_DIR"; else dir="$RED_DIR"; fi
                own_pid "$p" "$dir" && alive=1
            fi
        done
        [ "$alive" = 0 ] && break
        sleep 0.2
    done
    for p in "$blue_pid" "$red_pid"; do
        if [ -n "$p" ]; then
            if [ "$p" = "$blue_pid" ]; then dir="$BLUE_DIR"; else dir="$RED_DIR"; fi
            if own_pid "$p" "$dir"; then kill -KILL "$p" 2>/dev/null || true; fi
        fi
    done
    if [ -n "$blue_pid" ] || [ -n "$red_pid" ]; then
        wait 2>/dev/null || true
    fi
    red_pid=""; blue_pid=""
}
# Optional post-link window placement (RED left, BLUE right). Never fatal:
# skips with guidance when headless, PyObjC/Accessibility is unavailable, or
# the helper cannot confirm placement. Only the two own child PIDs are passed.
arrange_linked_windows() {
    local helper="$ROOT/arrange-linked-windows.py" py="${TC2_PYTHON:-}" timeout="${TC2_ARRANGE_TIMEOUT:-12}"
    if [ "${TC2_ARRANGE:-on}" = off ]; then
        echo "Window layout skipped (TC2_ARRANGE=off)."
        return 0
    fi
    if [ "$VIDEO_OPT" = none ]; then
        echo "Window layout skipped (headless -video none)."
        return 0
    fi
    [ -f "$helper" ] || { echo "Window layout skipped: helper missing ($helper); drag windows apart if needed."; return 0; }
    if [ -z "$py" ]; then
        if [ -x "$ROOT/../timecris-gyro/.venv/bin/python3" ]; then
            py="$ROOT/../timecris-gyro/.venv/bin/python3"
        elif command -v python3 >/dev/null 2>&1; then
            py="$(command -v python3)"
        else
            echo "Window layout skipped: no python3 found; drag windows apart if needed."
            return 0
        fi
    elif [ ! -x "$py" ]; then
        echo "Window layout skipped: TC2_PYTHON is not executable ($py)."
        return 0
    fi
    "$py" "$helper" --left-pid "$red_pid" --right-pid "$blue_pid" \
        --bin "$BIN" --cwd-left "$RED_DIR" --cwd-right "$BLUE_DIR" \
        --timeout "$timeout" \
        || echo "Window layout skipped: helper did not complete; drag windows apart if needed."
}
on_signal() { echo; echo "Stopping both cabinets (own children only)..."; cleanup; exit 130; }
trap on_signal INT TERM HUP
trap cleanup EXIT

# ---- preflight ------------------------------------------------------------
[ -x "$BIN" ] || die "mametc2 not found/executable at $BIN (build it first; see ../docs/TC2-MAC.md)"
inside_root "$BIN" || die "TC2_BIN must point inside $ROOT (got $BIN)"
[ -d "$ROM" ] || die "ROM directory not found: $ROM (this launcher never downloads ROMs)"
[ -e "$ROM/timecrs2.zip" ] || [ -e "$ROM/timecrs2" ] || die "timecrs2 ROM set not found in $ROM (expected timecrs2.zip or unpacked timecrs2/)"
command -v lsof >/dev/null 2>&1 || die "lsof is required for the passive port-availability check"
[[ "$PORT" =~ ^[0-9]+$ ]] && [ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || die "invalid TC2_PORT '$PORT'"
[[ "$STAGGER" =~ ^[0-9]+([.][0-9]+)?$ ]] || die "invalid TC2_STAGGER '$STAGGER'"

# ---- optional phone input bridge (opt-in via TC2_PHONE_DIR) ----------------
PHONE_DIR=""
PHONE_ARGS=()
if [ -n "${TC2_PHONE_DIR:-}" ]; then
    case "${TC2_PHONE_DIR}" in
        /*) ;;
        *) die "TC2_PHONE_DIR must be an absolute path (got ${TC2_PHONE_DIR})" ;;
    esac
    PHONE_DIR="$(abspath "${TC2_PHONE_DIR}")"
    [ -d "$PHONE_DIR" ] || die "TC2_PHONE_DIR is not a directory: $PHONE_DIR"
    [ "$(dirname "$PHONE_DIR")" = "$ROOT" ] || die "TC2_PHONE_DIR must be a direct child of $ROOT (got $PHONE_DIR)"
    case "${PHONE_DIR##*/}" in
        phone-session-*) ;;
        *) die "TC2_PHONE_DIR basename must start with phone-session- (got $PHONE_DIR)" ;;
    esac
    [ -f "$ROOT/phone.lua" ] || die "phone input bridge script missing: $ROOT/phone.lua"
    PHONE_ARGS=(-autoboot_script "$ROOT/phone.lua")
    echo "Phone input bridge ENABLED: dir=$PHONE_DIR (red.txt -> RED/P1, blue.txt -> BLUE/P2)"
fi

# ---- cabinet state (preserved across launches; always under kit root) ------
CABROOT="$(abspath "$CABROOT")"
inside_root "$CABROOT" || die "TC2_CABINETS must resolve inside $ROOT (got $CABROOT)"
mkdir -p "$CABROOT" || die "cannot create cabinet root $CABROOT"
RED_DIR="$CABROOT/red"
BLUE_DIR="$CABROOT/blue"
mkdir -p "$RED_DIR" "$BLUE_DIR"

seed_cfg() { # $1 = cabinet dir, $2 = red|blue
    local dir="$1" side="$2" cfg="$1/cfg/timecrs2.cfg" jvs=""
    mkdir -p "$dir/cfg" "$dir/nvram" "$dir/snap" "$dir/state" "$dir/input"
    if [ -f "$cfg" ]; then
        # MAME persists the fork's built-in listener default ("0.0.0.0") into
        # cfg on exit; rewrite the linkplay block to loopback so that even a
        # bare launch from this cabinet dir cannot expose a wildcard listener.
        if grep -q '<linkplay' "$cfg"; then
            sed -i '' -E \
                -e 's/listen_host="[^"]*"/listen_host="127.0.0.1"/' \
                -e 's/connect_host="[^"]*"/connect_host="127.0.0.1"/' \
                -e 's/listen_port="[0-9]+"/listen_port="'"$PORT"'"/' \
                -e 's/connect_port="[0-9]+"/connect_port="'"$PORT"'"/' "$cfg"
        fi
        echo "Keeping existing cabinet settings (linkplay sanitised to 127.0.0.1:$PORT): $cfg"
        return 0
    fi
    [ "$side" = blue ] && jvs='
            <port tag=":JVS_PLAYER1" type="CONFIG" mask="16384" defvalue="0" value="16384" />'
    cat > "$cfg" <<EOF
<?xml version="1.0"?>
<mameconfig version="10">
    <system name="timecrs2">
        <input>
            <port tag=":DSW" type="DIPSWITCH" mask="8" defvalue="8" value="0" />${jvs}
        </input>
        <linkplay listen_host="127.0.0.1" listen_port="$PORT" connect_host="127.0.0.1" connect_port="$PORT" />
    </system>
</mameconfig>
EOF
    echo "Seeded $side cabinet (Link ID + Link Play DIP ON, loopback link cfg): $cfg"
}
seed_cfg "$RED_DIR" red
seed_cfg "$BLUE_DIR" blue

# ---- passive port check (never probes/connects to a live game) ------------
in_use="$(lsof -nP -iTCP:"$PORT" 2>/dev/null | awk 'NR>1')"
if [ -n "$in_use" ]; then
    echo "ERROR: TCP port $PORT is already in use; refusing to start." >&2
    echo "$in_use" >&2
    exit 1
fi

# ---- launch RED (listener, loopback only) ---------------------------------
echo "Launching RED  (LEFT/RED)  cwd=$RED_DIR  listener=127.0.0.1:$PORT"
( cd "$RED_DIR" && { [ -z "$PHONE_DIR" ] || export TC2_PHONE_SIDE=red; } && exec "$BIN" timecrs2 \
    -noreadconfig -window -nomaximize -resolution "$RES" -prescale 1 -nokeepaspect -skip_gameinfo \
    -video "$VIDEO_OPT" -sound "$SOUND_OPT" -log \
    -rompath "$ROM" \
    -cfg_directory "$RED_DIR/cfg" -nvram_directory "$RED_DIR/nvram" \
    -snapshot_directory "$RED_DIR/snap" -state_directory "$RED_DIR/state" -input_directory "$RED_DIR/input" \
    ${PHONE_ARGS[@]+"${PHONE_ARGS[@]}"} \
    -comm_localhost 127.0.0.1 -comm_localport "$PORT" -comm_remotehost "" \
    > "$RED_DIR/run.out" 2>&1 ) &
red_pid=$!
t0=$(python3 -c 'import time; print(time.time())')

# Wait for red's listener to appear (passive lsof poll, no TCP probe).
listening=0
for _ in $(seq 1 120); do
    if ! own_pid "$red_pid" "$RED_DIR"; then
        echo "ERROR: RED exited before opening its listener." >&2
        tail -n 20 "$RED_DIR/run.out" >&2 || true
        exit 1
    fi
    if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | awk 'NR>1' | grep -q .; then
        listening=1
        break
    fi
    sleep 0.25
done
if [ "$listening" != 1 ]; then
    echo "ERROR: RED did not open TCP $PORT within 30 s." >&2
    tail -n 20 "$RED_DIR/run.out" >&2 || true
    exit 1
fi
listen_info="$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | awk 'NR>1')"
# The listener must belong to THIS run's RED process ...
if ! printf '%s\n' "$listen_info" | awk -v p="$red_pid" '$2==p {f=1} END{exit !f}'; then
    echo "ERROR: TCP $PORT listener is not owned by RED pid $red_pid (foreign process); refusing to continue." >&2
    echo "$listen_info" >&2
    exit 1
fi
# ... and be bound exclusively to loopback.
if ! printf '%s\n' "$listen_info" | grep -q "127.0.0.1:$PORT (LISTEN)" || printf '%s\n' "$listen_info" | grep -qE "(0\.0\.0\.0|\*|\[::\]):$PORT"; then
    echo "ERROR: RED listener is not bound exclusively to 127.0.0.1:$PORT; refusing to continue." >&2
    echo "$listen_info" >&2
    exit 1
fi
echo "RED listening: $listen_info"

# Stagger: blue ~3 s after red started (red must be listening when blue dials).
sleep_for=$(python3 -c "import time; print(max(0.0, $STAGGER - (time.time() - $t0)))")
sleep "$sleep_for"

# ---- launch BLUE (connector, loopback) ------------------------------------
echo "Launching BLUE (RIGHT/BLUE) cwd=$BLUE_DIR  connector=127.0.0.1:$PORT"
( cd "$BLUE_DIR" && { [ -z "$PHONE_DIR" ] || export TC2_PHONE_SIDE=blue; } && exec "$BIN" timecrs2 \
    -noreadconfig -window -nomaximize -resolution "$RES" -prescale 1 -nokeepaspect -skip_gameinfo \
    -video "$VIDEO_OPT" -sound "$SOUND_OPT" -log \
    -rompath "$ROM" \
    -cfg_directory "$BLUE_DIR/cfg" -nvram_directory "$BLUE_DIR/nvram" \
    -snapshot_directory "$BLUE_DIR/snap" -state_directory "$BLUE_DIR/state" -input_directory "$BLUE_DIR/input" \
    ${PHONE_ARGS[@]+"${PHONE_ARGS[@]}"} \
    -comm_localhost "" -comm_remotehost 127.0.0.1 -comm_remoteport "$PORT" \
    > "$BLUE_DIR/run.out" 2>&1 ) &
blue_pid=$!

# Wait (max 20 s) for the actual link: an ESTABLISHED loopback pair owned by
# our two PIDs plus the fork's connect/accept log lines on both sides.  The
# emulator stays alive solo if the connect fails, so liveness alone is NOT
# proof of a link.
linked=0
for _ in $(seq 1 80); do
    if ! own_pid "$red_pid" "$RED_DIR" || ! own_pid "$blue_pid" "$BLUE_DIR"; then
        break
    fi
    pair_info="$(lsof -nP -iTCP:"$PORT" 2>/dev/null | awk 'NR>1')"
    if printf '%s\n' "$pair_info" | awk -v r="$red_pid" -v b="$blue_pid" -v port="$PORT" '
            $2==r && index($0, "127.0.0.1:" port "->127.0.0.1:") && /ESTABLISHED/ {x=1}
            $2==b && index($0, "->127.0.0.1:" port " (ESTABLISHED)") {y=1}
            END {exit !(x && y)}'; then
        if grep -q 'namco_c139: peer connected (incoming)' "$RED_DIR/error.log" 2>/dev/null \
           && grep -q "namco_c139: connected to peer at 127.0.0.1:$PORT" "$BLUE_DIR/error.log" 2>/dev/null; then
            linked=1
            break
        fi
    fi
    sleep 0.25
done

if [ "$linked" != 1 ]; then
    echo "ERROR: the two cabinets did NOT link over 127.0.0.1:$PORT (no loopback ESTABLISHED pair + connect/accept log lines within 20 s)." >&2
    echo "--- RED error.log (network lines) ---" >&2;  grep -i 'network\|peer\|connect\|link' "$RED_DIR/error.log" 2>/dev/null | tail -n 10 >&2 || true
    echo "--- BLUE error.log (network lines) ---" >&2; grep -i 'network\|peer\|connect\|link' "$BLUE_DIR/error.log" 2>/dev/null | tail -n 10 >&2 || true
    echo "--- BLUE run.out (tail) ---" >&2; tail -n 15 "$BLUE_DIR/run.out" >&2 || true
    exit 1
fi
pair_info="$(lsof -nP -iTCP:"$PORT" 2>/dev/null | awk 'NR>1')"
echo "Link verified (RED pid $red_pid <-> BLUE pid $blue_pid):"
echo "$pair_info"

arrange_linked_windows

cat <<EOF

Both cabinets are running and LINKED (two visible windows):
  RED  pid $red_pid   log $RED_DIR/error.log
  BLUE pid $blue_pid  log $BLUE_DIR/error.log
  Link: 127.0.0.1:$PORT (loopback only, verified ESTABLISHED pair)
  Cabinet state (cfg/nvram) lives in $CABROOT/red and $CABROOT/blue.
  Sound backend: $SOUND_OPT

Linked windows are placed RED LEFT / BLUE RIGHT automatically when possible
(native title bars and 4:3 content, sized down to fit the visible screen).
If placement was skipped (no Accessibility permission for the launching app,
headless, or TC2_ARRANGE=off), drag the windows apart manually. See the
Accessibility guidance printed above for automatic placement.

Wait for the boot countdown (NETWORK CHECK) to finish, then the attract/replay
screens should advance in LINK PLAY style. Insert coins (default 5 / 6 keys; see
Tab -> Input Settings) and shoot LINK PLAY on the mode-select screen.

IMPORTANT: close BOTH windows normally (or exit the game) to save settings,
calibration and NVRAM.  Ctrl+C here only stops the two processes and MAME
does not save on SIGTERM.
EOF

wait "$red_pid"; r=$?
red_pid=""
if [ -n "$blue_pid" ] && own_pid "$blue_pid" "$BLUE_DIR"; then
    wait "$blue_pid"; b=$?
else
    b="(already exited)"
fi
blue_pid=""
echo "Exited: RED=$r BLUE=$b"
[ "$r" = 0 ] || exit 1
