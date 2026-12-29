#!/bin/bash
# Opt-in public tunnel for the live two-phone Time Crisis II session.
#
#   ./play-ngrok.sh start [linked|solo]
#                            # start ngrok + loopback live phone server (mode defaults
#                            # to linked), verify, replace an idle legacy session,
#                            # open local dashboard
#   ./play-ngrok.sh stop     # stop only this script's verified child processes
#   ./play-ngrok.sh status   # print public origin + private live status
#
# Safety: only the existing phone routes (/, /aim.js, /ws) are served by the
# local TLS listener behind ngrok. The keyed calibration dashboard stays on a
# separate loopback-only ephemeral port. Pairing tokens never leave their QR
# links; the private dashboard key is never printed. No cloud config changes.
set -euo pipefail
umask 077

SCRIPT_PATH="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
REPO="$(cd "$(dirname "$0")" && pwd)"
KIT="${TC2_KIT_DIR:-$REPO/../tc2-mac}"
LOG_DIR="${TC2_LOG_DIR:-$KIT/logs}"
STATE="$LOG_DIR/live-ngrok.state"
READY="$LOG_DIR/live-ngrok.ready"
DASH_URL_FILE="$LOG_DIR/live-phones-dashboard-url.txt"
PY="$REPO/.venv/bin/python"

pid_cmd() { ps -p "$1" -o command= 2>/dev/null || true; }
pid_alive() { [ -n "${1:-}" ] && kill -0 "$1" 2>/dev/null; }
is_phone_pid() {
    local cmd; cmd="$(pid_cmd "$1")"
    [[ "$cmd" == *"play-phones.py"* && "$cmd" != *"play-ngrok.sh"* && "$cmd" != *"--verify-tunnel"* ]]
}
is_ngrok_pid() {
    local cmd; cmd="$(pid_cmd "$1")"
    [[ "$cmd" == *"ngrok"* && "$cmd" == *"http"* && "$cmd" == *"127.0.0.1:${2}"* ]]
}
is_supervisor_pid() {
    local cmd; cmd="$(pid_cmd "$1")"
    [[ "$cmd" == *"play-ngrok.sh"* && "$cmd" == *"_supervise"* ]]
}
state_val() {
    local key="$1"
    [ -f "$STATE" ] || return 0
    awk -F= -v k="$key" '$1 == k { sub(/^[^=]*=/, ""); print; exit }' "$STATE"
}
write_ready() {
    local tmp="$READY.tmp.$$"
    printf '%s\n' "$1" > "$tmp"
    chmod 600 "$tmp"
    mv -f "$tmp" "$READY"
}
fail_start() {
    write_ready "FAIL $*"
    echo "FAIL: $*" >&2
    exit 1
}

# ---------------------------------------------------------------------------
# supervisor process: owns ngrok + play-phones.py and cleans them up on exit
# ---------------------------------------------------------------------------
cmd_supervise() {
    local port="$1" log="$2" ngrok_log="$3" new_url_file="$4" mode="$5"
    local PHONE_PID="" NGROK_PID="" ACTIVATED=0
    local SUP_PID=$$

    cleanup() {
        local rc=$?
        trap - EXIT INT TERM
        local pid
        for pid in "$PHONE_PID" "$NGROK_PID"; do
            if pid_alive "$pid"; then
                if is_phone_pid "$pid" || is_ngrok_pid "$pid" "$port"; then
                    kill -TERM "$pid" 2>/dev/null || true
                fi
            fi
        done
        local i
        for i in $(seq 1 50); do
            if ! pid_alive "$PHONE_PID" && ! pid_alive "$NGROK_PID"; then
                break
            fi
            sleep 0.1
        done
        for pid in "$PHONE_PID" "$NGROK_PID"; do
            if pid_alive "$pid"; then
                if is_phone_pid "$pid" || is_ngrok_pid "$pid" "$port"; then
                    kill -KILL "$pid" 2>/dev/null || true
                fi
            fi
        done
        wait 2>/dev/null || true
        if [ "$ACTIVATED" = "1" ] && [ -f "$new_url_file" ] \
                && [ -f "$DASH_URL_FILE" ] && cmp -s "$new_url_file" "$DASH_URL_FILE"; then
            rm -f "$DASH_URL_FILE"
        fi
        rm -f "$new_url_file" 2>/dev/null || true
        if [ -f "$STATE" ] && grep -qxF "supervisor_pid=$SUP_PID" "$STATE"; then
            rm -f "$STATE"
        fi
        exit "$rc"
    }
    trap cleanup EXIT
    trap 'exit 0' INT TERM

    # 1. ngrok: TLS upstream to loopback, no local inspector, default config.
    ngrok http "https://127.0.0.1:$port" --inspect=false \
        --log=stdout --log-format=json --log-level=info \
        >"$ngrok_log" 2>&1 &
    NGROK_PID=$!

    local raw_origin="" origin=""
    local i
    for i in $(seq 1 200); do
        if ! pid_alive "$NGROK_PID"; then
            fail_start "ngrok exited before publishing a tunnel URL (see $ngrok_log)"
        fi
        raw_origin="$("$PY" - "$ngrok_log" <<'PY'
import json, sys
url = None
try:
    with open(sys.argv[1], "r", encoding="utf-8", errors="replace") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except Exception:
                continue
            u = obj.get("url")
            if isinstance(u, str) and u.startswith("https://"):
                url = u
except OSError:
    pass
if url:
    print(url)
PY
)"
        if [ -n "$raw_origin" ]; then
            break
        fi
        sleep 0.1
    done
    if [ -z "$raw_origin" ]; then
        fail_start "timed out waiting for ngrok public URL (see $ngrok_log)"
    fi
    if ! origin="$("$PY" -c 'import server,sys; print(server.normalize_public_origin(sys.argv[1])[0])' "$raw_origin" 2>>"$log")"; then
        fail_start "ngrok reported an invalid public origin"
    fi

    # 2. Live phone server: loopback TLS on an unused port, public URLs only.
    "$PY" "$REPO/play-phones.py" --host 127.0.0.1 --port "$port" \
        --kit-dir "$KIT" --mode "$mode" \
        --public-url "$origin" --no-open \
        --dashboard-url-file "$new_url_file" >>"$log" 2>&1 &
    PHONE_PID=$!

    for i in $(seq 1 200); do
        if ! pid_alive "$PHONE_PID"; then
            fail_start "live phone server exited during startup (see $log)"
        fi
        if [ -s "$new_url_file" ] && "$PY" - "$port" <<'PY'
import socket, sys
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.settimeout(0.2)
try:
    s.connect(("127.0.0.1", int(sys.argv[1])))
    sys.exit(0)
except OSError:
    sys.exit(1)
finally:
    s.close()
PY
        then
            break
        fi
        sleep 0.1
    done
    if [ ! -s "$new_url_file" ] || ! pid_alive "$PHONE_PID"; then
        fail_start "live phone server did not become ready (see $log)"
    fi

    # 3. Local keyed dashboard must load on loopback (never printed here).
    if ! "$PY" - "$new_url_file" "$mode" <<'PY' >>"$log" 2>&1
import sys, urllib.request
url = open(sys.argv[1], "r", encoding="utf-8").read().strip()
mode = sys.argv[2]
expected = "SOLO CALIBRATION" if mode == "solo" else "TWO-PHONE CALIBRATION"
want_qr = 1 if mode == "solo" else 2
with urllib.request.urlopen(url, timeout=5) as r:
    body = r.read().decode("utf-8", "replace")
if (r.status != 200 or expected not in body
        or body.count('class="segno"') != want_qr
        or 'id="mode-linked"' not in body or 'id="mode-solo"' not in body):
    raise SystemExit("local dashboard check failed")
print("OK local dashboard serves %s QR calibration page (mode=%s)" %
      (want_qr, mode))
PY
    then
        fail_start "local dashboard verification failed (see $log)"
    fi

    # 4. Public verification: only existing phone routes; bad-token WSS only.
    local verify_out=""
    if ! verify_out="$("$PY" "$REPO/play-phones.py" --verify-tunnel "$origin" 2>&1)"; then
        printf '%s\n' "$verify_out" >>"$log"
        fail_start "public tunnel verification failed (see $log)"
    fi
    printf '%s\n' "$verify_out" >>"$log"

    # 5. Check any existing live session privately before touching anything.
    local old_info=""
    if ! old_info="$("$PY" - "$LOG_DIR" "$REPO" "$PHONE_PID" "$STATE" "$DASH_URL_FILE" <<'PY'
import json, os, re, subprocess, sys, urllib.request

log_dir, repo, new_phone = sys.argv[1], os.path.realpath(sys.argv[2]), int(sys.argv[3])
state_path, url_file = sys.argv[4], sys.argv[5]

candidates = []  # (pid, source, mode)
if os.path.isfile(state_path):
    vals = {}
    with open(state_path, "r", encoding="utf-8", errors="replace") as f:
        for line in f:
            if "=" in line:
                k, v = line.rstrip("\n").split("=", 1)
                vals[k] = v
    try:
        pid = int(vals.get("phone_pid", ""))
    except ValueError:
        pid = 0
    if pid > 1 and pid != new_phone:
        candidates.append((pid, state_path, "ngrok"))

try:
    names = sorted(os.listdir(log_dir))
except OSError:
    names = []
for name in names:
    if name.startswith("live-phones-") and name.endswith(".pid"):
        path = os.path.join(log_dir, name)
        try:
            with open(path, "r", encoding="utf-8", errors="replace") as f:
                pid = int(f.read().strip())
        except (OSError, ValueError):
            continue
        if pid > 1 and pid != new_phone:
            candidates.append((pid, path, "legacy"))

verified = []
seen = set()
for pid, src, mode in candidates:
    if pid in seen:
        continue
    seen.add(pid)
    try:
        os.kill(pid, 0)
    except OSError:
        continue
    cmd = subprocess.run(["ps", "-p", str(pid), "-o", "command="],
                         capture_output=True, text=True).stdout.strip()
    if "play-phones.py" not in cmd:
        print("AMBIGUOUS pid=%d source=%s is not play-phones.py" %
              (pid, os.path.basename(src)))
        raise SystemExit(2)
    try:
        lsof = subprocess.run(["lsof", "-a", "-p", str(pid), "-d", "cwd", "-Fn"],
                              capture_output=True, text=True, timeout=5).stdout
    except Exception:
        lsof = ""
    cwds = [ln[1:] for ln in lsof.splitlines() if ln.startswith("n")]
    if cwds and os.path.realpath(cwds[0]) != repo:
        print("AMBIGUOUS pid=%d wrong cwd" % pid)
        raise SystemExit(2)
    verified.append((pid, src, mode))

if not verified:
    print("NONE")
    raise SystemExit(0)
if len(verified) > 1:
    print("AMBIGUOUS multiple live sessions: " +
          ",".join(str(p) for p, _, _ in verified))
    raise SystemExit(2)

pid, src, mode = verified[0]
if not os.path.isfile(url_file):
    print("ERROR no dashboard URL file for existing pid=%d" % pid)
    raise SystemExit(3)
url = open(url_file, "r", encoding="utf-8").read().strip()
m = re.match(r"^http://127\.0\.0\.1:(\d+)/d/([A-Za-z0-9_-]+)/?$", url)
if not m:
    print("ERROR dashboard URL file format unexpected")
    raise SystemExit(3)
port, key = int(m.group(1)), m.group(2)
try:
    with urllib.request.urlopen(
            "http://127.0.0.1:%d/api/status?key=%s" % (port, key),
            timeout=5) as r:
        snap = json.loads(r.read().decode("utf-8"))
except Exception as exc:
    print("ERROR existing session status unreachable pid=%d (%s)" %
          (pid, type(exc).__name__))
    raise SystemExit(3)
phase = snap.get("phase")
launched = bool(snap.get("launched"))
selected = snap.get("mode") or "unknown"
locked = bool(snap.get("mode_locked"))
slots = snap.get("slots") or []
paired = any(bool(s.get("paired")) for s in slots)
calibrated = any(bool(s.get("calibrated")) for s in slots)
summary = ",".join(
    "%s:paired=%s,cal=%s,fresh=%s" %
    (s.get("side"), bool(s.get("paired")), bool(s.get("calibrated")),
     bool(s.get("fresh"))) for s in slots)
if (phase == "waiting" and not launched and not calibrated
        and not paired and not locked):
    print("REPLACE %d %s %s" % (pid, src, selected))
else:
    print("KEEP pid=%d mode=%s phase=%s launched=%s locked=%s calibrated=%s %s" %
          (pid, selected, phase, launched, locked, calibrated, summary))
PY
    )"; then
        fail_start "could not inspect existing live session safely (old service untouched)"
    fi

    case "$old_info" in
        NONE)
            ;;
        REPLACE\ *)
            local _tag old_pid old_src old_selected
            read -r _tag old_pid old_src old_selected <<<"$old_info"
            if [ "$old_src" = "ngrok" ]; then
                if ! "$SCRIPT_PATH" stop >/dev/null 2>&1; then
                    fail_start "could not stop previous managed live session (old service untouched)"
                fi
            else
                if ! is_phone_pid "$old_pid"; then
                    fail_start "existing session identity changed before stop (left untouched)"
                fi
                kill -INT "$old_pid" 2>/dev/null || true
                for i in $(seq 1 100); do
                    pid_alive "$old_pid" || break
                    sleep 0.1
                done
                if pid_alive "$old_pid"; then
                    is_phone_pid "$old_pid" && kill -TERM "$old_pid" 2>/dev/null || true
                    for i in $(seq 1 30); do
                        pid_alive "$old_pid" || break
                        sleep 0.1
                    done
                fi
                if pid_alive "$old_pid"; then
                    fail_start "existing idle session did not exit gracefully"
                fi
                rm -f "$old_src"
            fi
            ;;
        KEEP*)
            fail_start "existing live session is calibrated/playing/launched; left untouched ($old_info)"
            ;;
        *)
            fail_start "existing live session not safely replaceable ($old_info)"
            ;;
    esac

    # 6. Switch: update private dashboard URL file, record state, open browser.
    local tmp_url="$LOG_DIR/.live-url.$$"
    cat "$new_url_file" > "$tmp_url"
    chmod 600 "$tmp_url"
    mv -f "$tmp_url" "$DASH_URL_FILE"
    local dash_sha
    dash_sha="$(shasum -a 256 "$new_url_file" | awk '{print $1}')"
    local state_tmp="$STATE.tmp.$$"
    {
        printf 'supervisor_pid=%s\n' "$SUP_PID"
        printf 'phone_pid=%s\n' "$PHONE_PID"
        printf 'ngrok_pid=%s\n' "$NGROK_PID"
        printf 'port=%s\n' "$port"
        printf 'public_origin=%s\n' "$origin"
        printf 'log=%s\n' "$log"
        printf 'ngrok_log=%s\n' "$ngrok_log"
        printf 'dashboard_url_sha256=%s\n' "$dash_sha"
        printf 'mode=%s\n' "$mode"
    } > "$state_tmp"
    chmod 600 "$state_tmp"
    mv -f "$state_tmp" "$STATE"
    ACTIVATED=1

    local dash_url
    dash_url="$(cat "$new_url_file")"
    if open "$dash_url" >/dev/null 2>&1; then
        printf 'Opened new calibration dashboard in browser (loopback-only).\n' >>"$log"
    else
        printf 'WARN: could not run open; dashboard URL is in the private URL file.\n' >>"$log"
    fi

    write_ready "OK $origin"

    # 7. Stay detached as supervisor until either child exits or stop is called.
    while pid_alive "$PHONE_PID" && pid_alive "$NGROK_PID"; do
        sleep 1
    done
    echo "child exited; cleaning up tunnel session" >>"$log"
    exit 1
}

cmd_start() {
    local mode="${1:-linked}"
    if [ "$#" -gt 1 ]; then
        echo "error: extra arguments; usage: $0 start [linked|solo]" >&2
        exit 2
    fi
    case "$mode" in
        linked|solo) ;;
        *)
            echo "error: unknown mode '$mode' (expected linked or solo)" >&2
            exit 2
            ;;
    esac
    if [ ! -x "$PY" ]; then
        echo "error: python venv missing at $PY" >&2
        exit 1
    fi
    if ! command -v ngrok >/dev/null 2>&1; then
        echo "error: ngrok not installed" >&2
        exit 1
    fi
    mkdir -p "$LOG_DIR"
    chmod 700 "$LOG_DIR" 2>/dev/null || true
    if [ -f "$STATE" ]; then
        local sup phone existing_mode
        sup="$(state_val supervisor_pid)"
        phone="$(state_val phone_pid)"
        existing_mode="$(state_val mode)"
        if is_supervisor_pid "$sup" || is_phone_pid "$phone"; then
            echo "error: a live ngrok session (mode=${existing_mode:-unknown}) is already running; run '$0 stop' first" >&2
            exit 1
        fi
        rm -f "$STATE"
    fi
    local port
    port="$("$PY" - <<'PY'
import socket
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.bind(("127.0.0.1", 0))
print(s.getsockname()[1])
s.close()
PY
)"
    local ts log ngrok_log new_url_file
    ts="$(date +%Y%m%d-%H%M%S)"
    log="$LOG_DIR/live-ngrok-$ts.log"
    ngrok_log="$LOG_DIR/live-ngrok-$ts.ngrok.log"
    new_url_file="$LOG_DIR/.live-ngrok-$ts.url"
    : > "$log"; chmod 600 "$log"
    : > "$ngrok_log"; chmod 600 "$ngrok_log"
    rm -f "$READY"
    nohup /bin/bash "$SCRIPT_PATH" _supervise "$port" "$log" "$ngrok_log" "$new_url_file" "$mode" \
        >/dev/null 2>&1 </dev/null &
    local sup=$!
    disown "$sup" 2>/dev/null || true

    local i
    for i in $(seq 1 600); do
        [ -s "$READY" ] && break
        if ! pid_alive "$sup" && [ ! -s "$READY" ]; then
            break
        fi
        sleep 0.1
    done
    if [ ! -s "$READY" ]; then
        echo "error: startup timed out; see private log $log" >&2
        exit 1
    fi
    local result
    result="$(cat "$READY")"
    rm -f "$READY"
    case "$result" in
        OK\ *)
            local origin="${result#OK }"
            echo "Live ngrok session ready (mode=$mode; detached supervisor pid $sup)."
            echo "Public origin: $origin"
            echo "Private log: $log"
            echo "Dashboard URL file: $DASH_URL_FILE"
            echo "Stop with: $SCRIPT_PATH stop"
            exit 0
            ;;
        FAIL\ *)
            echo "error: ${result#FAIL }" >&2
            echo "Requested mode: $mode" >&2
            echo "Private logs: $log (ngrok: $ngrok_log)" >&2
            exit 1
            ;;
        *)
            echo "error: unexpected startup result" >&2
            exit 1
            ;;
    esac
}

cmd_stop() {
    local stopped=0
    if [ ! -f "$STATE" ]; then
        echo "no live ngrok session state file; nothing to stop"
        return 1
    fi
    local sup phone ngrok port dash_sha
    sup="$(state_val supervisor_pid)"
    phone="$(state_val phone_pid)"
    ngrok="$(state_val ngrok_pid)"
    port="$(state_val port)"
    dash_sha="$(state_val dashboard_url_sha256)"
    if is_supervisor_pid "$sup"; then
        kill -TERM "$sup" 2>/dev/null || true
        stopped=1
        local i
        for i in $(seq 1 150); do
            pid_alive "$sup" || break
            sleep 0.1
        done
        if pid_alive "$sup"; then
            is_supervisor_pid "$sup" && kill -KILL "$sup" 2>/dev/null || true
        fi
    fi
    local pid
    for pid in "$phone" "$ngrok"; do
        if pid_alive "$pid"; then
            if is_phone_pid "$pid" || is_ngrok_pid "$pid" "${port:-0}"; then
                kill -TERM "$pid" 2>/dev/null || true
                stopped=1
            fi
        fi
    done
    local i
    for i in $(seq 1 100); do
        if ! pid_alive "$phone" && ! pid_alive "$ngrok"; then
            break
        fi
        sleep 0.1
    done
    for pid in "$phone" "$ngrok"; do
        if pid_alive "$pid"; then
            if is_phone_pid "$pid" || is_ngrok_pid "$pid" "${port:-0}"; then
                kill -KILL "$pid" 2>/dev/null || true
                stopped=1
            fi
        fi
    done
    wait 2>/dev/null || true
    rm -f "$STATE" "$READY"
    if [ -n "$dash_sha" ] && [ -f "$DASH_URL_FILE" ]; then
        local cur_sha
        cur_sha="$(shasum -a 256 "$DASH_URL_FILE" | awk '{print $1}')"
        if [ "$cur_sha" = "$dash_sha" ]; then
            rm -f "$DASH_URL_FILE"
        fi
    fi
    if pid_alive "$phone" || pid_alive "$ngrok"; then
        echo "warning: a verified child process is still alive" >&2
        return 1
    fi
    echo "stopped live ngrok session (own children cleaned up)"
    return 0
}

cmd_status() {
    if [ ! -f "$STATE" ]; then
        echo "state: stopped (no $STATE)"
        return 1
    fi
    local sup phone ngrok port origin log expected_mode
    sup="$(state_val supervisor_pid)"
    phone="$(state_val phone_pid)"
    ngrok="$(state_val ngrok_pid)"
    port="$(state_val port)"
    origin="$(state_val public_origin)"
    log="$(state_val log)"
    expected_mode="$(state_val mode)"
    echo "supervisor_pid=$sup supervisor_alive=$(pid_alive "$sup" && is_supervisor_pid "$sup" && echo yes || echo no)"
    echo "phone_pid=$phone phone_alive=$(pid_alive "$phone" && is_phone_pid "$phone" && echo yes || echo no)"
    echo "ngrok_pid=$ngrok ngrok_alive=$(pid_alive "$ngrok" && is_ngrok_pid "$ngrok" "$port" && echo yes || echo no)"
    echo "public_origin=$origin local_phone_port=$port requested_mode=${expected_mode:-unknown}"
    echo "private_log=$log"
    if [ -f "$DASH_URL_FILE" ]; then
        echo "dashboard_url_file=$DASH_URL_FILE mode=$(stat -f '%Lp' "$DASH_URL_FILE" 2>/dev/null || echo '?')"
        "$PY" - "$DASH_URL_FILE" <<'PY'
import json, re, sys, urllib.request
url = open(sys.argv[1], "r", encoding="utf-8").read().strip()
m = re.match(r"^http://127\.0\.0\.1:(\d+)/d/([A-Za-z0-9_-]+)/?$", url)
if not m:
    print("status: ERROR dashboard URL file format unexpected")
    raise SystemExit(1)
port, key = int(m.group(1)), m.group(2)
try:
    with urllib.request.urlopen(
            "http://127.0.0.1:%d/api/status?key=%s" % (port, key),
            timeout=5) as r:
        snap = json.loads(r.read().decode("utf-8"))
except Exception as exc:
    print("status: ERROR unreachable (%s)" % type(exc).__name__)
    raise SystemExit(1)
parts = []
for s in snap.get("slots") or []:
    parts.append("%s:paired=%s,calibrated=%s,fresh=%s,active=%s" %
                 (s.get("side"), bool(s.get("paired")),
                  bool(s.get("calibrated")), bool(s.get("fresh")),
                  bool(s.get("active"))))
print("status: mode=%s locked=%s phase=%s launched=%s both_ready=%s progress_ms=%s" %
      (snap.get("mode"), bool(snap.get("mode_locked")), snap.get("phase"),
       bool(snap.get("launched")), bool(snap.get("both_ready")),
       snap.get("progress_ms")))
print("players: " + " ".join(parts))
PY
    else
        echo "dashboard_url_file=missing"
    fi
    pid_alive "$sup" && is_supervisor_pid "$sup"
}

case "${1:-start}" in
    start)
        if [ "$#" -gt 2 ]; then
            echo "usage: $0 start [linked|solo]" >&2
            exit 2
        fi
        cmd_start "${2:-linked}"
        ;;
    stop) cmd_stop ;;
    status) cmd_status ;;
    _supervise) shift; cmd_supervise "$@" ;;
    *)
        echo "usage: $0 {start [linked|solo]|stop|status}" >&2
        exit 2
        ;;
esac
