# Time Crisis II — native macOS ARM64 link-play kit

Time Crisis II (`timecrs2`, US TSS3 Ver. B) launchers, phone-input bridge and
window-placement helper for the built MAME fork. Prerequisites (Xcode Command
Line Tools, Homebrew `sdl3` + `pkg-config`) and ROM placement are in the
repository root [`README.md`](../README.md).

Deeper reference: launcher contracts, fork source facts, loopback caveat,
renderer/audio options and limitations in [`../docs/TC2-MAC.md`](../docs/TC2-MAC.md);
bridge file format and JVS mapping in [`../docs/PROTOCOL.md`](../docs/PROTOCOL.md).

A fresh checkout contains no built binary (`src/mametc2`), ROMs, cabinet state
or `verify/` output — all generated and git-ignored. `src/` is a git submodule
(fork pinned to `v0.4.1`), not vendored source.

## Files

| Path | Purpose |
| --- | --- |
| `play-linked.sh` | Normal launcher: two visible, windowed, sound-enabled cabinets over loopback `127.0.0.1:9876`, persistent per-cabinet state; opt-in phone bridge via `TC2_PHONE_DIR` |
| `play-solo.sh` | Solo launcher: one visible windowed RED/P1 cabinet, Link Play DIP OFF, no network socket at all, separate `cabinets/solo` state; opt-in phone bridge via `TC2_PHONE_DIR` (`red.txt` only); `exec`s a single `mametc2` |
| `arrange-linked-windows.py` | Optional post-link placement: moves only the two launched PIDs to RED left / BLUE right on the main screen, keeps title bars and 4:3 content, clamps fully onscreen, never prompts for Accessibility |
| `phone.lua` | Opt-in MAME autoboot script for the phone JVS input bridge (reads `<TC2_PHONE_DIR>/{red,blue}.txt` each frame; no OS input; shared verbatim by solo with `TC2_PHONE_SIDE=red`) |
| `verify/phone-smoke.sh` | Headless phone-bridge smoke (synthetic files, loopback only, disposable `phone-session-*`) |
| `test-linked.sh` | Headless isolated linked smoke (~105 s): listener ownership/loopback, handshake, lockstep traffic, slot cues, Lua local input fields, negative control |
| `test-solo.sh` | Headless isolated solo smoke (~70 s): fail-closed preflight, launcher flags/cfg/no-socket/exec/phone bridge, standalone gameplay probe |

## Build

```bash
git submodule update --init --recursive tc2-mac/src
cd tc2-mac/src
make SUBTARGET=tc2 REGENIE=1 NOWERROR=1 -j"$(sysctl -n hw.ncpu)"
# produces tc2-mac/src/mametc2 (Mach-O arm64)
```

Launchers default to `src/mametc2` (override `TC2_BIN`, which must resolve
inside this kit). Logs are not tracked.

## ROM set

Place unpacked `timecrs2/` (US TSS3 Ver. B, 23 files) at
`$HOME/mame/roms/timecrs2/` or set `TC2_ROMPATH`. Verify:

```bash
./src/mametc2 -noreadconfig -verifyroms timecrs2 -rompath "$HOME/mame/roms"
# expected: romset timecrs2 is good / 1 romsets found, 1 were OK.
```

No ROMs or BIOS images are shipped and the launchers never download them.

## Normal use (two visible windows)

```bash
cd tc2-mac
./play-linked.sh
```

What it does:

1. Passive `lsof` check that TCP `9876` is unused (no probes or connections).
2. Seeds `cabinets/red/cfg/timecrs2.cfg` and `cabinets/blue/cfg/timecrs2.cfg` on
   first run only:
   - `:DSW` mask 8 value 0 = **Link Play Enabled = ON**
   - blue additionally `:JVS_PLAYER1` mask 16384 value 16384 = **Link ID Right/Blue** (red is left/red)
   - a `<linkplay listen_host="127.0.0.1" listen_port="9876" connect_host="127.0.0.1" connect_port="9876" />` node
   - The launcher never overwrites an existing cabinet's `cfg/`/`nvram/`
     (settings, mappings, calibration and link config persist per cabinet).
     **MAME itself** rewrites `cfg/timecrs2.cfg`, `cfg/default.cfg` and `nvram/`
     on a **clean exit** (closing both windows / game exit). Signals
     (Ctrl+C / SIGTERM) stop the processes without a clean emulator shutdown,
     so session changes persist only after a normal window close. On every
     launch any persisted `<linkplay listen_host="0.0.0.0" ...>` is rewritten
     back to `127.0.0.1:$PORT` (the fork writes its built-in default back into
     cfg on exit).
3. Starts **RED** with cwd `cabinets/red`, then (once its listener is confirmed
   with `lsof`, ~3 s after start) starts **BLUE** with cwd `cabinets/blue`.
   The listener is accepted only if bound exclusively to `127.0.0.1:$PORT`
   **and** its `lsof` PID equals the RED child this run started.
4. Waits up to 20 s for a real link: an `ESTABLISHED` loopback pair whose two
   PIDs are the RED and BLUE children, plus `peer connected (incoming)` in RED's
   log and `connected to peer at 127.0.0.1:$PORT` in BLUE's log. If the connect
   fails the launcher prints an error and exits non-zero instead of claiming
   success.
5. Only after the link is confirmed, invokes `arrange-linked-windows.py`
   (bounded, default 12 s) to place **RED LEFT** and **BLUE RIGHT** on the main
   screen's visible frame (excluding menu bar and Dock), keeping native title
   bars and 4:3 content, shrinking only if the pair would not fit with an 8 pt
   gap and clamping both fully onscreen. It never activates or raises the apps
   and touches only the two own child PIDs (executable + cwd re-checked).
   Headless runs skip silently. If Accessibility is not already granted to the
   launching app it prints clear guidance
   (`System Settings > Privacy & Security > Accessibility`), exits 0, and the
   windows stay where SDL centred them. Set `TC2_ARRANGE=off` to skip
   placement; `TC2_PYTHON` overrides the interpreter (default
   `../timecris-gyro/.venv/bin/python3` if present, else `python3`).
6. Both write logs to their own cabinet folder (`error.log`, stdout `run.out`)
   and snapshots to `cabinets/<side>/snap/`.
7. Ctrl+C in the launcher (or closing both windows) stops only the two PIDs this
   run started, after re-checking each PID's executable path and cwd; TERM is
   followed by a 4 s grace period, then KILL of only those own PIDs. Ambient
   `NAMCOS23_PATCH_*` environment variables are cleared at startup.

MAME arguments used by `play-linked.sh`:

```
RED:
  mametc2 timecrs2 -noreadconfig -window -nomaximize -resolution 800x600 \
    -prescale 1 -nokeepaspect -skip_gameinfo -video auto -sound sdl -log \
    -rompath "$HOME/mame/roms" \
    -cfg_directory cabinets/red/cfg -nvram_directory cabinets/red/nvram \
    -snapshot_directory cabinets/red/snap -state_directory cabinets/red/state \
    -input_directory cabinets/red/input \
    -comm_localhost 127.0.0.1 -comm_localport 9876 -comm_remotehost ""
BLUE (same, cwd cabinets/blue, started ~3 s later):
  ... -comm_localhost "" -comm_remotehost 127.0.0.1 -comm_remoteport 9876
```

Environment overrides: `TC2_BIN`, `TC2_ROMPATH`, `TC2_CABINETS`, `TC2_PORT`,
`TC2_STAGGER`, `TC2_RESOLUTION`, `TC2_VIDEO`, `TC2_SOUND` (default `sdl`;
explicit `none`/`auto`/`coreaudio` are passed through unchanged), `TC2_ARRANGE`
(`on`/`off`, linked placement on by default), `TC2_PYTHON`,
`TC2_ARRANGE_TIMEOUT`. `TC2_BIN`, `TC2_CABINETS` and the test script's
`TC2_TEST_DIR` are resolved to absolute paths and must resolve **inside** this
kit (relative values such as `TC2_CABINETS=cabinets` work; outside paths are
rejected before anything is created).

**Loopback caveat:** the fork's built-in listener default is `0.0.0.0:9876`
(`src/src/mame/namco/namco_c139.h`, no local patch), so `play-linked.sh` always
passes `-comm_localhost 127.0.0.1` on red (CLI wins over cfg) and
seeds/sanitises the cabinet cfg's `<linkplay>` node to `127.0.0.1` as defence in
depth. Because MAME rewrites `<linkplay listen_host="0.0.0.0" ...>` into
`cfg/timecrs2.cfg` on clean exit (and `-noreadconfig` does not skip machine cfg
loading), **do not launch the binary bare** from a cabinet folder with a
fresh/stale cfg if you want loopback-only; use `play-linked.sh`, or set
*Listener bind IP* to `127.0.0.1` in the in-game Link Play Config menu.

## Solo use (one cabinet, RED/P1 only)

The `../timecris-gyro` dashboard offers **Solo** (one Red P1 phone, one QR, one
4:3 calibration box, one real cabinet) versus the default **Linked** mode before
registration, and locks the chosen mode once paired/launching. The launch flow
invokes the launcher by path:

```bash
# from the dashboard (cwd = kit root) with TC2_PHONE_DIR set:
TC2_PHONE_DIR=/abs/.../phone-session-XXXXXX ./play-solo.sh
# or keyboard-only solo:
cd tc2-mac && ./play-solo.sh
```

`play-solo.sh` starts **one** visible, windowed, sound-enabled RED/P1 cabinet
with the same flags as linked RED, except no link flags and both comm hosts
empty:

```
mametc2 timecrs2 -noreadconfig -window -nomaximize -resolution 800x600 \
  -prescale 1 -nokeepaspect -skip_gameinfo -video auto -sound sdl -log \
  -rompath "$HOME/mame/roms" \
  -cfg_directory cabinets/solo/cfg -nvram_directory cabinets/solo/nvram \
  -snapshot_directory cabinets/solo/snap -state_directory cabinets/solo/state \
  -input_directory cabinets/solo/input \
  [-autoboot_script <kit>/phone.lua] \
  -comm_localhost "" -comm_remotehost ""
```

- **Standalone, no network:** it seeds and re-enforces the solo cfg on every
  launch with DIP:5 *Link Play Enabled* **OFF** (`:DSW` mask 8 value 8) and Link
  ID **Left/Red** (`:JVS_PLAYER1` CONFIG mask 16384 value 0), and passes empty
  `-comm_localhost`/`-comm_remotehost` so the fork stays in solo mode and never
  creates a socket. The `<linkplay>` node is still rewritten to
  `127.0.0.1:9876` as defence in depth. There is no listener, no connector and
  no port check, so solo cannot collide with a running linked session.
- **Separate persistent state:** `cabinets/solo/{cfg,nvram,snap,state,input}`
  (never touches `cabinets/red` or `cabinets/blue`); delete
  `cabinets/solo/cfg` and `cabinets/solo/nvram` to reset solo only.
- **Phone input:** the same unmodified `phone.lua` loads with
  `TC2_PHONE_SIDE=red` and reads only `<TC2_PHONE_DIR>/red.txt`; `blue.txt` is
  never read, so only RED can register/control.
- **Single process:** the script `exec`s `mametc2`, so the PID the parent launch
  flow holds **is** the emulator (no wrapper/child, exit status is MAME's).
  Normal clean shutdown is closing the game window.

Fork source facts and full contract: [`../docs/TC2-MAC.md`](../docs/TC2-MAC.md).

## Phone input bridge (opt-in)

When `../timecris-gyro/play-phones.py` creates a private `phone-session-*`
directory directly under this kit and invokes
`TC2_PHONE_DIR=/abs/.../phone-session-XXXXXX ./play-linked.sh` (linked) or
`./play-solo.sh` (solo), the launcher adds `-autoboot_script phone.lua` and
exports `TC2_PHONE_SIDE=red|blue` (linked) or always `red` (solo). `phone.lua`
reads `<dir>/red.txt` (RED/P1) or `<dir>/blue.txt` (BLUE/P2; linked only) every
frame and maps `seq x y fire cover pedal coin` onto the `timecrs2` JVS
lightgun/trigger/foot-pedal/coin ports, verifying the port values every frame.
`pedal` is explicit: `1` = physical foot pedal DOWN/pressed while aiming in play
(trigger allowed), `0` = UP/released in automatic look-down cover and all
neutral/idle/stale/paused/missing/shutdown states; `cover` is logical UI state
and is never inverted into the pedal (old six-int lines are rejected safely), and
overrides clear on missing/malformed/stopped input. It never moves the OS mouse
or generates coins/shots. With `TC2_PHONE_DIR` unset, default launcher behavior
and MAME arguments are unchanged. Format and mapping:
[`../docs/PROTOCOL.md`](../docs/PROTOCOL.md); smoke: `./verify/phone-smoke.sh`.

## Renderer and audio

- `-video auto` selects the SDL multi-window OpenGL renderer; verbose renderer
  lines appear in the cabinet's `run.out` with `-log`.
- Both launchers default to `-sound sdl` (SDL3 sound module). Working audio and
  SDL3 playback are **unconfirmed**; the CoreAudio path under `-sound auto` logs
  a layout warning of unknown cause, so this is a backend default, not a
  confirmed fix. Explicit `TC2_SOUND=none`, `TC2_SOUND=auto` or
  `TC2_SOUND=coreaudio` are passed through unchanged and no launcher forces mute.
- **Black windows at start are normal** for the first ~20–35 s: boot/clock-sync
  digits on one cabinet, POWER ON TEST text on the other, then the splash
  before colour attract/gameplay appears.

## Headless smoke tests

```bash
cd tc2-mac
./test-linked.sh          # ~105 s: main linked attempt + negative control
./test-solo.sh            # ~70 s: launcher + standalone solo probe
./verify/phone-smoke.sh   # phone bridge with synthetic files
```

- Disposable state only: `verify/` attempt directories (never `cabinets/`).
- Headless flags are confined to the test scripts: `-video none -sound none
  -throttle -sleep -seconds_to_run` (red/blue differ by the launch stagger),
  `-noreadconfig`, explicit `-rompath`, explicit per-cabinet
  `cfg/nvram/snap/state/input`, own-cwd isolation, loopback only.
- The linked script checks listener ownership and loopback binding, the link
  handshake, sustained validated ping/peer traffic, the SELECT GAME MODE and
  teammate cues, local Lua-injected input fields, and runs a negative control
  against an unused loopback port (connect refused, no ESTABLISHED socket).
- `test-solo.sh` checks fail-closed preflight, the real `play-solo.sh` launch
  (flags, `exec` with no wrapper child, no socket at all, cfg DIP/ID, phone
  bridge opt-in) and a bounded standalone solo gameplay probe using synthetic
  `red.txt` lines.
- Up to 3 fresh linked attempts (`TC2_TEST_ATTEMPTS`), each wall-capped, with
  `TC2_TEST_NEGATIVE=0` to skip the negative control; every exit stops only own
  PIDs. Both scripts read the configured `timecrs2` ROM set and require the
  built `src/mametc2`; no test touches real ROMs, certs or OS permissions.

## Manual next steps

1. Run `./play-linked.sh`. Two visible windows open and, after the link is
   verified, the launcher attempts to place **RED LEFT / BLUE RIGHT**
   automatically (`arrange-linked-windows.py`). If it prints that Accessibility
   permission is not granted to the launching app, enable that app in
   **System Settings > Privacy & Security > Accessibility** and relaunch, or
   drag the windows apart manually; the helper never requests the permission
   itself. Solo `./play-solo.sh` remains a single centred window.
2. Wait ~20–35 s for boot/test screens → splash → colour attract.
3. Insert coins (MAME default key `5` for Coin 1) until **SELECT GAME MODE**
   appears, then press the Gun Trigger (default `Left Ctrl`; verify
   **Tab → Input Settings → Input (this Machine)** — map *Gun Trigger* /
   *Foot Pedal* (default `Left Alt`) / Lightgun as needed). Shoot **LINK PLAY**;
   both cabinets should show **2P TEAMMATE PLAY!** and enter the co-op scene.
4. Play/close both windows normally so settings and calibration persist in
   `cabinets/red` and `cabinets/blue`. Delete a cabinet's `cfg` and `nvram` to
   reset that cabinet's identity/calibration.
5. If a session did not link: check `cabinets/red/error.log` /
   `cabinets/blue/error.log` for `network started`, `peer connected` /
   `connected to peer at`, and `failed to start network`; rerun `./test-linked.sh`.
   Never probe TCP 9876 with curl/nc while a game is running — the listener
   accepts one connection per session.
6. Solo (`./play-solo.sh`, or chosen in the dashboard): one window,
   `SELECT GAME MODE` highlights **SOLO ONLY**; coins/fire/cover come from the
   Red phone (`red.txt`) or default keys. Close the window normally; solo
   settings live in `cabinets/solo`. Rerun `./test-solo.sh` for an isolated
   check.

## Known limitations

- **Input focus:** on macOS only the focused window receives keyboard/mouse
  input (this build has no `-background_input` option); two people sharing one
  keyboard cannot drive both cabinets simultaneously. Two lightguns / two mouse
  devices (`-multimouse`) are untested.
- **Start-up stagger:** blue starts ~3 s after red, so the in-game timers differ
  by ~2–3 s. Lockstep frames and 2P state stay healthy; this is not a precision
  timing benchmark.
- **Renderer / window placement:** `-video auto` uses SDL OpenGL. `-video soft`,
  `bgfx`, fullscreen, Retina scaling, multi-monitor layouts and long soak are not
  covered by the automated tests. Placement targets the main screen's visible
  frame; without Accessibility it is skipped gracefully with guidance.
- **Audio:** default `-sound sdl` with unconfirmed playback; `TC2_SOUND=auto`,
  `coreaudio` or `none` remain available. Linked audio sync/quality is not
  measured.
- **Build:** SDL3 newer than MAME 0.287's development target compiles and runs
  on this setup; other Macs/GPUs are untested.
- **Network:** loopback only (`127.0.0.1`). The launcher binds only `127.0.0.1`;
  LAN/WiFi/WAN link modes from the fork's own docs are not supported or tested.
- **Fork default listener is `0.0.0.0`:** see the loopback caveat above; safety
  comes from the CLI flag, the seeded/sanitised cfg node, the owned-PID +
  loopback listener check and these docs, not from source patches.
- **Volatile state:** cfg/NVRAM writes happen only on clean emulator exit; a
  session ended by Ctrl+C/SIGTERM is not guaranteed to save coin counters,
  calibration or Link Play Config menu edits.
- **Phone/lightgun hardware:** physical phones, lightguns, webcam pedals,
  visible windowed solo capture and a full campaign playthrough are not
  confirmed; bridge verification uses synthetic input files.
