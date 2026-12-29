#!/bin/bash
# ---------------------------------------------------------------------------
# Reproducible headless smoke test for the TC2 phone input bridge:
#   phone.lua + play-linked.sh opt-in (TC2_PHONE_DIR / TC2_PHONE_SIDE).
#
# Safety:
#   * disposable state dirs under verify/phone-smoke-<timestamp>/ only
#   * private phone session dirs created by Python tempfile.mkdtemp under the
#     kit root (basename phone-session-*), removed on exit
#   * real mametc2 in headless mode (-video none -sound none -throttle -sleep),
#     loopback-only linkplay listener, explicit private cfg/nvram/state dirs
#   * no visible game window, no OS input, no ROM/source edits, no secret data
#   * only child PIDs started by this script are signalled
# ---------------------------------------------------------------------------
set -u

abspath() { python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$1"; }
ROOT="$(abspath "$(dirname "$0")/..")"
BIN="$(abspath "${TC2_BIN:-$ROOT/src/mametc2}")"
ROM="$(abspath "${TC2_ROMPATH:-$HOME/mame/roms}")"
RUN="$ROOT/verify/phone-smoke-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$RUN" || { echo "cannot create $RUN"; exit 2; }
echo "Evidence root: $RUN"

sessions=()
mame_pid=""
launcher_pid=""
cleanup() {
    if [ -n "$launcher_pid" ] && kill -0 "$launcher_pid" 2>/dev/null; then
        kill -TERM "$launcher_pid" 2>/dev/null || true
        for _ in 1 2 3 4 5 6 7 8 9 10; do
            kill -0 "$launcher_pid" 2>/dev/null || break
            sleep 0.2
        done
        kill -KILL "$launcher_pid" 2>/dev/null || true
    fi
    if [ -n "$mame_pid" ] && kill -0 "$mame_pid" 2>/dev/null; then
        kill -KILL "$mame_pid" 2>/dev/null || true
    fi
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
    d="$(python3 -c 'import tempfile,sys; print(tempfile.mkdtemp(prefix="phone-session-", dir=sys.argv[1]))' "$ROOT")" || return 1
    sessions+=("$d")
    SESSION_PATH="$d"
}

free_port() {
    python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'
}

[ -x "$BIN" ] || { echo "BLOCKED: missing $BIN"; exit 2; }
[ -d "$ROM" ] || { echo "BLOCKED: missing ROM dir $ROM"; exit 2; }
[ -e "$ROM/timecrs2.zip" ] || [ -e "$ROM/timecrs2" ] || { echo "BLOCKED: timecrs2 ROM missing"; exit 2; }

seed_cfg() { # $1 = dir, $2 = red|blue, $3 = loopback port
    local dir="$1" side="$2" port="$3" jvs=""
    mkdir -p "$dir/cfg" "$dir/nvram" "$dir/snap" "$dir/state" "$dir/input"
    [ "$side" = blue ] && jvs='
            <port tag=":JVS_PLAYER1" type="CONFIG" mask="16384" defvalue="0" value="16384" />'
    cat > "$dir/cfg/timecrs2.cfg" <<EOF
<?xml version="1.0"?>
<mameconfig version="10">
    <system name="timecrs2">
        <input>
            <port tag=":DSW" type="DIPSWITCH" mask="8" defvalue="8" value="0" />${jvs}
        </input>
        <linkplay listen_host="127.0.0.1" listen_port="$port" connect_host="127.0.0.1" connect_port="$port" />
    </system>
</mameconfig>
EOF
}

run_solo() { # $1 = side, $2 = seconds, $3 = harness path, $4 = session dir, $5 = run subdir
    local side="$1" secs="$2" harness="$3" session="$4" dir="$5" port
    mkdir -p "$dir"
    port="$(free_port)"
    seed_cfg "$dir" "$side" "$port"
    (
        cd "$dir" && exec "$BIN" timecrs2 \
            -noreadconfig -video none -sound none -throttle -sleep -seconds_to_run "$secs" \
            -skip_gameinfo -log -rompath "$ROM" \
            -cfg_directory "$dir/cfg" -nvram_directory "$dir/nvram" \
            -snapshot_directory "$dir/snap" -state_directory "$dir/state" -input_directory "$dir/input" \
            -autoboot_script "$harness" \
            -comm_localhost 127.0.0.1 -comm_localport "$port" -comm_remotehost "" \
            > "$dir/run.out" 2>&1
    ) &
    mame_pid=$!
    wait "$mame_pid"; local rc=$?
    mame_pid=""
    echo "solo $side exit=$rc port=$port"
    return "$rc"
}

# ---- harness 1: red/P1 bridge input + timing + stale/malformed/missing -----
cat > "$RUN/harness-main.lua" <<'LUA'
local SIDE = os.getenv("TC2_PHONE_SIDE")
local DIR = os.getenv("TC2_PHONE_DIR")
local path = DIR .. "/" .. SIDE .. ".txt"
local tmp = path .. ".tmp"
local fcount = 0
local function write_file(seq, x, y, fire, cover, pedal, coin)
    local f = io.open(tmp, "w")
    f:write(string.format("%d %d %d %d %d %d %d\n", seq, x, y, fire, cover, pedal, coin))
    f:close()
    os.rename(tmp, path)
end
local function write_raw(s)
    local f = io.open(tmp, "w")
    f:write(s)
    f:close()
    os.rename(tmp, path)
end
smoke_writer = emu.add_machine_frame_notifier(function()
    fcount = fcount + 1
    if fcount <= 20 then
        -- no file yet
    elseif fcount <= 50 then
        write_file(fcount, 5000, 5000, 0, 0, 0, 0)   -- neutral: pedal UP
    elseif fcount <= 80 then
        write_file(fcount, 0, 0, 1, 0, 1, 0)         -- play: fire + pedal DOWN
    elseif fcount <= 110 then
        write_file(fcount, 10000, 10000, 0, 1, 0, 0) -- look-down cover: pedal UP
    elseif fcount <= 140 then
        write_file(fcount, 5000, 5000, 0, 0, 0, 1)   -- coin only, no pedal
    elseif fcount <= 170 then
        write_file(fcount, 2500, 7500, 1, 0, 1, 1)   -- play: fire+pedal+coin
    elseif fcount <= 200 then
        -- stopped heartbeat: leave seq at 170 on disk
    elseif fcount <= 215 then
        write_file(fcount, 0, 10000, 1, 0, 1, 0)     -- fresh after stale
    elseif fcount <= 223 then
        write_raw("garbage not seven ints\n")
    elseif fcount <= 230 then
        -- legacy six-int line (would have held pedal under old contract) must
        -- be rejected as malformed and leave the pedal released
        write_raw("16 10000 10000 1 1 0\n")
    elseif fcount <= 245 then
        write_file(fcount, 10000, 0, 0, 0, 0, 1)
    elseif fcount <= 260 then
        os.remove(path)
    elseif fcount <= 280 then
        write_file(fcount, 4000, 6000, 1, 0, 1, 0)
    else
        write_file(5, 5000, 5000, 1, 0, 1, 0) -- backwards seq: must release, not apply
    end
end)
dofile(os.getenv("TC2_PHONE_LUA"))
smoke_probe = emu.add_machine_frame_notifier(function()
    local p1 = manager.machine.ioport.ports[':JVS_PLAYER1']
    local cp = manager.machine.ioport.ports[':JVS_COIN1']
    local gx = manager.machine.ioport.ports[':JVS_SCREEN_POSITION_INPUT_X1']
    local gy = manager.machine.ioport.ports[':JVS_SCREEN_POSITION_INPUT_Y1']
    local want = {
        [1]=1,[20]=1,[21]=1,[50]=1,
        [51]=1,[52]=1,[81]=1,[82]=1,
        [111]=1,[112]=1,[141]=1,[142]=1,
        [170]=1,[194]=1,[195]=1,[196]=1,
        [201]=1,[202]=1,[215]=1,[216]=1,[217]=1,[225]=1,
        [231]=1,[232]=1,[246]=1,[247]=1,
        [261]=1,[262]=1,[281]=1,[282]=1,
    }
    if want[fcount] then
        print(string.format("TEST probe f=%d p1=%08x coin=%08x gx=%04x gy=%04x",
            fcount, p1:read(), cp:read(), gx:read(), gy:read()))
    end
end)
LUA

# ---- harness 2: blue/P2 selection (red.txt ignored) ------------------------
cat > "$RUN/harness-side.lua" <<'LUA'
local DIR = os.getenv("TC2_PHONE_DIR")
local redpath = DIR .. "/red.txt"
local bluepath = DIR .. "/blue.txt"
local fcount = 0
local function write_file(path, seq, x, y, fire, cover, pedal, coin)
    local tmp = path .. ".tmp"
    local f = io.open(tmp, "w")
    f:write(string.format("%d %d %d %d %d %d %d\n", seq, x, y, fire, cover, pedal, coin))
    f:close()
    os.rename(tmp, path)
end
smoke_writer = emu.add_machine_frame_notifier(function()
    fcount = fcount + 1
    if fcount <= 25 then
        write_file(redpath, fcount, 0, 0, 1, 0, 1, 0)          -- red only (play)
    elseif fcount <= 45 then
        write_file(redpath, fcount, 0, 0, 1, 0, 1, 0)
        write_file(bluepath, fcount, 10000, 10000, 0, 1, 0, 0) -- cover: pedal UP
    elseif fcount <= 70 then
        write_file(redpath, fcount, 0, 0, 1, 0, 1, 0)
        write_file(bluepath, fcount, 10000, 10000, 0, 0, 1, 0) -- play: pedal DOWN
    else
        write_file(redpath, fcount, 0, 0, 1, 0, 1, 0)          -- blue seq stops at 70
    end
end)
dofile(os.getenv("TC2_PHONE_LUA"))
smoke_probe = emu.add_machine_frame_notifier(function()
    local p1 = manager.machine.ioport.ports[':JVS_PLAYER1']
    local cp = manager.machine.ioport.ports[':JVS_COIN1']
    local gx = manager.machine.ioport.ports[':JVS_SCREEN_POSITION_INPUT_X1']
    local gy = manager.machine.ioport.ports[':JVS_SCREEN_POSITION_INPUT_Y1']
    local want = {[1]=1,[25]=1,[26]=1,[27]=1,[45]=1,[46]=1,[47]=1,[70]=1,[94]=1,[95]=1,[96]=1}
    if want[fcount] then
        print(string.format("TEST probe f=%d p1=%08x coin=%08x gx=%04x gy=%04x",
            fcount, p1:read(), cp:read(), gx:read(), gy:read()))
    end
end)
LUA

ok=1
check() { if eval "$2"; then echo "PASS: $1"; else echo "FAIL: $1"; ok=0; fi; }
expect_probe() { # file "f=.. p1=.. coin=.. gx=.. gy=.."
    local file="$1" spec="$2" line
    line="TEST probe $spec"
    if grep -qxF -- "$line" "$file"; then
        echo "PASS: $line"
    else
        echo "FAIL: expected '$line' in $file"
        grep '^TEST probe' "$file" | sed 's/^/  got: /'
        ok=0
    fi
}

# ---- 1. red/P1 phone.lua behaviour -----------------------------------------
make_session; SESSION_RED="$SESSION_PATH"
export TC2_PHONE_LUA="$ROOT/phone.lua"
echo "=== MAIN red/P1 solo headless run (session $(basename "$SESSION_RED"))"
export TC2_PHONE_DIR="$SESSION_RED" TC2_PHONE_SIDE=red
run_solo red 5.5 "$RUN/harness-main.lua" "$SESSION_RED" "$RUN/red" || ok=0
RED_OUT="$RUN/red/run.out"
check "red phone bridge loaded with exact JVS range" "grep -q '^PHONE_BRIDGE ready side=red .*x=\[91,824\] y=\[38,285\]' '$RED_OUT'"
check "red missing file logged on startup" "grep -q '^PHONE_BRIDGE missing' '$RED_OUT'"
check "red active logged" "grep -q '^PHONE_BRIDGE active ' '$RED_OUT'"
check "red stopped-seq stale release logged at 25 frames" "grep -q '^PHONE_BRIDGE stale seq=170 frames=25' '$RED_OUT'"
check "red malformed file logged (garbage + legacy six-int line)" "grep -q '^PHONE_BRIDGE malformed' '$RED_OUT'"
check "red missing file after active logged" "[ \$(grep -c '^PHONE_BRIDGE missing' '$RED_OUT') -ge 2 ]"
check "red backwards seq logged as seq_reset" "grep -q '^PHONE_BRIDGE seq_reset seq=5' '$RED_OUT'"
check "no verify failures" "! grep -q '^PHONE_BRIDGE verify_fail' '$RED_OUT'"
# missing/neutral: pedal UP even with cover=0 neutral line
expect_probe "$RED_OUT" "f=1 p1=00000000 coin=00000000 gx=01c9 gy=00a1"
expect_probe "$RED_OUT" "f=20 p1=00000000 coin=00000000 gx=01c9 gy=00a1"
expect_probe "$RED_OUT" "f=21 p1=00000000 coin=00000000 gx=01c9 gy=00a1"
expect_probe "$RED_OUT" "f=50 p1=00000000 coin=00000000 gx=01c9 gy=00a1"
# play x=0,y=0 fire=1 pedal=1: analog same frame, trigger+pedal next frame
expect_probe "$RED_OUT" "f=51 p1=00000000 coin=00000000 gx=005b gy=0026"
expect_probe "$RED_OUT" "f=52 p1=00008001 coin=00000000 gx=005b gy=0026"
# look-down cover=1 pedal=0: digital released next frame (NO pedal inversion)
expect_probe "$RED_OUT" "f=81 p1=00008001 coin=00000000 gx=0338 gy=011d"
expect_probe "$RED_OUT" "f=82 p1=00000000 coin=00000000 gx=0338 gy=011d"
# neutral x/y cover=0 pedal=0 + coin=1: no implicit pedal from cover=0
expect_probe "$RED_OUT" "f=111 p1=00000000 coin=00000000 gx=01c9 gy=00a1"
expect_probe "$RED_OUT" "f=112 p1=00000000 coin=00000001 gx=01c9 gy=00a1"
# play x=2500,y=7500 fire=1 pedal=1 coin=1
expect_probe "$RED_OUT" "f=141 p1=00000000 coin=00000001 gx=0112 gy=00df"
expect_probe "$RED_OUT" "f=142 p1=00008001 coin=00000001 gx=0112 gy=00df"
# stopped seq: active through f194, analog clear f195, digital clear/pedal up f196
expect_probe "$RED_OUT" "f=194 p1=00008001 coin=00000001 gx=0112 gy=00df"
expect_probe "$RED_OUT" "f=195 p1=00008001 coin=00000001 gx=01c9 gy=00a1"
expect_probe "$RED_OUT" "f=196 p1=00000000 coin=00000000 gx=01c9 gy=00a1"
# resume fresh after stale (seq > 170), play pedal DOWN
expect_probe "$RED_OUT" "f=201 p1=00000000 coin=00000000 gx=005b gy=011d"
expect_probe "$RED_OUT" "f=202 p1=00008001 coin=00000000 gx=005b gy=011d"
expect_probe "$RED_OUT" "f=215 p1=00008001 coin=00000000 gx=005b gy=011d"
# malformed clears immediately (analog f216, digital f217)
expect_probe "$RED_OUT" "f=216 p1=00008001 coin=00000000 gx=01c9 gy=00a1"
expect_probe "$RED_OUT" "f=217 p1=00000000 coin=00000000 gx=01c9 gy=00a1"
# old six-int legacy line rejected: pedal stays released, analog default
expect_probe "$RED_OUT" "f=225 p1=00000000 coin=00000000 gx=01c9 gy=00a1"
# recover after malformed (cover=0 pedal=0 + coin)
expect_probe "$RED_OUT" "f=231 p1=00000000 coin=00000000 gx=0338 gy=0026"
expect_probe "$RED_OUT" "f=232 p1=00000000 coin=00000001 gx=0338 gy=0026"
# missing file clears
expect_probe "$RED_OUT" "f=246 p1=00000000 coin=00000001 gx=01c9 gy=00a1"
expect_probe "$RED_OUT" "f=247 p1=00000000 coin=00000000 gx=01c9 gy=00a1"
# recover after missing then reject backwards seq
expect_probe "$RED_OUT" "f=261 p1=00000000 coin=00000000 gx=0180 gy=00ba"
expect_probe "$RED_OUT" "f=262 p1=00008001 coin=00000000 gx=0180 gy=00ba"
expect_probe "$RED_OUT" "f=281 p1=00008001 coin=00000000 gx=01c9 gy=00a1"
expect_probe "$RED_OUT" "f=282 p1=00000000 coin=00000000 gx=01c9 gy=00a1"

# ---- 2. blue/P2 selection with Link ID bit set -----------------------------
make_session; SESSION_BLUE="$SESSION_PATH"
echo "=== BLUE/P2 side-selection solo headless run (session $(basename "$SESSION_BLUE"))"
export TC2_PHONE_DIR="$SESSION_BLUE" TC2_PHONE_SIDE=blue
run_solo blue 3.2 "$RUN/harness-side.lua" "$SESSION_BLUE" "$RUN/blue" || ok=0
BLUE_OUT="$RUN/blue/run.out"
check "blue phone bridge loaded" "grep -q '^PHONE_BRIDGE ready side=blue ' '$BLUE_OUT'"
check "blue stale seq=70 logged" "grep -q '^PHONE_BRIDGE stale seq=70 frames=25' '$BLUE_OUT'"
# red.txt only: blue should remain neutral (Link ID 0x4000 config bit present)
expect_probe "$BLUE_OUT" "f=1 p1=00004000 coin=00000000 gx=01c9 gy=00a1"
expect_probe "$BLUE_OUT" "f=25 p1=00004000 coin=00000000 gx=01c9 gy=00a1"
# blue cover=1 pedal=0: Link ID preserved, NO pedal (explicit pedal only)
expect_probe "$BLUE_OUT" "f=26 p1=00004000 coin=00000000 gx=0338 gy=011d"
expect_probe "$BLUE_OUT" "f=27 p1=00004000 coin=00000000 gx=0338 gy=011d"
expect_probe "$BLUE_OUT" "f=45 p1=00004000 coin=00000000 gx=0338 gy=011d"
# blue play cover=0 pedal=1: Link ID (0x4000) + explicit pedal (0x8000)
expect_probe "$BLUE_OUT" "f=46 p1=00004000 coin=00000000 gx=0338 gy=011d"
expect_probe "$BLUE_OUT" "f=47 p1=0000c000 coin=00000000 gx=0338 gy=011d"
expect_probe "$BLUE_OUT" "f=70 p1=0000c000 coin=00000000 gx=0338 gy=011d"
# blue seq stops at 70 while red keeps advancing: stale clears by f95/96
expect_probe "$BLUE_OUT" "f=94 p1=0000c000 coin=00000000 gx=0338 gy=011d"
expect_probe "$BLUE_OUT" "f=95 p1=0000c000 coin=00000000 gx=01c9 gy=00a1"
expect_probe "$BLUE_OUT" "f=96 p1=00004000 coin=00000000 gx=01c9 gy=00a1"

# ---- 3. launcher opt-in integration (headless pair, no visible windows) -----
make_session; SESSION_LNCH="$SESSION_PATH"
LPORT="$(free_port)"
echo "=== launcher opt-in headless linked run (port $LPORT, session $(basename "$SESSION_LNCH"))"
(
    export TC2_VIDEO=none TC2_SOUND=none
    export TC2_CABINETS="$RUN/launcher-cabinets"
    export TC2_PORT="$LPORT" TC2_STAGGER=1
    export TC2_PHONE_DIR="$SESSION_LNCH"
    exec "$ROOT/play-linked.sh"
) > "$RUN/launcher.log" 2>&1 &
launcher_pid=$!
linked=0
for _ in $(seq 1 160); do
    if ! kill -0 "$launcher_pid" 2>/dev/null; then break; fi
    if grep -q '^Link verified' "$RUN/launcher.log" 2>/dev/null; then linked=1; break; fi
    sleep 0.25
done
sleep 1
if kill -0 "$launcher_pid" 2>/dev/null; then
    kill -TERM "$launcher_pid" 2>/dev/null || true
    for _ in $(seq 1 50); do
        kill -0 "$launcher_pid" 2>/dev/null || break
        sleep 0.2
    done
    kill -KILL "$launcher_pid" 2>/dev/null || true
fi
wait "$launcher_pid" 2>/dev/null || true
launcher_pid=""
check "launcher headless pair linked over loopback" "[ '$linked' = 1 ]"
check "launcher reported phone bridge enabled" "grep -q '^Phone input bridge ENABLED:' '$RUN/launcher.log'"
check "launcher listener loopback-only" "grep -q '127.0.0.1:$LPORT (LISTEN)' '$RUN/launcher.log'"
check "red cabinet loaded phone.lua as side red" "grep -q '^PHONE_BRIDGE ready side=red ' '$RUN/launcher-cabinets/red/run.out'"
check "blue cabinet loaded phone.lua as side blue" "grep -q '^PHONE_BRIDGE ready side=blue ' '$RUN/launcher-cabinets/blue/run.out'"
check "blue cabinet phone bridge handles Link ID config bit" "! grep -q '^PHONE_BRIDGE verify_fail' '$RUN/launcher-cabinets/blue/run.out'"

# ---- 4. launcher opt-in validation is fail-closed ---------------------------
bad1="$(cd "$ROOT" && TC2_PHONE_DIR=relative/path ./play-linked.sh 2>&1)"; rc1=$?
check "launcher rejects relative TC2_PHONE_DIR (rc=$rc1)" "[ '$rc1' != 0 ] && printf '%s' \"\$bad1\" | grep -q 'must be an absolute path'"
bad2="$(cd "$ROOT" && TC2_PHONE_DIR=/tmp ./play-linked.sh 2>&1)"; rc2=$?
check "launcher rejects outside-root TC2_PHONE_DIR (rc=$rc2)" "[ '$rc2' != 0 ] && printf '%s' \"\$bad2\" | grep -q 'direct child'"
bad3="$(cd "$ROOT" && TC2_PHONE_DIR="$ROOT/verify" ./play-linked.sh 2>&1)"; rc3=$?
check "launcher rejects wrong basename TC2_PHONE_DIR (rc=$rc3)" "[ '$rc3' != 0 ] && printf '%s' \"\$bad3\" | grep -q 'phone-session-'"

# ---- summary -----------------------------------------------------------------
{
    echo "phone_bridge_smoke: $([ "$ok" = 1 ] && echo PASS || echo FAIL)"
    echo "evidence: $RUN"
    echo "binary: $BIN"
    echo "headless: -video none -sound none -throttle -sleep"
    echo "launcher integration: loopback only, headless, TC2_PHONE_DIR set"
} | tee "$RUN/summary.txt"
[ "$ok" = 1 ] && echo PHONE_SMOKE_PASS || echo PHONE_SMOKE_FAIL
[ "$ok" = 1 ]
