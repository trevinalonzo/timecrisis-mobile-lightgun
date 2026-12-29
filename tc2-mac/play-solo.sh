#!/bin/bash
# ---------------------------------------------------------------------------
# Time Crisis II SOLO launcher for macOS (native arm64 build).
#
# Opens ONE visible, windowed, sound-enabled MAME instance:
#   RED / P1 only  (cwd cabinets/solo)  - Link Play DIP OFF, no network at all
#
# Solo vs linked:
#   * link play  : ./play-linked.sh (unmodified) - two cabinets, loopback TCP link
#   * solo play  : ./play-solo.sh  (this script) - one cabinet, RED/P1 only
#   The solo game mode is forced by DIP:5 "Link Play Enabled" OFF (port :DSW
#   mask 0x08 value 0x08) plus the Link ID machine config Left/Red (0x4000=0),
#   and the fork is given empty -comm_localhost/-comm_remotehost so it starts
#   no listener and no connector (no TCP socket can be opened by this game).
#
# Isolation / safety:
#   * per-mode persistent solo state: <TC2_CABINETS>/solo/{cfg,nvram,snap,state,input}
#     (never touches cabinets/red or cabinets/blue used by linked play)
#   * every launch re-sanitises the solo cfg: Link Play DIP OFF, Link ID
#     Left/Red and a loopback-only <linkplay> node (defence in depth only; the
#     empty -comm_* flags above mean the <linkplay> node is never used)
#   * -noreadconfig (as linked), explicit -rompath; nothing written outside
#     this kit folder
#   * ambient NAMCOS23_PATCH_* switches are cleared (verified defaults only)
#   * no ROM downloads, no installs, no elevation, no OS input, no GUI automation
#   * no passive/active TCP port probe: solo never binds or connects, so it
#     cannot collide with a running linked session on 127.0.0.1:9876
#   * the script replaces itself with the single MAME binary via exec, so the
#     process the parent launch flow signals/exits is the emulator itself (no
#     wrapper/child left behind, exit status is MAME's)
#
# Environment overrides (optional):
#   TC2_BIN         path to mametc2      (default ./src/mametc2; must be inside kit root)
#   TC2_ROMPATH     ROM directory        (default ~/mame/roms; read-only)
#   TC2_CABINETS    cabinet state root   (default ./cabinets; relative OK, must be inside kit root)
#   TC2_RESOLUTION  window size          (default 800x600)
#   TC2_VIDEO       MAME -video value    (default auto -> SDL OpenGL on macOS)
#   TC2_SOUND       MAME -sound value    (default sdl -> SDL3 audio; explicit
#                   none/auto/coreaudio values are passed through unchanged)
#   TC2_PHONE_DIR   opt-in phone input bridge dir (absolute private fresh dir
#                   directly under kit root, basename phone-session-*). When
#                   set, the single RED cabinet loads ./phone.lua with
#                   TC2_PHONE_SIDE=red and reads <dir>/red.txt each frame
#                   (blue.txt is never read; only RED can register/control).
#                   When unset, launcher behaviour and MAME args are unchanged.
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
RES="${TC2_RESOLUTION:-800x600}"
VIDEO_OPT="${TC2_VIDEO:-auto}"
SOUND_OPT="${TC2_SOUND:-sdl}"

die() { echo "ERROR: $*" >&2; exit 1; }

inside_root() { # $1 = absolute path
    case "$1" in
        "$ROOT"|"$ROOT"/*) return 0 ;;
        *) return 1 ;;
    esac
}

# ---- preflight ------------------------------------------------------------
[ -x "$BIN" ] || die "mametc2 not found/executable at $BIN (build it first; see ../docs/TC2-MAC.md)"
inside_root "$BIN" || die "TC2_BIN must point inside $ROOT (got $BIN)"
[ -d "$ROM" ] || die "ROM directory not found: $ROM (this launcher never downloads ROMs)"
[ -e "$ROM/timecrs2.zip" ] || [ -e "$ROM/timecrs2" ] || die "timecrs2 ROM set not found in $ROM (expected timecrs2.zip or unpacked timecrs2/)"

# ---- optional phone input bridge (opt-in via TC2_PHONE_DIR, RED only) -------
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
    echo "Phone input bridge ENABLED (solo RED/P1 only): dir=$PHONE_DIR (red.txt -> RED/P1)"
fi

# ---- persistent solo cabinet state (always under kit root) -----------------
CABROOT="$(abspath "$CABROOT")"
inside_root "$CABROOT" || die "TC2_CABINETS must resolve inside $ROOT (got $CABROOT)"
mkdir -p "$CABROOT" || die "cannot create cabinet root $CABROOT"
SOLO_DIR="$CABROOT/solo"
mkdir -p "$SOLO_DIR/cfg" "$SOLO_DIR/nvram" "$SOLO_DIR/snap" "$SOLO_DIR/state" "$SOLO_DIR/input" \
    || die "cannot create solo cabinet dir $SOLO_DIR"

CFG="$SOLO_DIR/cfg/timecrs2.cfg"
if [ ! -f "$CFG" ]; then
    cat > "$CFG" <<'EOF'
<?xml version="1.0"?>
<mameconfig version="10">
    <system name="timecrs2">
        <input>
            <port tag=":DSW" type="DIPSWITCH" mask="8" defvalue="8" value="8" />
            <port tag=":JVS_PLAYER1" type="CONFIG" mask="16384" defvalue="0" value="0" />
        </input>
        <linkplay listen_host="127.0.0.1" listen_port="9876" connect_host="127.0.0.1" connect_port="9876" />
    </system>
</mameconfig>
EOF
    echo "Seeded solo cabinet (Link Play DIP OFF, Link ID Left/Red, loopback linkplay cfg): $CFG"
fi

# Re-enforce solo invariants on every launch (never trusts a persisted cfg):
#   :DSW mask 0x08 value 0x08  = Link Play Enabled OFF (game ROM solo flow)
#   :JVS_PLAYER1 mask 0x4000 value 0 = Link ID Left/Red (never Right/Blue)
#   <linkplay> hosts 127.0.0.1 (defence in depth; the empty -comm_* CLI flags
#   make the fork skip the network entirely)
python3 - "$CFG" <<'PY' || die "cannot sanitise solo cfg: $CFG"
import os, re, sys, tempfile

path = sys.argv[1]
with open(path, "r", encoding="utf-8", errors="replace") as f:
    text = f.read()

DSW_NEW = '<port tag=":DSW" type="DIPSWITCH" mask="8" defvalue="8" value="8" />'
ID_NEW = '<port tag=":JVS_PLAYER1" type="CONFIG" mask="16384" defvalue="0" value="0" />'
LINKPLAY_NEW = ('<linkplay listen_host="127.0.0.1" listen_port="9876" '
                'connect_host="127.0.0.1" connect_port="9876" />')

def find_port(tag, extra=None):
    pat = r'<port\b[^>]*\btag="' + re.escape(tag) + r'"[^>]*?/?>'
    for m in re.finditer(pat, text):
        el = m.group(0)
        if extra and not re.search(extra, el):
            continue
        return m.start(), m.end(), el
    return None

def set_port_value(span, new_el, value):
    global text
    start, end, el = span
    if re.search(r'\bvalue="[^"]*"', el):
        el2 = re.sub(r'\bvalue="[^"]*"', 'value="%s"' % value, el, count=1)
    elif el.endswith("/>"):
        el2 = el[:-2].rstrip() + ' value="%s" />' % value
    elif el.endswith(">"):
        el2 = el[:-1].rstrip() + ' value="%s">' % value
    else:
        el2 = el
    text = text[:start] + el2 + text[end:]

def ensure_input_child(new_el, tag, extra=None):
    global text
    span = find_port(tag, extra)
    if span:
        value = "8" if tag == ":DSW" else "0"
        set_port_value(span, new_el, value)
        return
    ins = "\n            " + new_el
    if "</input>" in text:
        text = text.replace("</input>", ins + "\n        </input>", 1)
    elif "</system>" in text:
        text = text.replace("</system>", "        <input>" + ins + "\n        </input>\n    </system>", 1)
    else:
        raise SystemExit("no </system> in cfg")

ensure_input_child(DSW_NEW, ":DSW")
ensure_input_child(ID_NEW, ":JVS_PLAYER1", r'\bmask="16384"')

# Rewrite (or insert) the <linkplay> node with loopback-only endpoints.
lp = re.search(r'<linkplay\b[^>]*?/?>', text)
if lp:
    el = lp.group(0)
    def attr(el, name, val):
        if re.search(r'\b' + name + r'="[^"]*"', el):
            return re.sub(r'\b' + name + r'="[^"]*"', name + '="' + val + '"', el, count=1)
        return el[:-2].rstrip() + ' ' + name + '="' + val + '" />' if el.endswith("/>") else el
    el = attr(el, "listen_host", "127.0.0.1")
    el = attr(el, "listen_port", "9876")
    el = attr(el, "connect_host", "127.0.0.1")
    el = attr(el, "connect_port", "9876")
    text = text[:lp.start()] + el + text[lp.end():]
elif "</system>" in text:
    text = text.replace("</system>", "        " + LINKPLAY_NEW + "\n    </system>", 1)
else:
    raise SystemExit("no </system> in cfg")

directory = os.path.dirname(path)
st = os.stat(path)
fd, tmp = tempfile.mkstemp(prefix=".solo-cfg-", dir=directory)
try:
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(text)
    os.chmod(tmp, st.st_mode & 0o777)
    os.replace(tmp, path)
except BaseException:
    try:
        os.unlink(tmp)
    except OSError:
        pass
    raise
PY
echo "Solo cfg enforced (Link Play DIP OFF, Link ID Left/Red, loopback linkplay defense): $CFG"

# ---- launch SOLO (single binary via exec; RED/P1 only, no network) ---------
echo "Launching SOLO (RED/P1 only) cwd=$SOLO_DIR  network=disabled (no listener/connector)"
echo "  sound: $SOUND_OPT  log: $SOLO_DIR/error.log  stdout: $SOLO_DIR/run.out"
echo "  solo state (cfg/nvram) stays in $SOLO_DIR; linked cabinets/red|blue untouched."

if [ -n "$PHONE_DIR" ]; then
    export TC2_PHONE_SIDE=red
fi

cd "$SOLO_DIR" || die "cannot cd into $SOLO_DIR"
exec "$BIN" timecrs2 \
    -noreadconfig -window -nomaximize -resolution "$RES" -prescale 1 -nokeepaspect -skip_gameinfo \
    -video "$VIDEO_OPT" -sound "$SOUND_OPT" -log \
    -rompath "$ROM" \
    -cfg_directory "$SOLO_DIR/cfg" -nvram_directory "$SOLO_DIR/nvram" \
    -snapshot_directory "$SOLO_DIR/snap" -state_directory "$SOLO_DIR/state" -input_directory "$SOLO_DIR/input" \
    ${PHONE_ARGS[@]+"${PHONE_ARGS[@]}"} \
    -comm_localhost "" -comm_remotehost "" \
    > "$SOLO_DIR/run.out" 2>&1
