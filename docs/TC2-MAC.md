# Time Crisis II arm64 kit (`tc2-mac/`)

Reference for the native macOS arm64 Time Crisis II kit: fork build, the
linked/solo launchers, cabinet state, the opt-in phone bridge wiring, window
placement and the renderer/audio options. Phone-to-cabinet wire details and the
JVS mapping are in [`PROTOCOL.md`](PROTOCOL.md); setup prerequisites are in the
repository root [`README.md`](../README.md).

## Source and build

- Source: [pocketjazzy/MAME-TC2-Public](https://github.com/pocketjazzy/MAME-TC2-Public),
  a fork of MAME 0.287, pinned as the git submodule `tc2-mac/src` at tag
  `v0.4.1` (`5ff99b9da5b528de1c5be484115ea3dc014efd3a`). No local patches and no
  vendored sources.
- Fork modifications are enumerated in the submodule's
  `PRODUCTION-MANIFEST.md` (`namco/namco_c139.{cpp,h}`, `namco/namcos23.cpp`,
  `frontend/mame/ui/linkplay.{cpp,h}`, `mainmenu.cpp`,
  `scripts/src/mame/frontend.lua`, `src/mame/tc2.flt`, plus docs/overlay files).
- Fetch and build (needs Xcode Command Line Tools, Homebrew `sdl3` +
  `pkg-config`; `pkg-config --exists sdl3` selects the SDL3 OSD):

```bash
git submodule update --init --recursive tc2-mac/src
cd tc2-mac/src
make SUBTARGET=tc2 REGENIE=1 NOWERROR=1 -j"$(sysctl -n hw.ncpu)"
# binary: tc2-mac/src/mametc2 (Mach-O arm64)
```

- The build produces `src/mametc2`; the launchers default to that path (override
  `TC2_BIN`, which must resolve inside the kit root). Build output is not
  tracked.
- Verification helpers:

```bash
cd tc2-mac
./src/mametc2 -version
./src/mametc2 -noreadconfig -listfull timecrs2
./src/mametc2 -noreadconfig -verifyroms timecrs2 -rompath "$HOME/mame/roms"
```

## Launchers

| Path | Role |
| --- | --- |
| `play-linked.sh` | Two visible, windowed cabinets (RED + BLUE) over loopback TCP `127.0.0.1:9876`, per-cabinet persistent state; opt-in phone bridge via `TC2_PHONE_DIR` |
| `play-solo.sh` | One visible RED/P1 cabinet with Link Play OFF, no network socket at all, separate `cabinets/solo` state; opt-in phone bridge via `TC2_PHONE_DIR` (`red.txt` only); `exec`s a single `mametc2` |
| `arrange-linked-windows.py` | Post-link placement: RED left / BLUE right on the main screen's visible frame |
| `phone.lua` | Opt-in MAME autoboot script for the phone JVS input bridge |
| `verify/phone-smoke.sh` | Headless phone-bridge smoke (synthetic files, loopback only) |
| `test-linked.sh`, `test-solo.sh` | Headless isolated smoke tests with disposable state under `verify/` |

### `play-linked.sh`

1. Passive `lsof` check that TCP `9876` is unused (no probes or connections).
2. Seeds `cabinets/red/cfg/timecrs2.cfg` and `cabinets/blue/cfg/timecrs2.cfg` on
   first run only: `:DSW` mask 8 value 0 (**Link Play Enabled = ON**), blue also
   `:JVS_PLAYER1` mask 16384 value 16384 (**Link ID Right/Blue**; red is
   left/red), plus a
   `<linkplay listen_host="127.0.0.1" listen_port="9876" connect_host="127.0.0.1" connect_port="9876" />`
   node. Existing `cfg/`/`nvram/` are never overwritten, and on every launch any
   persisted `<linkplay listen_host="0.0.0.0" ...>` is rewritten back to
   `127.0.0.1:$PORT`.
3. Starts RED (cwd `cabinets/red`), then BLUE (cwd `cabinets/blue`) about 3 s
   later once RED's listener is confirmed. The listener is accepted only if
   bound exclusively to `127.0.0.1:$PORT` and owned by the RED child this run
   started.
4. Waits up to 20 s for a real link: an `ESTABLISHED` loopback pair whose PIDs
   are the two children, plus `peer connected (incoming)` in RED's log and
   `connected to peer at 127.0.0.1:$PORT` in BLUE's log. If the connect fails the
   launcher prints an error and exits non-zero.
5. After a confirmed link, runs `arrange-linked-windows.py` (bounded, default
   12 s): moves only the two launched PIDs, works in macOS points on the main
   screen's `visibleFrame` (excluding menu bar and Dock), keeps native title
   bars and 4:3 content, shrinks only if the pair would not fit with an 8 pt
   gap, and clamps both fully onscreen. It never activates or raises the apps and
   touches only its own child PIDs (executable + cwd re-checked). Headless or
   no-display runs skip silently. If Accessibility is not already granted to the
   launching app it prints guidance, exits 0, and the windows stay where SDL
   centred them; the helper never prompts. `TC2_ARRANGE=off` skips placement.
6. Logs and snapshots go to each cabinet (`error.log`, `run.out`, `snap/`).
7. Ctrl+C (or closing both windows) stops only the two PIDs this run started,
   after re-checking each PID's executable path and cwd: TERM then a 4 s grace
   period, then KILL of only those own PIDs. Ambient `NAMCOS23_PATCH_*`
   variables are cleared at startup.

MAME arguments:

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
explicit `none`/`auto`/`coreaudio` are passed through), `TC2_ARRANGE` (`on`/`off`,
on by default for linked), `TC2_PYTHON`, `TC2_ARRANGE_TIMEOUT`. `TC2_BIN`,
`TC2_CABINETS` and the test script's `TC2_TEST_DIR` must resolve **inside** the
kit root; relative values work, outside paths are rejected before anything is
created.

**Loopback caveat:** the fork's built-in listener default is `0.0.0.0:9876`
(`src/src/mame/namco/namco_c139.h`, unpatched), and MAME rewrites
`<linkplay listen_host="0.0.0.0" ...>` into `cfg/timecrs2.cfg` on clean exit
(`-noreadconfig` does not skip machine cfg loading). Loopback-only therefore
relies on `play-linked.sh` (CLI `-comm_localhost 127.0.0.1` plus the
seeded/sanitised cfg node) or on setting *Listener bind IP* to `127.0.0.1` in
the in-game Link Play Config menu. Do not launch the binary bare from a cabinet
folder with a fresh or stale cfg if loopback-only matters.

**Clean exit and state:** MAME itself writes `cfg/timecrs2.cfg`,
`cfg/default.cfg` and `nvram/` only on a clean exit (closing both windows or
game exit). Signal paths (Ctrl+C/SIGTERM) stop the processes without a clean
emulator shutdown, so session changes are guaranteed to persist only after
closing windows normally. Delete a cabinet's `cfg` and `nvram` to reset that
cabinet's identity/calibration.

### `play-solo.sh`

One cabinet, RED/P1 only; see [`tc2-mac/README.md`](../tc2-mac/README.md) for the quick
commands. Fork behaviour it relies on:

- **Link Play DIP OFF** — `namcos23.cpp` `INPUT_PORTS_START(timecrs2)`:
  `PORT_DIPNAME(0x08, 0x08, "Link Play Enabled")` (`DIP:5`, `0x08` = Off). The
  cfg entry is `<port tag=":DSW" type="DIPSWITCH" mask="8" defvalue="8" value="8" />`.
  A brief power-on countdown still appears (normal startup), then
  `SELECT GAME MODE` shows **SOLO/LINKED** crossed out and **SOLO ONLY**
  highlighted.
- **Left/Red identity** — Link ID is `:JVS_PLAYER1` mask `0x4000`
  (`0x0000` = Left/Red, `0x4000` = Right/Blue); solo writes
  `<port tag=":JVS_PLAYER1" type="CONFIG" mask="16384" defvalue="0" value="0" />`.
- **No peer or listener** — `namco_c139.cpp`: `start_comm()` treats the full
  default `-comm_*` tuple as "not configured" and `start_comm_cfg()` refuses to
  start the network when DIP:5 is OFF. Solo passes
  `-comm_localhost "" -comm_remotehost ""`, so both parsed endpoints are empty
  and the code returns in the "No comm configured; remain in solo mode" branch:
  no comm context, no socket, regardless of cfg contents.
- **Defence in depth** — the solo cfg's `<linkplay>` node is still rewritten to
  `127.0.0.1:9876` on every launch (the fork's built-in default is `0.0.0.0`).

`play-solo.sh` steps:

1. clears ambient `NAMCOS23_PATCH_*` and unsets ambient `TC2_PHONE_SIDE`;
2. preflight: executable `mametc2` inside the kit root, ROM directory with
   `timecrs2` present, `TC2_CABINETS` resolving inside the kit root;
3. optional phone bridge (`TC2_PHONE_DIR`) with the same fail-closed validation
   as linked, adding `-autoboot_script phone.lua` and exporting
   `TC2_PHONE_SIDE=red`;
4. separate persistent state in `<TC2_CABINETS>/solo/`
   (`cfg`, `nvram`, `snap`, `state`, `input`, `run.out`, `error.log`); linked
   state in `cabinets/red` and `cabinets/blue` is never read or written;
5. seeds the solo cfg if absent and re-enforces on every launch (other persisted
   fields are preserved): `:DSW` mask 8 value 8 (Link Play OFF),
   `:JVS_PLAYER1` mask 16384 value 0 (Left/Red), loopback `<linkplay>`;
6. launches the same flags as linked RED except no link flags and empty
   `-comm_localhost`/`-comm_remotehost`, with no port check at all, so solo
   cannot collide with a running linked session;
7. `exec "$BIN" ...` so the PID handed to the parent flow is `mametc2` itself
   and the exit status is MAME's. Closing the window normally is the clean exit
   that saves cfg/NVRAM.

Environment overrides mirror `play-linked.sh`: `TC2_BIN`, `TC2_ROMPATH`,
`TC2_CABINETS`, `TC2_RESOLUTION`, `TC2_VIDEO`, `TC2_SOUND`.

## Phone bridge wiring (opt-in)

With `TC2_PHONE_DIR` unset, launcher flags, renderer/sound defaults, cabinet
state and link handling are the default keyboard/lightgun behaviour and no
autoboot script is added.

With `TC2_PHONE_DIR` set by `timecris-gyro/play-phones.py`, `play-linked.sh` adds
`-autoboot_script "$ROOT/phone.lua"` to both cabinets and exports
`TC2_PHONE_SIDE=red|blue`; `play-solo.sh` adds the same script and always exports
`TC2_PHONE_SIDE=red`, so `blue.txt` is never read in solo. The launcher refuses
to start if `phone.lua` is missing or if `TC2_PHONE_DIR` fails validation. The
bridge file format, the JVS mapping, read-back verification and staleness rules
are in [`PROTOCOL.md`](PROTOCOL.md).

## Renderer and audio

- `-video auto` selects the SDL multi-window OpenGL renderer (`SDL 2.0+`,
  OpenGL over Metal), window title `Time Crisis II (US, TSS3 Ver. B) [timecrs2] -
  MAME 0.287 (LP64)`. Verbose renderer selection lines appear in the cabinet's
  `run.out` with `-log`.
- Both launchers default to `-sound sdl` (MAME's SDL3 sound module). Playback
  and audio quality remain **unconfirmed**: the CoreAudio path under `-sound
  auto` logs a layout warning whose cause is not established, so the default is
  established, so the default is a backend choice rather than a verified fix. Explicit `TC2_SOUND=auto`,
  `coreaudio` or `none` are passed through unchanged; no launcher forces mute.
- Black windows at start are normal for the first ~20–35 s (boot/clock-sync
  digits on one cabinet, POWER ON TEST text on the other, then the splash and
  colour attract). If windows stay black with no digits or logo after ~30 s,
  check `cabinets/{red,blue}/error.log`, then try
  `TC2_VIDEO=soft ./play-linked.sh` (SDL software renderer) and/or
  `TC2_SOUND=none`. `bgfx` is untested.

## Headless tests and limitations

- `./test-linked.sh` (~105 s) and `./test-solo.sh` (~70 s) run isolated headless
  smokes with disposable state under `verify/` (`-video none -sound none
  -throttle -sleep -seconds_to_run`, explicit per-cabinet dirs, own cwd); they
  check listener ownership and loopback binding, link handshake, ping/peer
  traffic, slot cues, Lua-injected local input fields and a negative control for
  the linked case. `./verify/phone-smoke.sh` covers the phone bridge with
  synthetic files. None of them launch a visible window, post OS input or use
  real ROMs beyond reading the configured `timecrs2` set.
- Startup stagger: BLUE starts ~3 s after RED, so the two cabinets' in-game timers
  differ by ~2–3 s. Lockstep frames stay healthy; this is not a precision timing
  benchmark.
- Input focus: on macOS only the focused window receives keyboard/mouse input
  (the fork has no `-background_input` option), so two people cannot drive two
  cabinets from one keyboard simultaneously. Two lightguns / `-multimouse` are
  untested.
- Not exercised: visible windowed solo capture, physical phones/lightguns or
  webcam pedals on TC2, real audio quality, full campaign playthrough,
  Retina/fullscreen scaling, multi-monitor layouts, long soak, non-loopback
  LAN/WAN link play.
- State written by a session stopped with a signal is not guaranteed to persist
  (see **Clean exit and state**). Private pairing tokens stay out of cabinet
  logs and the bridge files.
