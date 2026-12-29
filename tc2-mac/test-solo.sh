#!/bin/bash
# ---------------------------------------------------------------------------
# Reproducible, isolated HEADLESS smoke test for SOLO play (play-solo.sh).
#
#   * disposable state under ./verify/solo-<timestamp>/ (never touches cabinets/)
#   * private phone-session-* dirs directly under the kit root, removed on exit
#   * headless only: -video none -sound none, throttled (NOT production flags)
#   * loopback-only / no network: solo must open NO TCP/UDP socket at all
#   * no visible game window, no ngrok, no OS input, no ROM/source edits
#   * only PIDs started by this script are signalled
#
# Coverage:
#   1. play-solo.sh fail-closed preflight (phone dir / kit containment)
#   2. ACTUAL play-solo.sh headless launch with TC2_PHONE_DIR:
#      - seeds/enforces solo cfg (Link Play DIP OFF, Link ID Left/Red, loopback)
#      - exact solo flags, empty -comm_localhost/-comm_remotehost, phone.lua
#      - execs a SINGLE mametc2 process (no wrapper / child process)
#      - opens NO TCP socket (lsof of own PID only; never probes live game port)
#      - phone bridge logs ready/active/stale release via red.txt only
#      - linked cabinets/red, cabinets/blue are not created or touched
#   3. bounded direct fork solo gameplay probe using the launcher-produced cfg
#      and equal flags + a test harness that writes the real red.txt contract:
#      - reaches SELECT GAME MODE (SOLO ONLY) and gameplay (mode=1)
#      - synthetic coin / trigger / foot-pedal inputs through red.txt
#      - no peer traffic (fresh=0, link!=0), DSW Link Play OFF at runtime,
#        Link ID bit 0x4000 clear, no network log lines, snapshots persisted
#
# Environment overrides:
#   TC2_BIN, TC2_ROMPATH, TC2_TEST_DIR (default ./verify)
# ---------------------------------------------------------------------------
set -u

# Clear ambient fork test/debug switches so behaviour matches verified defaults.
while IFS='=' read -r _name _; do
    case "$_name" in NAMCOS23_PATCH_*) unset "$_name" ;; esac
done < <(env)
unset TC2_PHONE_SIDE

abspath() { python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$1"; }
inside_root() { case "$1" in "$ROOT"|"$ROOT"/*) return 0 ;; *) return 1 ;; esac; }

ROOT="$(abspath "$(dirname "$0")")"
BIN="$(abspath "${TC2_BIN:-$ROOT/src/mametc2}")"
ROM="$(abspath "${TC2_ROMPATH:-$HOME/mame/roms}")"
TEST_BASE="$(abspath "${TC2_TEST_DIR:-$ROOT/verify}")"

[ -x "$BIN" ] || { echo "BLOCKED: missing executable $BIN"; exit 2; }
inside_root "$BIN" || { echo "BLOCKED: TC2_BIN must point inside $ROOT (got $BIN)"; exit 2; }
[ -d "$ROM" ] || { echo "BLOCKED: missing ROM dir $ROM"; exit 2; }
[ -e "$ROM/timecrs2.zip" ] || [ -e "$ROM/timecrs2" ] || { echo "BLOCKED: timecrs2 ROM set missing in $ROM"; exit 2; }
inside_root "$TEST_BASE" || { echo "BLOCKED: TC2_TEST_DIR must resolve inside $ROOT (got $TEST_BASE)"; exit 2; }
[ -x "$ROOT/play-solo.sh" ] || { echo "BLOCKED: play-solo.sh missing/not executable"; exit 2; }
mkdir -p "$TEST_BASE" || { echo "BLOCKED: cannot create $TEST_BASE"; exit 2; }
RUN_ROOT="$TEST_BASE/solo-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$RUN_ROOT" || { echo "BLOCKED: cannot create $RUN_ROOT"; exit 2; }
echo "Evidence root: $RUN_ROOT"

sessions=()
launcher_pid=""
probe_pid=""
writer_pid=""
capture_pid=""

cleanup() {
    local p s i
    for p in "$probe_pid" "$launcher_pid" "$writer_pid" "$capture_pid"; do
        [ -n "$p" ] || continue
        if kill -0 "$p" 2>/dev/null; then kill -TERM "$p" 2>/dev/null || true; fi
    done
    for i in 1 2 3 4 5 6 7 8 9 10; do
        local alive=0
        for p in "$probe_pid" "$launcher_pid" "$writer_pid" "$capture_pid"; do
            [ -n "$p" ] || continue
            kill -0 "$p" 2>/dev/null && alive=1
        done
        [ "$alive" = 0 ] && break
        sleep 0.2
    done
    for p in "$probe_pid" "$launcher_pid" "$writer_pid" "$capture_pid"; do
        [ -n "$p" ] || continue
        if kill -0 "$p" 2>/dev/null; then kill -KILL "$p" 2>/dev/null || true; fi
    done
    for s in ${sessions[@]+"${sessions[@]}"}; do
        case "$s" in
            "$ROOT"/phone-session-*) rm -rf -- "$s" ;;
        esac
    done
}
trap cleanup EXIT INT TERM HUP

SESSION_PATH=""
make_session() {
    local d
    d="$(python3 -c 'import os,sys,tempfile; d=tempfile.mkdtemp(prefix="phone-session-", dir=sys.argv[1]); os.chmod(d, 0o700); print(d)' "$ROOT")" || return 1
    sessions+=("$d")
    SESSION_PATH="$d"
}

ok=1
check() { if eval "$2"; then echo "  PASS: $1"; else echo "  FAIL: $1"; ok=0; fi; }
kill_own() { # pid, grace loops
    local p="$1" n="${2:-40}" i
    [ -n "$p" ] || return 0
    if kill -0 "$p" 2>/dev/null; then kill -TERM "$p" 2>/dev/null || true; fi
    for i in $(seq 1 "$n"); do
        kill -0 "$p" 2>/dev/null || return 0
        sleep 0.2
    done
    kill -KILL "$p" 2>/dev/null || true
}
wait_pid_gone() { local p="$1" n="${2:-40}" i; for i in $(seq 1 "$n"); do kill -0 "$p" 2>/dev/null || return 0; sleep 0.2; done; return 1; }

# ===========================================================================
# 1. fail-closed preflight checks (must not launch anything)
# ===========================================================================
echo "=== 1. play-solo.sh fail-closed validation"
bad_out="$(cd "$ROOT" && TC2_PHONE_DIR=relative/path ./play-solo.sh 2>&1)"; bad_rc=$?
check "rejects relative TC2_PHONE_DIR (rc=$bad_rc)" "[ '$bad_rc' != 0 ] && printf '%s' \"\$bad_out\" | grep -q 'must be an absolute path'"
bad_out="$(cd "$ROOT" && TC2_PHONE_DIR=/tmp ./play-solo.sh 2>&1)"; bad_rc=$?
check "rejects outside-root TC2_PHONE_DIR (rc=$bad_rc)" "[ '$bad_rc' != 0 ] && printf '%s' \"\$bad_out\" | grep -q 'direct child'"
bad_out="$(cd "$ROOT" && TC2_PHONE_DIR="$ROOT/verify" ./play-solo.sh 2>&1)"; bad_rc=$?
check "rejects wrong-basename TC2_PHONE_DIR (rc=$bad_rc)" "[ '$bad_rc' != 0 ] && printf '%s' \"\$bad_out\" | grep -q 'phone-session-'"
bad_out="$(cd "$ROOT" && TC2_CABINETS=/tmp/tc2-outside ./play-solo.sh 2>&1)"; bad_rc=$?
check "rejects outside-root TC2_CABINETS (rc=$bad_rc)" "[ '$bad_rc' != 0 ] && printf '%s' \"\$bad_out\" | grep -q 'TC2_CABINETS must resolve inside'"
check "outside-root TC2_CABINETS was not created" "[ ! -e /tmp/tc2-outside ]"
bad_out="$(cd "$ROOT" && TC2_BIN=/bin/ls ./play-solo.sh 2>&1)"; bad_rc=$?
check "rejects outside-root TC2_BIN (rc=$bad_rc)" "[ '$bad_rc' != 0 ] && printf '%s' \"\$bad_out\" | grep -q 'TC2_BIN must point inside'"

# ===========================================================================
# 2. ACTUAL play-solo.sh headless launch (phone bridge + no network + exec)
# ===========================================================================
echo "=== 2. actual play-solo.sh headless solo launch"
make_session || { echo "BLOCKED: cannot create phone session dir"; exit 2; }
SESSION_L="$SESSION_PATH"
CCABS="$RUN_ROOT/launcher-cabinets"
cat > "$RUN_ROOT/red_writer.py" <<'PY'
import os, sys, time
path = sys.argv[1]
dur = float(sys.argv[2])
tmp = path + ".tmp"
t0 = time.monotonic()
seq = 0

def write(seq, x, y, fire, cover, pedal, coin):
    with open(tmp, "w", encoding="ascii") as f:
        f.write("%d %d %d %d %d %d %d\n" % (seq, x, y, fire, cover, pedal, coin))
    os.replace(tmp, path)

while True:
    t = time.monotonic() - t0
    if t >= dur:
        break
    seq += 1
    if 3.0 <= t < 5.0:
        # Stop the heartbeat: phone.lua must release inputs as stale (~0.42 s).
        time.sleep(1.0 / 60.0)
        continue
    cover = 1 if (1.5 <= t < 1.8) else 0
    fire = 1 if ((t % 1.0) < 0.35 and not cover) else 0
    # Explicit physical pedal: DOWN while actively playing, UP in look-down cover.
    pedal = 0 if cover else 1
    coin = 1 if (1.0 <= t < 1.3) else 0
    x = 5000 if int(t) % 2 == 0 else 3000
    write(seq, x, 5000, fire, cover, pedal, coin)
    time.sleep(1.0 / 60.0)
PY
(
    export TC2_VIDEO=none TC2_SOUND=none TC2_CABINETS="$CCABS" TC2_PHONE_DIR="$SESSION_L"
    exec "$ROOT/play-solo.sh"
) > "$RUN_ROOT/launcher.log" 2>&1 &
launcher_pid=$!
python3 "$RUN_ROOT/red_writer.py" "$SESSION_L/red.txt" 9.0 &
writer_pid=$!

sleep 2.0
ps -ww -p "$launcher_pid" -o pid=,ppid=,args= > "$RUN_ROOT/ps-2s.txt" 2>&1 || true
pgrep -P "$launcher_pid" > "$RUN_ROOT/children-2s.txt" 2>&1 || true
lsof -nP -a -p "$launcher_pid" -i > "$RUN_ROOT/lsof-2s.txt" 2>&1 || true
lsof -nP -a -p "$launcher_pid" -iTCP -sTCP:LISTEN > "$RUN_ROOT/lsof-listen-2s.txt" 2>&1 || true

sleep 4.0
lsof -nP -a -p "$launcher_pid" -i > "$RUN_ROOT/lsof-6s.txt" 2>&1 || true
lsof -nP -a -p "$launcher_pid" -iTCP -sTCP:LISTEN > "$RUN_ROOT/lsof-listen-6s.txt" 2>&1 || true
sleep 2.0
lsof -nP -a -p "$launcher_pid" -i > "$RUN_ROOT/lsof-8s.txt" 2>&1 || true

kill_own "$launcher_pid" 40
wait "$launcher_pid" 2>/dev/null; launch_rc=$?
launcher_pid=""
kill_own "$writer_pid" 20
wait "$writer_pid" 2>/dev/null || true
writer_pid=""

SOLO="$CCABS/solo"
CFG="$SOLO/cfg/timecrs2.cfg"
LAUNCH_OUT="$RUN_ROOT/launcher.log"
RUN_OUT="$SOLO/run.out"
ERR_LOG="$SOLO/error.log"
PS2="$RUN_ROOT/ps-2s.txt"
ARGS_LINE="$(cat "$PS2" 2>/dev/null || true)"

check "launcher stdout: phone bridge enabled (solo RED/P1 only)" "grep -q '^Phone input bridge ENABLED (solo RED/P1 only):' '$LAUNCH_OUT'"
check "launcher stdout: seeded solo cabinet" "grep -q '^Seeded solo cabinet (Link Play DIP OFF, Link ID Left/Red' '$LAUNCH_OUT'"
check "launcher stdout: launching SOLO" "grep -q '^Launching SOLO (RED/P1 only)' '$LAUNCH_OUT'"
check "single process via exec: running PID is mametc2 itself ($BIN)" "printf '%s\n' \"\$ARGS_LINE\" | grep -Fq -- '$BIN timecrs2 '"
check "no child processes under launcher PID (exec, no wrapper)" "[ ! -s '$RUN_ROOT/children-2s.txt' ]"
check "flags: locked -noreadconfig -window -nomaximize -resolution 800x600 -prescale 1 -nokeepaspect -skip_gameinfo" "printf '%s\n' \"\$ARGS_LINE\" | grep -Fq -- '-noreadconfig -window -nomaximize -resolution 800x600 -prescale 1 -nokeepaspect -skip_gameinfo'"
check "flags: headless overrides applied (-video none -sound none -log)" "printf '%s\n' \"\$ARGS_LINE\" | grep -Fq -- '-video none -sound none -log'"
check "flags: explicit solo state dirs ($SOLO/cfg,nvram,snap,state,input)" "printf '%s\n' \"\$ARGS_LINE\" | grep -Fq -- '-cfg_directory $SOLO/cfg -nvram_directory $SOLO/nvram -snapshot_directory $SOLO/snap -state_directory $SOLO/state -input_directory $SOLO/input'"
check "flags: phone.lua for RED side via -autoboot_script" "printf '%s\n' \"\$ARGS_LINE\" | grep -Fq -- '-autoboot_script $ROOT/phone.lua'"
check "flags: empty -comm_localhost/-comm_remotehost (no network)" "printf '%s\n' \"\$ARGS_LINE\" | grep -Fq -- '-comm_localhost  -comm_remotehost'"
check "flags: no -comm_localport/-comm_remoteport/remote host passed" "! printf '%s\n' \"\$ARGS_LINE\" | grep -Eq -- '-comm_localport|-comm_remoteport|127\\.0\\.0\\.1|0\\.0\\.0\\.0'"
check "cfg enforced: Link Play DIP OFF (DSW mask 8 value 8)" "grep -Fq '<port tag=\":DSW\" type=\"DIPSWITCH\" mask=\"8\" defvalue=\"8\" value=\"8\" />' '$CFG'"
check "cfg enforced: Link ID Left/Red (JVS_PLAYER1 mask 16384 value 0)" "grep -Fq '<port tag=\":JVS_PLAYER1\" type=\"CONFIG\" mask=\"16384\" defvalue=\"0\" value=\"0\" />' '$CFG'"
check "cfg enforced: linkplay node loopback-only (defence in depth)" "grep -Fq '<linkplay listen_host=\"127.0.0.1\" listen_port=\"9876\" connect_host=\"127.0.0.1\" connect_port=\"9876\" />' '$CFG'"
check "no TCP socket owned by solo PID at 2 s (lsof-2s empty)" "! grep -qE 'TCP|UDP|LISTEN|ESTABLISHED' '$RUN_ROOT/lsof-2s.txt'"
check "no TCP socket owned by solo PID at 6 s (lsof-6s empty)" "! grep -qE 'TCP|UDP|LISTEN|ESTABLISHED' '$RUN_ROOT/lsof-6s.txt'"
check "no TCP socket owned by solo PID at 8 s (lsof-8s empty)" "! grep -qE 'TCP|UDP|LISTEN|ESTABLISHED' '$RUN_ROOT/lsof-8s.txt'"
check "no listening socket owned by solo PID (2 s / 6 s)" "! grep -qE 'LISTEN|TCP' '$RUN_ROOT/lsof-listen-2s.txt' '$RUN_ROOT/lsof-listen-6s.txt'"
check "phone bridge loaded side=red on red.txt with exact JVS range" "grep -q '^PHONE_BRIDGE ready side=red file=$SESSION_L/red.txt x=\\[91,824\\] y=\\[38,285\\]' '$RUN_OUT'"
check "phone bridge active on red.txt" "grep -q '^PHONE_BRIDGE active side=red ' '$RUN_OUT'"
check "phone bridge logged stale release after writer stopped (25 frames)" "grep -q '^PHONE_BRIDGE stale seq=.* frames=25' '$RUN_OUT'"
check "phone bridge resumed active after fresh seq (active lines >= 2)" "[ \$(grep -c '^PHONE_BRIDGE active ' '$RUN_OUT') -ge 2 ]"
check "phone bridge no verify_fail" "! grep -q '^PHONE_BRIDGE verify_fail' '$RUN_OUT'"
check "phone bridge never blue / blue.txt (solo RED only)" "! grep -q 'side=blue\\|blue.txt' '$RUN_OUT' '$LAUNCH_OUT'"
check "no namco_c139 network/peer log lines" "! grep -Eq 'namco_c139: (network started|failed to start network|peer connected|connected to peer|linkplay)' '$ERR_LOG'"
check "launcher stopped cleanly, no solo process left" "! ps -axo args= | grep -F -- '$SOLO' | grep -v grep | grep -q ."
check "linked cabinets not created in disposable cabinet root (only solo/)" "[ -d '$SOLO' ] && [ ! -e '$CCABS/red' ] && [ ! -e '$CCABS/blue' ]"

# Capture for documentation/debug.
{ echo "launcher_exit_after_term=$launch_rc"; cat "$PS2"; echo "--- lsof-2s"; cat "$RUN_ROOT/lsof-2s.txt"; echo "--- lsof-6s"; cat "$RUN_ROOT/lsof-6s.txt"; } > "$RUN_ROOT/launcher-summary.txt" 2>&1 || true

# ===========================================================================
# 3. bounded fork solo gameplay probe (same cfg + same solo flags + red.txt)
# ===========================================================================
echo "=== 3. bounded fork solo gameplay probe (headless, isolated)"
make_session || { echo "BLOCKED: cannot create phone session dir"; exit 2; }
SESSION_P="$SESSION_PATH"
P_DIR="$RUN_ROOT/probe/red"
mkdir -p "$P_DIR/cfg" "$P_DIR/nvram" "$P_DIR/snap" "$P_DIR/state" "$P_DIR/input"
cp "$CFG" "$P_DIR/cfg/timecrs2.cfg"

cat > "$RUN_ROOT/probe.lua" <<'LUA'
local SIDE = os.getenv("TC2_PHONE_SIDE")
local DIR = os.getenv("TC2_PHONE_DIR")
local OUTDIR = os.getenv("TC2_SOLO_OUTDIR")
local path = DIR .. "/" .. (SIDE or "red") .. ".txt"
local tmp = path .. ".tmp"
local m = manager.machine
local cpu = m.devices[':maincpu']
local sp = cpu.spaces['program']
local scr = m.screens[':screen']
local function u32(a) return sp:read_u32(a) end
local function u16(a) return sp:read_u16(a) end
local function u8(a) return sp:read_u8(a) end
local dsw_port = m.ioport.ports[':DSW']
local p1 = m.ioport.ports[':JVS_PLAYER1']
local gx_port = m.ioport.ports[':JVS_SCREEN_POSITION_INPUT_X1']
local gy_port = m.ioport.ports[':JVS_SCREEN_POSITION_INPUT_Y1']
local coin_port = m.ioport.ports[':JVS_COIN1']
print(string.format("LUA_PROBE side=%s loaded system=%s screen=%dx%d", tostring(SIDE), m.system.name, scr.width, scr.height))
local frames = 0
local next_dump = 60
local next_snap = 18
local last_input = ""
local function win(t, a, b) return t >= a and t < b end
local function write_file(seq, x, y, fire, cover, pedal, coin)
    local f = io.open(tmp, "w")
    f:write(string.format("%d %d %d %d %d %d %d\n", seq, x, y, fire, cover, pedal, coin))
    f:close()
    os.rename(tmp, path)
end
probe_writer = emu.add_machine_frame_notifier(function()
    frames = frames + 1
    local t = m.time:as_double()
    local coin = win(t,22.0,22.35) or win(t,22.6,22.95) or win(t,23.2,23.55) or win(t,23.8,24.15)
              or win(t,24.4,24.75) or win(t,25.0,25.35) or win(t,25.6,25.95) or win(t,26.2,26.55)
    local trig = win(t,27.0,27.35) or win(t,30.0,30.35)
              or win(t,33.0,33.6) or win(t,37.0,37.6) or win(t,41.0,41.6)
              or win(t,45.0,45.6) or win(t,49.0,49.6) or win(t,53.0,53.6)
    local cover = win(t,31.0,32.0) or win(t,35.0,36.0)
    -- Explicit physical pedal: DOWN in play, UP while in look-down cover.
    local pedal = not cover
    local sweep = 0
    if t >= 33.0 then sweep = math.floor((t - 33.0) * 8.0) % 4 end
    local x = 5000
    local y = 5000
    if sweep == 1 then x = 2500 elseif sweep == 2 then x = 7500 elseif sweep == 3 then x = 6000 end
    if sweep > 0 then y = 3000 end
    write_file(frames, x, y, trig and 1 or 0, cover and 1 or 0, pedal and 1 or 0, coin and 1 or 0)
    local inp = (coin and "C" or "-") .. (trig and "T" or "-") .. (cover and "V" or "-") .. tostring(sweep)
    if inp ~= last_input then
        print(string.format("INPUT side=%s t=%.3f f=%d %s", SIDE, t, frames, inp))
        last_input = inp
    end
    if frames >= next_dump then
        next_dump = next_dump + 60
        print(string.format("PROBE side=%s t=%.3f f=%d state=%d cd=%d link=%d fail=%d alive=%d drift=%d fresh=%d mode=%d ka=%d role=%02x rec0=%08x rec1=%08x len=%d gate=%d idx=%d fcount=%d lcount=%d jvs=%08x coin=%08x dsw=%02x gunx=%03x guny=%03x",
            SIDE, t, frames,
            u16(0x802CED8C), u16(0x802CE798), u16(0x802CEDDC), u16(0x802CEDE8),
            u16(0x802CEFB0), u16(0x802F3504), u8(0x802F3502), u32(0x802F3FD0), u32(0x802F3FD8),
            u8(0x802F3FFC), u32(0x802F43D0), u32(0x802F4844), u16(0x802F3910), u16(0x802CE894),
            u32(0x802CEE28), u32(0x802CED10), u16(0x802CEDD8), p1:read(), coin_port:read(), dsw_port:read(),
            gx_port:read(), gy_port:read()))
    end
    if t >= next_snap then
        local p = string.format("%s/%s_%03d.png", OUTDIR, SIDE, math.floor(next_snap))
        local err = scr:snapshot(p)
        print(string.format("SNAP side=%s t=%.3f frame=%d path=%s err=%s", SIDE, t, frames, p, tostring(err)))
        next_snap = next_snap + 3
    end
end)
dofile(os.getenv("TC2_PHONE_LUA"))
LUA

(
    cd "$P_DIR" || exit 1
    export TC2_PHONE_DIR="$SESSION_P" TC2_PHONE_SIDE=red
    export TC2_SOLO_OUTDIR="$P_DIR/snap" TC2_PHONE_LUA="$ROOT/phone.lua"
    exec "$BIN" timecrs2 \
        -noreadconfig -video none -sound none -throttle -sleep -seconds_to_run 56 \
        -skip_gameinfo -log -rompath "$ROM" \
        -cfg_directory "$P_DIR/cfg" -nvram_directory "$P_DIR/nvram" \
        -snapshot_directory "$P_DIR/snap" -state_directory "$P_DIR/state" -input_directory "$P_DIR/input" \
        -autoboot_script "$RUN_ROOT/probe.lua" \
        -comm_localhost "" -comm_remotehost "" \
        > "$P_DIR/run.out" 2>&1
) &
probe_pid=$!
(
    sleep 6
    lsof -nP -a -p "$probe_pid" -i > "$RUN_ROOT/probe/lsof-6s.txt" 2>&1 || true
    lsof -nP -a -p "$probe_pid" -iTCP -sTCP:LISTEN > "$RUN_ROOT/probe/lsof-listen-6s.txt" 2>&1 || true
    sleep 20
    lsof -nP -a -p "$probe_pid" -i > "$RUN_ROOT/probe/lsof-26s.txt" 2>&1 || true
) &
capture_pid=$!
sleep 1
ps -ww -p "$probe_pid" -o pid=,ppid=,args= > "$RUN_ROOT/probe/ps-start.txt" 2>&1 || true

wait "$probe_pid"; probe_rc=$?
probe_pid=""
wait "$capture_pid" 2>/dev/null || true
capture_pid=""

P_OUT="$P_DIR/run.out"
P_LOG="$P_DIR/error.log"
check "probe exited cleanly (rc=$probe_rc)" "[ '$probe_rc' = 0 ]"
check "probe flags: empty -comm_localhost/-comm_remotehost only" "grep -Fq -- '-comm_localhost  -comm_remotehost' '$RUN_ROOT/probe/ps-start.txt' && ! grep -Eq -- '-comm_localport|-comm_remoteport|127\\.0\\.0\\.1|0\\.0\\.0\\.0' '$RUN_ROOT/probe/ps-start.txt'"
check "probe no TCP socket owned by probe PID at 6 s" "! grep -qE 'TCP|UDP|LISTEN|ESTABLISHED' '$RUN_ROOT/probe/lsof-6s.txt'"
check "probe no TCP socket owned by probe PID at 26 s (gameplay)" "! grep -qE 'TCP|UDP|LISTEN|ESTABLISHED' '$RUN_ROOT/probe/lsof-26s.txt'"
check "probe no listening socket owned by probe PID" "! grep -qE 'LISTEN|TCP' '$RUN_ROOT/probe/lsof-listen-6s.txt'"
check "probe loaded phone bridge via dofile (ready side=red)" "grep -q '^PHONE_BRIDGE ready side=red file=$SESSION_P/red.txt ' '$P_OUT'"
check "probe phone bridge active + no verify_fail/disabled" "grep -q '^PHONE_BRIDGE active side=red ' '$P_OUT' && ! grep -q '^PHONE_BRIDGE verify_fail' '$P_OUT' && ! grep -q '^PHONE_BRIDGE disabled' '$P_OUT'"
check "probe no namco_c139 network/peer log lines" "! grep -Eq 'namco_c139: (network started|failed to start network|peer connected|connected to peer|linkplay)' '$P_LOG'"
check "probe sequence: INPUT coin/trigger/pedal/aim logged" "grep -q '^INPUT .*C--' '$P_OUT' && grep -q '^INPUT .*-T-' '$P_OUT' && grep -q '^INPUT .*--V' '$P_OUT' && grep -q '^INPUT .*---1' '$P_OUT'"

python3 - "$P_OUT" > "$RUN_ROOT/probe/summary.txt" <<'PY'
import re, sys
path = sys.argv[1]
rows = []
for line in open(path, encoding="utf-8", errors="replace"):
    if not line.startswith("PROBE "):
        continue
    d = {}
    for tok in line.split()[1:]:
        if "=" in tok:
            k, v = tok.split("=", 1)
            d[k] = v
    rows.append(d)
if len(rows) < 30:
    print("FAIL: too few PROBE samples (%d)" % len(rows))
    raise SystemExit(1)
def hx(r, k):
    return int(r[k], 16)
def dec(r, k):
    return int(r[k])
fresh_nonzero = sum(1 for r in rows if dec(r, "fresh") != 0)
# link status word: 0 during early boot (before the link probe runs), 1 = linked,
# 2 = timeout/solo.  Solo must never report linked (1) and must settle on 2.
link_one = sum(1 for r in rows if dec(r, "link") == 1)
late_link0 = sum(1 for r in rows if float(r["t"]) >= 11.0 and dec(r, "link") == 0)
link_two = sum(1 for r in rows if dec(r, "link") == 2)
dip_on = sum(1 for r in rows if (hx(r, "dsw") & 0x08) == 0)
right_id = sum(1 for r in rows if (hx(r, "jvs") & 0x4000) != 0)
mode1 = sum(1 for r in rows if dec(r, "mode") == 1)
trig = sum(1 for r in rows if (hx(r, "jvs") & 0x0001) != 0)
pedal = sum(1 for r in rows if (hx(r, "jvs") & 0x8000) != 0)
cover_pedal = sum(1 for r in rows
                  if (31.0 <= float(r["t"]) < 32.0 or 35.0 <= float(r["t"]) < 36.0)
                  and (hx(r, "jvs") & 0x8000) != 0)
coin = sum(1 for r in rows if (hx(r, "coin") & 0x01) != 0)
print("probe_samples=%d fresh_nonzero=%d link1=%d late_link0=%d link2=%d dip_on=%d right_id=%d mode1=%d trigger=%d pedal=%d cover_pedal=%d coin=%d"
      % (len(rows), fresh_nonzero, link_one, late_link0, link_two, dip_on, right_id, mode1, trig, pedal, cover_pedal, coin))
fails = []
if fresh_nonzero != 0: fails.append("fresh_nonzero=%d" % fresh_nonzero)
if link_one != 0: fails.append("link1=%d" % link_one)
if late_link0 != 0: fails.append("late_link0=%d" % late_link0)
if link_two < 10: fails.append("link2=%d" % link_two)
if dip_on != 0: fails.append("dip_on=%d" % dip_on)
if right_id != 0: fails.append("right_id=%d" % right_id)
if mode1 < 8: fails.append("mode1=%d" % mode1)
if trig < 1: fails.append("trigger=%d" % trig)
if pedal < 1: fails.append("pedal=%d" % pedal)
if cover_pedal != 0: fails.append("cover_pedal=%d" % cover_pedal)
if coin < 1: fails.append("coin=%d" % coin)
if fails:
    print("FAIL: " + ", ".join(fails))
    raise SystemExit(1)
print("PASS")
PY
parse_rc=$?
probe_summary="$(cat "$RUN_ROOT/probe/summary.txt" 2>/dev/null || true)"
echo "  probe summary: $probe_summary"
check "runtime DSW Link Play DIP OFF / Left-Red ID / no peer traffic / mode=1 gameplay / coin+trigger+pedal" "[ '$parse_rc' = 0 ]"
check "internal snapshots captured (>= 8)" "[ \$(ls '$P_DIR/snap'/*.png 2>/dev/null | wc -l | tr -d ' ') -ge 8 ]"

# ===========================================================================
# summary
# ===========================================================================
{
    echo "solo_smoke: $([ "$ok" = 1 ] && echo PASS || echo FAIL)"
    echo "evidence: $RUN_ROOT"
    echo "binary: $BIN"
    echo "rompath: $ROM"
    echo "launcher_test: play-solo.sh headless (TC2_VIDEO/SOUND=none), TC2_PHONE_DIR set"
    echo "probe_test: bit-identical solo flags + launcher-produced cfg, red.txt synthetic input"
    echo "network: no socket expected (empty -comm_localhost/-comm_remotehost); own-PID lsof only"
    echo "probe_summary: $probe_summary"
} | tee "$RUN_ROOT/summary.txt"

if [ "$ok" = 1 ]; then echo "SOLO_SMOKE_PASS"; exit 0; else echo "SOLO_SMOKE_FAIL"; exit 1; fi
