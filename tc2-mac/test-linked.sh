#!/bin/bash
# ---------------------------------------------------------------------------
# Reproducible, isolated HEADLESS smoke test for the linked-cabinet build.
#
#   * disposable state under ./verify/smoke-<timestamp>/ (never touches cabinets/)
#   * starts TWO instances of timecrs2 with separate cwd/cfg/nvram/state
#   * RED  = listener bound ONLY to 127.0.0.1:<port>   (verified with lsof)
#   * BLUE = connector to 127.0.0.1:<port>, started ~3 s after RED
#   * headless: -video none -sound none, throttled (NOT used by play-linked.sh)
#   * local test Lua reads RAM/ports and injects Coin / Gun Trigger / User Enter
#     fields inside the test processes only (no host clicks, no source hacks)
#   * internal PNG snapshots from both emulated screens at scheduled times
#   * bounded attempts (default up to 3 x ~60 s, wall cap 150 s per attempt)
#   * negative control (default on): BLUE points at an unused loopback port;
#     verifies no peer connection, no partner traffic, no LINK PLAY handshake
#   * only its own child PIDs are ever signalled; cleans up on exit/signals
#
# Environment overrides:
#   TC2_BIN, TC2_ROMPATH, TC2_PORT (default 9876), TC2_TEST_ATTEMPTS (3),
#   TC2_MAIN_SECONDS (56), TC2_NEG_SECONDS (42), TC2_TEST_NEGATIVE (1),
#   TC2_TEST_DIR (default ./verify)
# ---------------------------------------------------------------------------
set -u

# Clear ambient fork test/debug switches so behaviour matches verified defaults.
while IFS='=' read -r _name _; do
    case "$_name" in NAMCOS23_PATCH_*) unset "$_name" ;; esac
done < <(env)

abspath() { python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$1"; }
inside_root() { case "$1" in "$ROOT"|"$ROOT"/*) return 0 ;; *) return 1 ;; esac; }

ROOT="$(abspath "$(dirname "$0")")"
BIN="$(abspath "${TC2_BIN:-$ROOT/src/mametc2}")"
ROM="$(abspath "${TC2_ROMPATH:-$HOME/mame/roms}")"
PORT="${TC2_PORT:-9876}"
NEG_PORT=$((PORT + 1))
ATTEMPTS="${TC2_TEST_ATTEMPTS:-3}"
MAIN_SECONDS="${TC2_MAIN_SECONDS:-56}"
NEG_SECONDS="${TC2_NEG_SECONDS:-42}"
DO_NEG="${TC2_TEST_NEGATIVE:-1}"
TEST_BASE="${TC2_TEST_DIR:-$ROOT/verify}"
RUN_ROOT=""
WALL_LIMIT=150

red_pid=""; blue_pid=""
own_child() { # pid must still be our mametc2 binary
    local p="$1" comm
    [ -n "$p" ] || return 1
    kill -0 "$p" 2>/dev/null || return 1
    comm="$(ps -p "$p" -o comm= 2>/dev/null | sed 's/^ *//')"
    [ "$comm" = "$BIN" ]
}
cleanup_children() {
    local p i alive
    for p in "$blue_pid" "$red_pid"; do
        if own_child "$p"; then kill "$p" 2>/dev/null || true; fi
    done
    for i in 1 2 3 4 5 6 7 8 9 10; do
        alive=0
        for p in "$blue_pid" "$red_pid"; do
            own_child "$p" && alive=1
        done
        [ "$alive" = 0 ] && break
        sleep 0.2
    done
    for p in "$blue_pid" "$red_pid"; do
        if own_child "$p"; then kill -KILL "$p" 2>/dev/null || true; fi
    done
    if [ -n "$blue_pid" ] || [ -n "$red_pid" ]; then wait 2>/dev/null || true; fi
    red_pid=""; blue_pid=""
}
on_signal() { echo; echo "Stopping own test children..."; cleanup_children; exit 130; }
trap on_signal INT TERM HUP
trap cleanup_children EXIT

[ -x "$BIN" ] || { echo "BLOCKED: missing executable $BIN"; exit 2; }
inside_root "$BIN" || { echo "BLOCKED: TC2_BIN must point inside $ROOT (got $BIN)"; exit 2; }
[ -d "$ROM" ] || { echo "BLOCKED: missing ROM dir $ROM"; exit 2; }
[ -e "$ROM/timecrs2.zip" ] || [ -e "$ROM/timecrs2" ] || { echo "BLOCKED: timecrs2 ROM set missing in $ROM"; exit 2; }

TEST_BASE="$(abspath "$TEST_BASE")"
inside_root "$TEST_BASE" || { echo "BLOCKED: TC2_TEST_DIR must resolve inside $ROOT (got $TEST_BASE)"; exit 2; }
mkdir -p "$TEST_BASE" || { echo "BLOCKED: cannot create $TEST_BASE"; exit 2; }
RUN_ROOT="$TEST_BASE/smoke-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$RUN_ROOT"
echo "Evidence root: $RUN_ROOT"

# Lua probe template. @@SIDE@@ and @@OUTDIR@@ are substituted per attempt.
write_lua() { # $1 = dest file, $2 = side, $3 = outdir
    local dest="$1" side="$2" outdir="$3"
    cat > "$dest" <<LUA
local SIDE = "$side"
local OUTDIR = "$outdir"
local SNAP_EVERY = 3
local SNAP_START = 18
local m = manager.machine
local cpu = m.devices[':maincpu']
local sp = cpu.spaces['program']
local scr = m.screens[':screen']
local function u32(a) return sp:read_u32(a) end
local function u16(a) return sp:read_u16(a) end
local function u8(a) return sp:read_u8(a) end
local coin_port = m.ioport.ports[':JVS_COIN1']
local coin_f = coin_port:field(0x01)
local p1 = m.ioport.ports[':JVS_PLAYER1']
local trig_f = p1:field(0x01)
local enter_f = p1:field(0x02)
local gunx_port = m.ioport.ports[':JVS_SCREEN_POSITION_INPUT_X1']
local guny_port = m.ioport.ports[':JVS_SCREEN_POSITION_INPUT_Y1']
local gunx_f = gunx_port:field(0x0fff)
local guny_f = guny_port:field(0x0fff)
print(string.format("LUA_PROBE side=%s loaded system=%s screen=%dx%d", SIDE, m.system.name, scr.width, scr.height))
local frames = 0
local next_dump = 60
local next_snap = SNAP_START
local last_input = ""
local function win(t, a, b) return t >= a and t < b end
local function logline(s) print(s) end
probe_sub = emu.add_machine_frame_notifier(function()
  frames = frames + 1
  local t = m.time:as_double()
  -- Local test-only input injection (Coin / Gun Trigger / User Enter).
  local coin = win(t,22.0,22.2) or win(t,22.6,22.8) or win(t,23.2,23.4) or win(t,23.8,24.0)
            or win(t,24.4,24.6) or win(t,25.0,25.2) or win(t,25.6,25.8) or win(t,26.2,26.4)
  local trig = win(t,27.0,27.35) or win(t,30.0,30.35) or win(t,34.0,34.35) or win(t,38.0,38.35)
            or win(t,42.0,42.35) or win(t,46.0,46.35) or win(t,50.0,50.35) or win(t,54.0,54.35)
  local enter = win(t,28.0,28.3) or win(t,32.0,32.3)
  -- small local gun sweep during gameplay (test input fields only)
  local sweep = 0
  if t >= 33.0 then sweep = math.floor((t - 33.0) * 8.0) % 4 end
  if coin then coin_f:set_value(1) else coin_f:clear_value() end
  if trig then trig_f:set_value(1) else trig_f:clear_value() end
  if enter then enter_f:set_value(1) else enter_f:clear_value() end
  if sweep > 0 then
    local gx = ({[1]=350,[2]=457,[3]=560,[4]=457})[sweep]
    gunx_f:set_value(gx)
    guny_f:set_value(161)
  else
    gunx_f:clear_value()
    guny_f:clear_value()
  end
  local inp = (coin and "C" or "-") .. (trig and "T" or "-") .. (enter and "E" or "-") .. tostring(sweep)
  if inp ~= last_input then
    logline(string.format("INPUT side=%s t=%.3f f=%d %s", SIDE, t, frames, inp))
    last_input = inp
  end
  if frames >= next_dump then
    next_dump = next_dump + 60
    logline(string.format("PROBE side=%s t=%.3f f=%d state=%d cd=%d link=%d fail=%d alive=%d drift=%d fresh=%d mode=%d ka=%d role=%02x rec0=%08x rec1=%08x len=%d gate=%d idx=%d fcount=%d lcount=%d jvs=%08x coin=%08x gunx=%03x guny=%03x",
      SIDE, t, frames,
      u16(0x802CED8C), u16(0x802CE798), u16(0x802CEDDC), u16(0x802CEDE8),
      u16(0x802CEFB0), u16(0x802F3504), u8(0x802F3502), u32(0x802F3FD0), u32(0x802F3FD8),
      u8(0x802F3FFC), u32(0x802F43D0), u32(0x802F4844), u16(0x802F3910), u16(0x802CE894),
      u32(0x802CEE28), u32(0x802CED10), u16(0x802CEDD8), p1:read(), coin_port:read(),
      gunx_port:read(), guny_port:read()))
  end
  if t >= next_snap then
    local path = string.format("%s/snap/%s_%03d.png", OUTDIR, SIDE, math.floor(next_snap))
    local err = scr:snapshot(path)
    logline(string.format("SNAP side=%s t=%.3f frame=%d path=%s err=%s", SIDE, t, frames, path, tostring(err)))
    next_snap = next_snap + SNAP_EVERY
  end
end)
LUA
}

seed_cfg() { # $1 = dir, $2 = red|blue
    local dir="$1" side="$2" cfg="$1/cfg/timecrs2.cfg" jvs=""
    mkdir -p "$dir/cfg" "$dir/nvram" "$dir/snap" "$dir/state" "$dir/input"
    [ "$side" = blue ] && jvs='
            <port tag=":JVS_PLAYER1" type="CONFIG" mask="16384" defvalue="0" value="16384" />'
    cat > "$cfg" <<EOF
<?xml version="1.0"?>
<mameconfig version="10">
    <system name="timecrs2">
        <input>
            <port tag=":DSW" type="DIPSWITCH" mask="8" defvalue="8" value="0" />${jvs}
        </input>
    </system>
</mameconfig>
EOF
}

port_busy() { lsof -nP -iTCP:"$1" 2>/dev/null | awk 'NR>1' | grep -q .; }

# Run one paired attempt. Parameters: $1 = attempt dir, $2 = red seconds, $3 = blue seconds,
# $4 = blue target port, $5 = mode label (main|negative)
run_pair() {
    local dir="$1" rsecs="$2" bsecs="$3" bport="$4" label="$5"
    local red_dir="$dir/red" blue_dir="$dir/blue"
    local t0 r
    cleanup_children
    mkdir -p "$red_dir" "$blue_dir"
    seed_cfg "$red_dir" red
    seed_cfg "$blue_dir" blue
    write_lua "$dir/red.lua" red "$red_dir"
    write_lua "$dir/blue.lua" blue "$blue_dir"

    # Passive port availability checks (no TCP probes).
    if port_busy "$PORT"; then echo "PORT_BUSY $PORT before $label"; return 2; fi
    if [ "$bport" != "$PORT" ] && port_busy "$bport"; then echo "PORT_BUSY $bport before $label"; return 2; fi

    ( cd "$red_dir" && exec "$BIN" timecrs2 \
        -noreadconfig -video none -sound none -throttle -sleep -seconds_to_run "$rsecs" \
        -skip_gameinfo -log -rompath "$ROM" \
        -cfg_directory "$red_dir/cfg" -nvram_directory "$red_dir/nvram" \
        -snapshot_directory "$red_dir/snap" -state_directory "$red_dir/state" -input_directory "$red_dir/input" \
        -autoboot_script "$dir/red.lua" \
        -comm_localhost 127.0.0.1 -comm_localport "$PORT" -comm_remotehost "" \
        > "$red_dir/run.out" 2>&1 ) &
    red_pid=$!
    t0=$(python3 -c 'import time; print(time.time())')

    local listening=0
    for _ in $(seq 1 120); do
        if ! kill -0 "$red_pid" 2>/dev/null; then echo "RED_DIED_EARLY $label"; tail -5 "$red_dir/run.out"; return 3; fi
        if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | grep -q ":$PORT (LISTEN)"; then listening=1; break; fi
        sleep 0.25
    done
    lsof -nP -iTCP:"$PORT" -sTCP:LISTEN > "$dir/lsof-red-listen.txt" 2>&1
    if [ "$listening" != 1 ]; then echo "RED_NOT_LISTENING $label"; return 3; fi
    # The LISTEN socket must be owned by this attempt's RED process ...
    if ! awk -v p="$red_pid" 'NR>1 && $2==p {f=1} END{exit !f}' "$dir/lsof-red-listen.txt"; then
        echo "RED_LISTENER_PID_MISMATCH $label (expected red pid $red_pid)"; cat "$dir/lsof-red-listen.txt"; return 3
    fi
    # ... and bound exclusively to loopback.
    if ! grep -q "127.0.0.1:$PORT (LISTEN)" "$dir/lsof-red-listen.txt" || grep -qE "(0\.0\.0\.0|\*|\[::\]):$PORT" "$dir/lsof-red-listen.txt"; then
        echo "RED_BIND_NOT_LOOPBACK_ONLY $label"; cat "$dir/lsof-red-listen.txt"; return 3
    fi

    # ~3 s stagger from red start (red already listening).
    python3 -c "import time; time.sleep(max(0.0, 3.0 - (time.time() - $t0)))"

    ( cd "$blue_dir" && exec "$BIN" timecrs2 \
        -noreadconfig -video none -sound none -throttle -sleep -seconds_to_run "$bsecs" \
        -skip_gameinfo -log -rompath "$ROM" \
        -cfg_directory "$blue_dir/cfg" -nvram_directory "$blue_dir/nvram" \
        -snapshot_directory "$blue_dir/snap" -state_directory "$blue_dir/state" -input_directory "$blue_dir/input" \
        -autoboot_script "$dir/blue.lua" \
        -comm_localhost "" -comm_remotehost 127.0.0.1 -comm_remoteport "$bport" \
        > "$blue_dir/run.out" 2>&1 ) &
    blue_pid=$!

    echo "$red_pid $blue_pid" > "$dir/pids.txt"
    sleep 4
    lsof -nP -iTCP:"$PORT" > "$dir/lsof-during-4s.txt" 2>&1
    [ "$bport" != "$PORT" ] && lsof -nP -iTCP:"$bport" > "$dir/lsof-blue-target-4s.txt" 2>&1

    # Wait for both own children, bounded by WALL_LIMIT.
    local timedout=0
    while true; do
        local ralive=0 balive=0
        kill -0 "$red_pid" 2>/dev/null && ralive=1
        kill -0 "$blue_pid" 2>/dev/null && balive=1
        [ "$ralive" = 0 ] && [ "$balive" = 0 ] && break
        if [ "$(python3 -c "import time; print(int(time.time() - $t0))")" -ge "$WALL_LIMIT" ]; then timedout=1; break; fi
        sleep 0.5
    done
    lsof -nP -iTCP:"$PORT" > "$dir/lsof-end.txt" 2>&1

    r="0"; b="0"
    if [ "$timedout" = 1 ]; then
        echo "WALL_TIMEOUT $label (${WALL_LIMIT}s)"
        cleanup_children
        return 4
    fi
    wait "$red_pid" 2>/dev/null; r=$?
    wait "$blue_pid" 2>/dev/null; b=$?
    red_pid=""; blue_pid=""
    echo "EXIT $label red=$r blue=$b elapsed=$(( $(date +%s) - ${t0%.*} ))s"
    [ "$r" = 0 ] && [ "$b" = 0 ] || return 5
    return 0
}

# Verify main (linked) attempt via logs + RAM probe evidence.
verify_main() {
    local dir="$1" ok=1
    local red_out="$dir/red/run.out" blue_out="$dir/blue/run.out"
    local red_log="$dir/red/error.log" blue_log="$dir/blue/error.log"
    check() { if eval "$2"; then echo "  PASS: $1"; else echo "  FAIL: $1"; ok=0; fi; }
    echo "Verifying $dir"
    check "red network started listening" "grep -q 'namco_c139: network started (listening)' '$red_log'"
    check "red peer connected incoming"   "grep -q 'namco_c139: peer connected (incoming)' '$red_log'"
    check "blue network started connecting" "grep -q 'namco_c139: network started (connecting)' '$blue_log'"
    check "blue connected to 127.0.0.1:$PORT" "grep -q 'namco_c139: connected to peer at 127.0.0.1:$PORT' '$blue_log'"
    check "red VBLANK_LOCKSTEP baseline" "grep -q 'VBLANK_LOCKSTEP: baseline' '$red_log'"
    check "blue VBLANK_LOCKSTEP baseline" "grep -q 'VBLANK_LOCKSTEP: baseline' '$blue_log'"
    check "no network start failures" "! grep -q 'failed to start network' '$red_log' '$blue_log'"
    local rpid bpid listen_owner listen_ok pair_ok
    rpid=$(awk 'NR==1{print $1}' "$dir/pids.txt" 2>/dev/null)
    bpid=$(awk 'NR==1{print $2}' "$dir/pids.txt" 2>/dev/null)
    listen_owner=0
    if [ -n "$rpid" ] && awk -v p="$rpid" 'NR>1 && $2==p {f=1} END{exit !f}' "$dir/lsof-red-listen.txt"; then listen_owner=1; fi
    listen_ok=0
    if [ "$listen_owner" = 1 ] && grep -q "127.0.0.1:$PORT (LISTEN)" "$dir/lsof-red-listen.txt" && ! grep -qE '(0\.0\.0\.0|\*|\[::\]):$PORT' "$dir/lsof-red-listen.txt"; then listen_ok=1; fi
    pair_ok=0
    if [ -n "$rpid" ] && [ -n "$bpid" ] && awk -v r="$rpid" -v b="$bpid" -v port="$PORT" '
            NR>1 && $2==r && index($0, "127.0.0.1:" port "->127.0.0.1:") && /ESTABLISHED/ {x=1}
            NR>1 && $2==b && index($0, "->127.0.0.1:" port " (ESTABLISHED)") {y=1}
            END {exit !(x && y)}' "$dir/lsof-during-4s.txt"; then pair_ok=1; fi
    check "red lsof listener loopback-only, owned by red pid ($rpid)" "[ '$listen_ok' = 1 ]"
    check "loopback established pair in lsof owned by red+blue pids ($rpid/$bpid)" "[ '$pair_ok' = 1 ]"
    check "red probe file nonempty" "[ -s '$red_out' ]"
    check "blue probe file nonempty" "[ -s '$blue_out' ]"

    # RAM evidence: sustained validated link frames (link=0, fresh>=1, alive>=1, drift small).
    local r_ok b_ok r_game b_game
    r_ok=$(grep '^PROBE ' "$red_out" | awk '{for(i=1;i<=NF;i++){split($i,a,"="); v[a[1]]=a[2]} if(v["link"]==0 && v["fresh"]+0>=1 && v["alive"]+0>=1 && v["drift"]+0<16) n++} END{print n+0}')
    b_ok=$(grep '^PROBE ' "$blue_out" | awk '{for(i=1;i<=NF;i++){split($i,a,"="); v[a[1]]=a[2]} if(v["link"]==0 && v["fresh"]+0>=1 && v["alive"]+0>=1 && v["drift"]+0<16) n++} END{print n+0}')
    r_game=$(grep '^PROBE ' "$red_out" | awk '{for(i=1;i<=NF;i++){split($i,a,"="); v[a[1]]=a[2]} if(v["mode"]==2 && v["ka"]+0>=1) n++} END{print n+0}')
    b_game=$(grep '^PROBE ' "$blue_out" | awk '{for(i=1;i<=NF;i++){split($i,a,"="); v[a[1]]=a[2]} if(v["mode"]==2 && v["ka"]+0>=1) n++} END{print n+0}')
    check "sustained validated frames both cabs (red=$r_ok blue=$b_ok samples)" "[ '$r_ok' -ge 15 ] && [ '$b_ok' -ge 15 ]"
    check "in-game staging mode=2 with keepalive on both (red=$r_game blue=$b_game samples)" "[ '$r_game' -ge 8 ] && [ '$b_game' -ge 8 ]"
    local r_peer b_peer
    r_peer=$(grep '^PROBE ' "$red_out" | tail -1 | awk '{for(i=1;i<=NF;i++){split($i,a,"="); if(a[1]=="rec1") print a[2]}}')
    b_peer=$(grep '^PROBE ' "$blue_out" | tail -1 | awk '{for(i=1;i<=NF;i++){split($i,a,"="); if(a[1]=="rec1") print a[2]}}')
    check "partner record populated on both (red rec1=$r_peer blue rec1=$b_peer)" "[ -n '$r_peer' ] && [ '$r_peer' != 00000000 ] && [ -n '$b_peer' ] && [ '$b_peer' != 00000000 ]"
    check "internal snapshots captured both cabs" "[ \$(ls '$dir/red/snap'/*.png 2>/dev/null | wc -l | tr -d ' ') -ge 8 ] && [ \$(ls '$dir/blue/snap'/*.png 2>/dev/null | wc -l | tr -d ' ') -ge 8 ]"
    check "coin + trigger inputs logged" "grep -q '^INPUT .*C--' '$red_out' && grep -q '^INPUT .*-T-' '$red_out'"
    [ "$ok" = 1 ] || return 1
    echo "  SUMMARY red: validated_samples=$r_ok game_mode2_samples=$r_game rec1=$r_peer"
    echo "  SUMMARY blue: validated_samples=$b_ok game_mode2_samples=$b_game rec1=$b_peer"
    return 0
}

verify_negative() {
    local dir="$1" ok=1
    local red_log="$dir/red/error.log" blue_log="$dir/blue/error.log"
    local red_out="$dir/red/run.out" blue_out="$dir/blue/run.out"
    check() { if eval "$2"; then echo "  PASS: $1"; else echo "  FAIL: $1"; ok=0; fi; }
    echo "Verifying negative control $dir"
    check "red never accepted a peer" "! grep -q 'peer connected' '$red_log'"
    check "blue connect attempt failed (target $NEG_PORT)" "grep -q 'connect to 127.0.0.1:$NEG_PORT failed' '$blue_log'"
    local r_fresh b_fresh r_link b_link
    r_fresh=$(grep '^PROBE ' "$red_out" | awk '{for(i=1;i<=NF;i++){split($i,a,"="); v[a[1]]=a[2]} if(v["fresh"]+0>0) n++} END{print n+0}')
    b_fresh=$(grep '^PROBE ' "$blue_out" | awk '{for(i=1;i<=NF;i++){split($i,a,"="); v[a[1]]=a[2]} if(v["fresh"]+0>0) n++} END{print n+0}')
    r_link=$(grep '^PROBE ' "$red_out" | tail -1 | awk '{for(i=1;i<=NF;i++){split($i,a,"="); if(a[1]=="link") print a[2]}}')
    b_link=$(grep '^PROBE ' "$blue_out" | tail -1 | awk '{for(i=1;i<=NF;i++){split($i,a,"="); if(a[1]=="link") print a[2]}}')
    check "no validated peer frames either side (red fresh>0 samples=$r_fresh blue=$b_fresh)" "[ '$r_fresh' = 0 ] && [ '$b_fresh' = 0 ]"
    check "lsof shows no established link (only red listener)" "! grep -q ESTABLISHED '$dir/lsof-during-4s.txt' && grep -q '127.0.0.1:$PORT (LISTEN)' '$dir/lsof-during-4s.txt'"
    check "link layer reports timeout on both at end (red link=$r_link blue link=$b_link)" "[ '$r_link' = 2 ] && [ '$b_link' = 2 ]"
    check "negative snapshots captured" "[ \$(ls '$dir/red/snap'/*.png 2>/dev/null | wc -l | tr -d ' ') -ge 4 ] && [ \$(ls '$dir/blue/snap'/*.png 2>/dev/null | wc -l | tr -d ' ') -ge 4 ]"
    [ "$ok" = 1 ] || return 1
    return 0
}

# ---- main linked attempts -------------------------------------------------
main_ok=0; main_dir=""
for attempt in $(seq 1 "$ATTEMPTS"); do
    dir="$RUN_ROOT/main/attempt-$attempt"
    echo "=== MAIN attempt $attempt/$ATTEMPTS: $dir"
    if run_pair "$dir" "$MAIN_SECONDS" "$((MAIN_SECONDS - 3))" "$PORT" main; then
        if verify_main "$dir"; then main_ok=1; main_dir="$dir"; break; fi
    else
        echo "  run_pair failed (try $attempt)"
    fi
    [ "$attempt" -lt "$ATTEMPTS" ] && echo "  retrying in fresh disposable dir..."
done

# ---- negative control -----------------------------------------------------
neg_ok="skipped"; neg_dir=""
if [ "$DO_NEG" = 1 ] && [ "$main_ok" = 1 ]; then
    dir="$RUN_ROOT/negative"
    echo "=== NEGATIVE control: $dir (blue targets unused 127.0.0.1:$NEG_PORT)"
    if run_pair "$dir" "$NEG_SECONDS" "$((NEG_SECONDS - 2))" "$NEG_PORT" negative; then
        if verify_negative "$dir"; then neg_ok=1; neg_dir="$dir"; else neg_ok=0; fi
    else
        neg_ok=0
    fi
fi

# ---- summary --------------------------------------------------------------
{
    echo "linked_smoke_main: $([ "$main_ok" = 1 ] && echo PASS || echo FAIL)"
    echo "main_evidence: $main_dir"
    echo "negative_control: $([ "$neg_ok" = 1 ] && echo PASS || echo "$neg_ok")"
    echo "negative_evidence: $neg_dir"
    echo "binary: $BIN"
    echo "rompath: $ROM"
    echo "port: $PORT (red listener must be 127.0.0.1 only)"
    echo "headless: -video none -sound none -throttle (smoke test only)"
} | tee "$RUN_ROOT/summary.txt"

if [ "$main_ok" = 1 ] && { [ "$neg_ok" = 1 ] || [ "$neg_ok" = "skipped" ]; }; then
    echo "SMOKE_PASS"
    exit 0
else
    echo "SMOKE_FAIL"
    exit 1
fi
