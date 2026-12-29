# timecrisis-mobile-lightgun

Practical macOS setup for a phone-gyro **Time Crisis** lightgun rig.

| Directory | Role |
| --- | --- |
| `timecris-gyro/` | Phone controller: HTTPS/WSS server, phone page, calibration dashboard, QR/pairing launchers, Python/Node tests |
| `tc2-mac/` | Time Crisis II native arm64 kit: `play-linked.sh`, `play-solo.sh`, `phone.lua` bridge, window-placement helper, headless tests |
| `tc2-mac/src/` | Git submodule -> [pocketjazzy/MAME-TC2-Public](https://github.com/pocketjazzy/MAME-TC2-Public), pinned to the `v0.4.1` revision. Not vendored |
| `docs/` | Stable reference: [`ARCHITECTURE.md`](docs/ARCHITECTURE.md), [`PROTOCOL.md`](docs/PROTOCOL.md), [`TC2-MAC.md`](docs/TC2-MAC.md) |

TC1 is **Time Crisis** (`timecris`) on stock MAME; TC2 is **Time Crisis II**
(`timecrs2`, US TSS3 Ver. B) using the built fork and phone file bridge. **No
ROMs or BIOS images are included** — supply legally obtained/dumped sets. The
repository contains no certs, keys, ngrok tokens, pairing tokens, cabinet state
or secrets; these are generated locally or supplied by you.

## 1. Clone and run location

```bash
git clone "<repository-url>" timecrisis-mobile-lightgun
cd timecrisis-mobile-lightgun
```

The checkout folder name is arbitrary — launchers resolve sibling
`timecris-gyro/` and `tc2-mac/` dirs, so any parent path works. Run commands
from your checkout root. A fresh clone has no `.venv`, certs, ROMs, `mametc2`
binary, cabinet state or logs.

## Quick launch

From the checkout root, `./entry.sh` prints a menu and launches the existing
launchers; `./entry.sh <1-5>` dispatches directly (for example `./entry.sh 2`):

| Choice | Game | Launcher |
| --- | --- | --- |
| 1 | Time Crisis (1995) | Local Wi-Fi — `play.sh --game timecris` |
| 2 | Time Crisis II | Solo, Local Wi-Fi — `play-phones.py --mode solo` |
| 3 | Time Crisis II | Linked (2 players), Local Wi-Fi — `play-phones.py --mode linked` |
| 4 | Time Crisis II | Solo, ngrok tunnel — `play-ngrok.sh start solo` |
| 5 | Time Crisis II | Linked (2 players), ngrok tunnel — `play-ngrok.sh start linked` |
| q | Quit | — |

It can be run from any directory: `entry.sh` uses a sibling `timecris-gyro/`
when present, or the app directory itself when copied there. It checks the
selected launcher and app `.venv/bin/python` before `exec`ing and points to the
prerequisites below if setup is missing. For ngrok sessions, stop with
`cd timecris-gyro && ./play-ngrok.sh stop` when finished.

## 2. Prerequisites (macOS arm64)

- **Xcode Command Line Tools:** `xcode-select --install` (`clang`, `make`, `git`).
- **Homebrew** ([brew.sh](https://brew.sh)) packages:
  `brew install python@3.11 sdl3 pkg-config mame`. `sdl3` + `pkg-config` build
  the TC2 fork (`pkg-config --exists sdl3` must succeed). Stock Homebrew `mame`
  runs TC1; other MAME versions are untested. Homebrew resolves MAME's own
  runtime prerequisites (SDL/WebSocket libs); the Python `aiohttp` server handles
  the phone HTTPS/WSS link, so TC1 needs no fork, submodule or custom build.
- **Python 3.11 venv with pinned deps:**

```bash
cd timecris-gyro
python3.11 -m venv .venv        # or /opt/homebrew/bin/python3.11 -m venv .venv
.venv/bin/pip install -r requirements.txt
cd ..
```

  Pins: `aiohttp==3.14.5`, `pynput==1.8.2`, `pyobjc-framework-Cocoa==13.1`,
  `pyobjc-framework-Quartz==13.1`, `segno==1.6.6`. macOS `openssl` generates the
  local phone cert.
- **Node.js >= 22.7** for JS/UI tests only; no npm packages. Headless Chrome is
  optional (`CHROME_BIN` override; browser tests skip without it); Playwright is
  not required.
- **ngrok** optional for the tunnel only: install, then
  `ngrok config add-authtoken YOUR_NGROK_TOKEN`; never commit the token.

## 3. Build the Time Crisis II fork (TC2 only)

TC1 skips this. Fetch the pinned submodule (~1.1 GB) and build (~9 min arm64;
writes inside `tc2-mac/src`):

```bash
git submodule update --init --recursive tc2-mac/src
pkg-config --exists sdl3 && echo "SDL3 found"
cd tc2-mac/src
make SUBTARGET=tc2 REGENIE=1 NOWERROR=1 -j"$(sysctl -n hw.ncpu)"
# binary from checkout root: tc2-mac/src/mametc2
cd ../..
```

Launchers default to `tc2-mac/src/mametc2` (override `TC2_BIN`). The build uses
SDL3 as selected by `pkg-config`; other Macs/GPUs are untested. Details in
[`docs/TC2-MAC.md`](docs/TC2-MAC.md).

## 4. ROMs and placement (supplied separately)

Keep ROMs private and never commit them. Default path: `$HOME/mame/roms`; TC2
override: `TC2_ROMPATH=/path/to/roms`. Do not redistribute ROMs/BIOS files.

- **TC1:** place `timecris.zip` or unpacked `timecris/` in `$HOME/mame/roms`.
  Verify: `mame -noreadconfig -verifyroms timecris -rompath "$HOME/mame/roms"`.
- **TC2 (US TSS3 Ver. B):** place unpacked `timecrs2/` (23 files) at
  `$HOME/mame/roms/timecrs2/` (`timecrs2.zip` is accepted by MAME, but unpacked
  is the reliable layout). Verify:

```bash
cd tc2-mac
./src/mametc2 -noreadconfig -verifyroms timecrs2 -rompath "$HOME/mame/roms"
# expected: romset timecrs2 is good / 1 romsets found, 1 were OK.
cd ..
```

  If verification reports a missing/renamed ROM, run
  `./src/mametc2 -noreadconfig -listroms timecrs2` for MAME's required filename
  and CRC/SHA-1. Filename-mismatch workaround: **only if your file's CRC and
  SHA-1 both match exactly**, copy/rename it inside `timecrs2/` to the required
  filename and re-run `-verifyroms`. If either differs, stop — wrong
  dump/revision; do not rename, obtain the correct US TSS3 Ver. B set.

## 5. macOS and phone permissions

- **Mac Accessibility + Input Monitoring:** grant to the terminal/IDE app
  launching the TC1 server (*System Settings -> Privacy & Security*), then
  restart it. The server warps/clicks only the frontmost MAME window and never
  focuses MAME.
- **Side-by-side TC2 windows:** grant Accessibility to the app launching
  `play-linked.sh` so `arrange-linked-windows.py` places RED left / BLUE right.
  If not trusted it prints guidance and leaves windows centred;
  `TC2_ARRANGE=off` skips placement.
- **Phone HTTPS/motion:** LAN requires same Wi-Fi. Open the `https://.../#...`
  QR/link in Safari (or Chrome), accept the self-signed cert warning once
  (Safari: *Show Details -> Visit this website*; Chrome Android: *Advanced ->
  Proceed*), tap **ENABLE MOTION — TAP HERE**, allow Motion & Orientation. Use
  ngrok (valid public HTTPS) or `--cert`/`--key` for a trusted pair. Certs
  regenerate in `timecris-gyro/certs/phone/` when host/IP changes; accept the
  new cert. Allow incoming port 8443 if macOS Firewall prompts.

## 6. Time Crisis (TC1) with stock Homebrew MAME

```bash
cd timecris-gyro
./play.sh                        # choose 1) Time Crisis; QR first, then MAME
# or start server only and launch MAME yourself:
./run.sh                         # prints terminal QR; keep it visible
mame timecris -mouse -window     # second terminal; -window keeps QR visible
```

`play.sh` offers **1) Time Crisis** / **2) Time Crisis II** unless
`--game timecris|timecrs2` is given, prints the QR, waits for you to pair and
press Enter, then launches `mame timecris -window -mouse`
(`TC_MAME_FULLSCREEN=1` drops `-window` after pairing). `--dry-run` prints events
and never launches MAME or posts OS input. MAME must be frontmost. If the QR is
hidden, use `./run.sh` + separate MAME; avoid fullscreen before pairing.
`play-ngrok.sh` is TC2-only.

## 7. Time Crisis II (TC2) live two-phone / Solo

`./play.sh --game timecrs2` is **test/calibration only** (two QRs, forced test
output, no OS input, never launches MAME). Real TC2 uses the live dashboard:

```bash
cd timecris-gyro
.venv/bin/python play-phones.py --mode linked   # RED P1 + BLUE P2, 2 cabinets
.venv/bin/python play-phones.py --mode solo     # one RED P1 phone/cabinet
```

- **LAN (default):** opens a loopback-only keyed dashboard in your browser with
  QR(s) and 4:3 target rectangle(s); phones use the same Wi-Fi. Keep it open.
- **ngrok tunnel (optional):** `./play-ngrok.sh start linked` (or `start solo`),
  `./play-ngrok.sh status`, `./play-ngrok.sh stop` from `timecris-gyro/`. Exposes
  only `/`, `/aim.js`, `/ws` through ngrok; the keyed dashboard stays
  loopback-only. Private logs/state live under `tc2-mac/logs/` (`TC2_KIT_DIR`,
  `TC2_LOG_DIR` override). Pairing tokens stay in the QR links;
  `play-ngrok.sh` opens the keyed loopback dashboard and keeps its URL private
  in `tc2-mac/logs/live-phones-dashboard-url.txt` (direct `play-phones.py` opens
  the browser, or prints the local URL if it cannot). On a free-tier
  interstitial tap **Visit Site**, then re-scan/reload the QR if needed.
- **Dashboard flow:** choose **Linked** (2 QRs/rectangles) or **Solo** (one RED
  P1) before pairing; mode locks on first pair/launch. Scan QR(s), pair, and
  calibrate pregame against the 4:3 rectangle(s). When the required slot(s) are
  paired + calibrated + fresh aim for ~0.5 s, READY launches
  `tc2-mac/play-linked.sh` or `play-solo.sh` once. Phone shows LIVE LINK; after
  launch active play keeps only FIRE + the separate **COIN** button.
- **Keyboard-only without phones:** `cd tc2-mac && ./play-linked.sh` (loopback
  `127.0.0.1:9876`) or `./play-solo.sh` (no sockets).

## 8. Phone pairing, calibration, cover and controls

- **QR/rescan, not reload:** pairing tokens are generated per server start.
  Never reload an expired phone tab; scan the current terminal/dashboard QR
  again. Calibration is in-memory only; reload/rescan requires recalibrating,
  which is only available pregame.
- **Posture:** hold phone flat, screen up like a remote, portrait top edge (+Y)
  toward the screen; roll does not affect aim.
- **5 calibration steps (pregame only):** tap **RECALIBRATE** (available before
  active play; hidden once play starts); FIRE becomes **CAPTURE**. Aim steadily
  and tap CAPTURE in order: **1 Center -> 2 TL -> 3 TR -> 4 BR -> 5 BL** (TC2
  live: aim at the dashboard 4:3 rectangle before launch; its targets sit on the
  rectangle's true center/corners). Stale/moving sensor or invalid
  order/geometry is rejected; aim is not armed until calibration is valid.
- **Cover vs physical pedal (no HIDE button):** actively aiming in play holds
  the pedal **DOWN/pressed** and allows FIRE. Point **down past the calibrated
  lower edge** (~5% below bottom, with hysteresis) for automatic
  cover/reload: **COVER / RELOADING** banner, FIRE blocked, pedal **released
  (UP)**. Side/top edges alone never trigger cover. Return to the bottom
  edge/play to press the pedal DOWN again. The pedal also releases in
  idle/waiting/unpaired/calibrating/stale/paused/focus-lost/disconnected/shutdown
  states. MAME defaults: Gun Trigger = left click, Foot Pedal = middle mouse,
  Lightgun X/Y = mouse (verify in `Tab -> Input (this Machine)`).
- **Controls (pregame vs active play):** pregame/calibration shows CENTER
  (recenter without rescaling, no fire; only when calibrated), RECALIBRATE,
  UNPAIR and FIRE/CAPTURE. Once active play starts—TC2 live after launch, or TC1
  once calibrated and playable—CENTER, RECALIBRATE and UNPAIR are hidden; only
  FIRE (tap, no auto-repeat) remains, plus the separate COIN button for TC2
  live. **No mid-game recalibration:** the pregame calibration is
  finalized/locked at launch. Return to the foreground page to resume if
  paused/hidden; an open page auto-reconnects without losing calibration. If aim
  scale/geometry is wrong, or the tab was reloaded/rescanned and lost
  calibration, close/finish the game and relaunch to recalibrate pregame (do not
  expect rescan/reload to recover calibration mid-game). Keep TC1 MAME
  frontmost. Linked uses independent red/blue phones and cabinets; Solo uses RED
  only.
- **TC2 audio (unconfirmed):** launchers default to `-sound sdl` (SDL3 audio);
  working sound/SDL3 playback is unconfirmed and the CoreAudio path under
  `-sound auto` logs a layout warning of unknown cause. Backends remain
  selectable: try `TC2_SOUND=auto ./play-linked.sh`,
  `TC2_SOUND=coreaudio ./play-linked.sh`, or `TC2_SOUND=none ./play-linked.sh`
  for muted debugging (same overrides for `play-solo.sh`).

## 9. Stopping and cleanup

- **TC1:** Ctrl+C in `play.sh` stops the server but leaves MAME running; quit
  MAME from its window. `run.sh` stops with Ctrl+C; quit MAME separately.
- **TC2 live:** close MAME window(s) normally first to save cfg/NVRAM; then
  `play-phones.py` stops the server/dashboard and removes its `phone-session-*`
  dir. Ctrl+C also cleans up, but signal exits may not save MAME settings. With
  ngrok: close game windows, then `./play-ngrok.sh stop` (check
  `./play-ngrok.sh status`).
- **Generated/private ignored files (never commit):** `timecris-gyro/.venv/`,
  `timecris-gyro/certs/`, `calibration.json`, `timecris-gyro/docs/aim-preview-*.png`;
  `tc2-mac/cabinets/` (cfg/nvram/snap/state), `tc2-mac/logs/`,
  `tc2-mac/phone-session-*/`, `tc2-mac/verify/*/` and `tc2-mac/verify/*.log`;
  `/tmp/mame-timecris-gyro.log`. `$HOME/mame/roms` is outside the repo.
- **Safe cleanup:** stop all servers/launchers/games first and preview with
  `git status --ignored --short`. **Do not run a broad `git clean -fdX`:** it
  would delete needed local setup such as `.venv/` and `certs/` (and any ignored
  ROMs inside the checkout). Remove only disposable session/verification outputs:

```bash
find tc2-mac -maxdepth 1 -type d -name 'phone-session-*' -exec rm -rf {} +
find tc2-mac/logs -maxdepth 1 -type f \( -name 'live-ngrok*' -o -name 'live-phones-dashboard-url.txt' \) -delete 2>/dev/null || true
find tc2-mac/verify -mindepth 1 -maxdepth 1 -type d -exec rm -rf {} +
find tc2-mac/verify -maxdepth 1 -type f -name '*.log' -delete
find timecris-gyro/docs -maxdepth 1 -type f -name 'aim-preview-*.png' -delete 2>/dev/null || true
rm -f /tmp/mame-timecris-gyro.log
```

  Preserve `.venv/`, `certs/`, the built `tc2-mac/src/mametc2` and submodule
  checkout. Never clean or delete ROMs/BIOS files as part of repo cleanup
  (`$HOME/mame/roms` or any custom `TC2_ROMPATH`). To reset one cabinet, delete
  only `tc2-mac/cabinets/<red|blue|solo>/{cfg,nvram}`; to remove the build
  intentionally, delete `tc2-mac/src/mametc2` or re-fetch the submodule.

## 10. Tests

```bash
cd timecris-gyro
.venv/bin/python -m unittest discover -s tests -v
node --test tests/*.mjs
cd ../tc2-mac
./test-linked.sh          # ~105 s headless; needs mametc2 + timecrs2 ROMs
./test-solo.sh            # ~70 s headless; needs mametc2 + timecrs2 ROMs
./verify/phone-smoke.sh   # headless phone bridge smoke
```

Browser tests use headless Chrome via CDP when available (`CHROME_BIN` override)
and skip without it. Tests bind loopback/temp paths, never launch MAME or touch
real ROMs/certs; tokens are redacted.

## 11. Troubleshooting

- **4001 pairing rejected:** old/stale token; rescan current QR (reload alone
  won't fix). **4002 slot busy:** pregame, UNPAIR the other phone or use the
  other slot; during active play close/end the game and restart the session.
- **QR hidden:** stay windowed or use `./run.sh` + separate MAME.
- **MAME INACTIVE / no cursor or trigger (TC1):** bring MAME frontmost; check
  Accessibility + Input Monitoring for the launching terminal; confirm
  calibrated/active; test `--dry-run`; try `--rect x,y,w,h`.
- **Motion denied/insecure:** open HTTPS, accept cert warning, tap ENABLE MOTION
  and allow, or reload/rescan; use `--host <ip-or-name>` if LAN IP is wrong.
- **TC2 black windows:** first ~20–35 s are boot/test/splash; if still black
  check `tc2-mac/cabinets/{red,blue}/error.log`, try
  `TC2_VIDEO=soft ./play-linked.sh` and/or `TC2_SOUND=none`; `bgfx` is untested.
- **TC2 link fails:** inspect both `error.log` files and rerun `./test-linked.sh`;
  never probe TCP 9876 with curl/nc while playing.
- **Placement not applied:** grant Accessibility or set `TC2_ARRANGE=off` and
  drag windows manually.
- **ROM verify fails:** confirm US TSS3 Ver. B and path; rename only on exact
  CRC + SHA-1 match (section 4).

## 12. Known limitations and detailed docs

- **Unverified hardware and environments:** physical phones/gyros and real
  phone-to-MAME TC1 gameplay, two physical phones live on TC2, physical
  lightguns/webcam pedals, real audio quality/SDL3 playback, automatic window
  placement, real-network LAN/WAN ngrok, full campaign, other Macs/GPUs,
  Retina/fullscreen, multi-monitor, `-video soft`/`bgfx`, and iOS
  wake-lock/browser variance are not confirmed. Do the manual checks in the sub
  docs before relying on hardware.
- **Aim model and mapping:** orientation-only aiming (no translation tracking),
  so stepping or leaning drifts aim; posture must be the flat "remote" hold;
  mapping error grows off-axis and at extreme angles. See
  [`timecris-gyro/README.md`](timecris-gyro/README.md).
- **TC2:** the phone path is a file bridge into the built fork; the stock MAME
  build and any non-loopback link mode are not supported by the launchers.

Detailed docs: [`timecris-gyro/README.md`](timecris-gyro/README.md) ·
[`tc2-mac/README.md`](tc2-mac/README.md) · [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) ·
[`docs/PROTOCOL.md`](docs/PROTOCOL.md) · [`docs/TC2-MAC.md`](docs/TC2-MAC.md)
