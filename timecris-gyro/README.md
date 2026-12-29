# timecris-gyro

Phone-gyro lightgun for **MAME Time Crisis** (`timecris`, default) on macOS,
with an additional **Time Crisis II** (`timecrs2`) two-phone
calibration/test-only profile and an opt-in live two-phone TC2 session.

A local HTTPS/WSS server serves a self-contained phone page. The phone streams
its orientation as an aim ray (device +Y = natural portrait top edge); the
server maps it onto the inner 4:3 game viewport of the **frontmost** MAME
window, warps the mouse cursor there and synthesizes the trigger and foot pedal.
Cover/reload is **automatic** from phone orientation — there is no HIDE button.
While actively aiming in play the physical foot pedal is held **DOWN** (pressed)
and the trigger is allowed; pointing down/away into automatic cover shows the
passive COVER / RELOADING state and **releases** the pedal (UP) while blocking
fire. The pedal is released in every idle/waiting/unpaired/calibrating/stale/
paused/focus-lost/disconnected/shutdown state. The server never activates or
focuses MAME. The phone UI has no external assets, fonts, CDNs or network calls
beyond the local server.

Design internals: [`../docs/ARCHITECTURE.md`](../docs/ARCHITECTURE.md). Wire
messages, dashboard API and the TC2 bridge: [`../docs/PROTOCOL.md`](../docs/PROTOCOL.md).
Setup prerequisites: repository root [`README.md`](../README.md).

## Quick start

### One-time setup

Prerequisites: Python 3.11 (e.g. `brew install python@3.11`), `openssl`
(bundled with macOS), and stock MAME for real Time Crisis output (not needed
for `--dry-run` or the Time Crisis II test profile). The JS/UI tests need
Node.js >= 22.7 with no npm packages; headless Chrome is optional and only
required for the browser smoke tests. ngrok is optional and only needed for the
opt-in tunnel.

From the repository root:

```bash
cd timecris-gyro
python3.11 -m venv .venv          # or /opt/homebrew/bin/python3.11
.venv/bin/pip install -r requirements.txt
```

`requirements.txt` pins `aiohttp`, `pynput`, `pyobjc-framework-Cocoa`,
`pyobjc-framework-Quartz` and `segno` (terminal QR generation). No pre-existing
`.venv` or certificate is required: the server creates its own keypair under
`certs/phone/` on first run (git-ignored). `certs/` stays private.

### Run and pair (QR first)

The terminal QR code is shown **before** MAME is launched, so a fullscreen game
cannot hide it.

```bash
./play.sh        # recommended: game choice -> server + QR -> wait for pairing -> MAME
# or, server only; launch MAME yourself after pairing:
./run.sh
```

`./play.sh` flow:

1. Choose **1) Time Crisis** or **2) Time Crisis II** (prompted in an
   interactive terminal before the QR/server starts; `--game timecris` /
   `--game timecrs2` or a non-interactive stdin skips the prompt and defaults to
   Time Crisis). `./play.sh --help` forwards to the server's help without
   prompting.
2. The server starts and prints the phone URL and terminal QR code.
3. Scan the QR (or open the printed URL) on the phone, allow motion, and pair.
4. Press **Enter** in the terminal to launch MAME. `play.sh` resolves MAME via
   `MAME_BIN`, then `command -v mame`, then `/opt/homebrew/bin/mame`; checks
   `mame -version` without launching the game; and launches
   `mame timecris -window -mouse` with output logged to
   `/tmp/mame-timecris-gyro.log`. A bounded read-only window poll waits for the
   MAME window instead of a fixed sleep.
5. MAME is launched **windowed** so the terminal QR stays visible. Bring MAME to
   the front to play. For fullscreen after pairing set
   `TC_MAME_FULLSCREEN=1 ./play.sh` (launches without `-window`) or toggle MAME's
   fullscreen mode; a fullscreen MAME covers the terminal and any QR you still
   need.

If a `timecris` MAME process is already running, `play.sh` does not launch a
second one; it just runs the server, so make sure you can see the terminal QR
(use `./run.sh` with MAME already launched separately if MAME covers the
terminal).

**Prefer launching MAME yourself?**

```bash
./run.sh                                   # prints QR; leave this terminal visible
# pair on the phone first, then in another terminal or via your launcher:
mame timecris -mouse                       # add -window to keep the QR visible
```

`./play.sh --dry-run` (or `./run.sh --dry-run`) never launches MAME and posts
no OS input; events are printed in the terminal labeled `P1`/`P2`. Ctrl+C in
`play.sh` stops the server it started and leaves MAME running; quit MAME from
its own window.

**Time Crisis II (test/calibration only):**

```bash
./run.sh --game timecrs2
# or ./play.sh and choose 2
```

The server prints two distinct labeled QR links, **P1** and **P2**. Each phone
pairs to its own slot and calibrates its own playfield. Time Crisis II is
strictly calibration/test mode: the server forces test output for both slots,
**never posts OS mouse input and never constructs the real mouse backend**, and
`play.sh` never launches TC2 in MAME.

**Live two-phone TCII (opt-in, file bridge):**

```bash
.venv/bin/python play-phones.py                 # Linked (default)
.venv/bin/python play-phones.py --mode solo     # start in Solo
```

This starts the two-slot server, opens a loopback-only calibration dashboard
with both QRs and red/blue 4:3 calibration targets (waiting/paired/calibrated
per slot). Before any phone pairs the dashboard defaults to **Linked** (both
phones, two cabinets) and can be switched to **Solo** (one RED P1 phone, one QR,
one centered 4:3 rectangle, one cabinet); `--mode solo|linked` preselects the
same choice for LAN starts, and the mode locks once a phone pairs or the game
launches. It waits until the required phone(s) are paired, calibrated and
sending fresh aim for ~0.5 s, then launches the sibling
`../tc2-mac/play-linked.sh` (Linked) or `../tc2-mac/play-solo.sh` (Solo) once
with a private `TC2_PHONE_DIR` session directory and forwards FIRE/COVER/COIN to
`red.txt`/`blue.txt` (`red.txt` only in Solo) for the MAME Lua bridge (no OS
mouse, no automatic shots/coins, separate COIN button after launch). Close the
game window(s) normally or press Ctrl+C; the session directory is cleaned up
after the launcher exits. During calibration the phone shows a large plain
direction + arrow, STEP n OF 5, a 4:3 diagram with one bright ring on the
requested point, a short cue and a large fixed CAPTURE button, and syncs the
requested target highlight to the Mac dashboard. Normal `--game timecrs2`
remains the test/calibration-only mode above. Session details:
[`../docs/PROTOCOL.md`](../docs/PROTOCOL.md).

**Public ngrok tunnel (opt-in, same phone listener):**

```bash
./play-ngrok.sh start           # Linked (default)
./play-ngrok.sh start solo      # Solo (one RED phone, one cabinet)
./play-ngrok.sh start linked    # Linked (two phones, two cabinets)
./play-ngrok.sh status          # public origin + private live status/mode
./play-ngrok.sh stop            # stop only this script's verified child processes
```

LAN mode remains the default. Tunnel mode starts the live phone listener on a
random loopback port behind `ngrok http https://127.0.0.1:<port> --inspect=false`
(default ngrok config, no cloud changes), verifies the public HTTPS routes and
public WSS (expected Origin, deliberately invalid token), and only then replaces
an existing waiting/unpaired/uncalibrated/unlocked `play-phones.py` session. A
paired, calibrated, locked or launched session is left untouched and the new
listeners are cleaned up. The chosen `solo`/`linked` mode is forwarded to
`play-phones.py --mode` and shown by `status`; an already-running ngrok session
is not disturbed (stop it first). Phone QRs use the public origin
(`https://<host>/#<slot-token>`); `--public-url` makes that exact origin the
only allowed WSS `Origin`. The local keyed dashboard stays loopback-only on a
separate ephemeral port, never behind the tunnel. Private logs (0600) and the
dashboard URL file live under `<kit>/logs/`; the dashboard URL/key and pairing
tokens are not printed to logs. `TC2_KIT_DIR` overrides that kit/log root and is
forwarded to `play-phones.py` as `--kit-dir`. On ngrok free-tier browser
interstitials, tap **Visit Site** once, then re-scan/reload the QR link if the
page does not continue.

### Pairing link and token privacy

At each server start a fresh random pairing token is generated (never
persisted, never reused). The QR encodes
`https://<advertised-host>:<port>/#<token>`; the token lives only in the URL
fragment, which browsers do not send to the server. The phone reads the fragment
once, strips it from the address bar with `history.replaceState`, and sends it
in the first WSS `pair` message. The token is never written as literal text into
HTML/JS/JSON status, never access-logged (access logging is disabled) and never
written to a file. In the normal modes the terminal startup text (QR + phone
URL) is the only place it appears; in live mode (`play-phones.py`,
`announce=False`) the pairing tokens exist only inside the QR SVGs on the
loopback-only, random-key dashboard (wrong/missing key returns 404, status JSON
never contains tokens) and on the phone after scanning. Restarting the server
invalidates old links: rescan the new QR.

If you are on a different network or the auto-detected LAN address is wrong,
pass `--host <ip-or-name>`. If no non-loopback IPv4 is found the server falls
back to `127.0.0.1` with a warning (a phone cannot reach that from another
device). `--host 0.0.0.0` binds all interfaces and advertises the detected LAN
IPv4; in that mode (or a loopback bind) startup also prints a `Local URL` for
the same Mac. A `Local URL` is printed only when loopback actually reaches the
listener, and its exact `Origin` is allowed on `/ws`.

## How it works

- **Server (`server.py`)** — aiohttp HTTPS + WSS on one origin. Routes are only
  `/` (`static/index.html`), `/aim.js` (`static/aim.js`) and `/ws`; other paths
  return 404. WebSocket upgrades require the exact expected `Origin`. The first
  frame must be a `pair` with the token within 5 s (`hmac.compare_digest`);
  failures close with **4001**, a second authenticated controller for an
  occupied slot closes with **4002**. TC1 has one controller slot; TC2 has two
  independent slots. Frames are bounded and validated strictly (exact keys,
  finite numbers, `0..1` aim, bool flags; bad post-auth messages are ignored).
- **Protocol** — phone → server: `aim`, `fire`, `hide`, `pause`; server → phone:
  `ready{active,game,player}` once after pair and `status{active}` on changes.
  `player` is 1-based (`P1`/`P2`). The server keeps only the latest aim (no
  queue) and releases all held inputs when stale (~400 ms without fresh aim),
  paused, focus/gate lost, disconnected or shut down. Live mode adds
  `calibrated`, `coin`, `step`, `preview` and `live` phases.
- **Phone UI (`static/index.html` + `static/aim.js`)** — self-contained portrait
  UI: motion permission gate with troubleshooting, best-effort wake lock,
  5-point calibration, automatic cover, FIRE pad, CENTER, RECALIBRATE, UNPAIR,
  status chips (connection, active/focus, sensor, calibration), game/slot line,
  TC2 TEST MODE badge, passive COVER / RELOADING banner, visible aim readout and
  instructions. `aim.js` is an ES module with DOM-free math, calibration
  validation, piecewise-affine mapping and the session state machine; the
  browser bootstrap lives at the end of the same module.
- **Output** — `--dry-run` (and all TC2 test sessions) only prints timestamped
  events, no OS input. Real output uses a dedicated input worker (Quartz/warp +
  synthesized mouse buttons, off the event loop), gated on the frontmost MAME
  window.
- **TLS** — separate short-lived EC P-256 phone keypair with IP SANs; see
  [TLS and trust](#tls-and-trust).

## Phone setup and controls

1. Phone and Mac on the same Wi-Fi (or use `--host` appropriately).
2. Scan the terminal QR, or open the printed `https://.../#...` link in Safari
   or Chrome. Accept the certificate warning once (see TLS trust options).
3. Tap **ENABLE MOTION — TAP HERE** and allow Motion & Orientation access. The
   tap is required by iOS; no motion is read before that.
4. Hold the phone **flat, screen up, like a remote**, with the natural portrait
   **top edge (+Y)** pointing at the game screen. Aim is a ray from this posture;
   roll (gamma) does not affect it.
5. Calibrate (below), then aim and play.

### 5-point calibration (in memory only)

Calibration is never persisted: every page load starts uncalibrated and there is
no cross-session heading reuse. Tap **RECALIBRATE** (the FIRE pad becomes
**CAPTURE** and does not fire) and capture in this order:

1. **Center** — aim at the center of the game image.
2. **TL** — top-left corner.
3. **TR** — top-right corner.
4. **BR** — bottom-right corner.
5. **BL** — bottom-left corner.

For each target hold steady and tap **CAPTURE** (the big pad). Captures use
recent stable sensor samples (≤ ~200 ms old, short stability window); a missing,
stale or moving sensor shows *hold steady* and the capture is rejected. On
completion the calibration is validated: tap order, freshness, non-degenerate
triangles, duplicate/near points, minimum/maximum angular spans, consistent
winding (no folded/swapped corners), center inside the corner fan, and no
behind-camera samples. An invalid calibration never arms aim; the UI shows the
reason and stays in calibration so you can retry **RECALIBRATE**. While
calibrating there is no aim/fire/hide output.

Mapping is a piecewise-affine fan over the tangent-plane projections of the
corner rays: the exact center ray maps to image center `(0.5, 0.5)`, exact
corner rays hit exact corners, and points outside the fan clamp to the nearest
fan edge/vertex.

### CENTER vs RECALIBRATE

- **CENTER** — re-aims the current reference (use when your arm drifts): the
  orientation aimed at now becomes the image center. It does not change the
  angular scale and does not fire. Only available when calibrated and not
  calibrating.
- **RECALIBRATE** — clears calibration, sends `pause` (releases held inputs and
  auto-cover) and restarts the 5 taps. No FIRE or auto-cover output while
  calibrating.

### FIRE

The large **FIRE** pad is a single primary-pointer tap (`pointerdown`). It sends
`fire` with the freshest mapped aim. It never auto-repeats or queues clicks, and
is disabled unless paired, server active, calibrated, sensor fresh, page
visible/focused, not paused, and not in automatic cover.

### Automatic cover / reload (no HIDE button)

There is **no HIDE touch control**; cover and reload are driven by orientation
from the **raw, pre-clamp** aim:

- Point the phone **down past the calibrated lower edge** (about 5% of screen
  height below the bottom edge, or pitch below the interpolated lower edge) and
  the phone automatically sends `hide on` to select cover. The passive
  **COVER / RELOADING** banner appears, FIRE is blocked (no `fire` sent and the
  server also suppresses fire), and the physical foot pedal is **released (UP)**.
  The phone keeps sending a fresh clamped aim heartbeat so the server does not
  go stale, but while in cover those heartbeats keep the pedal UP.
- Aiming normally in play holds the physical foot pedal **DOWN/pressed**. Return
  to the bottom edge (`v_raw <= 1.0`) and the phone sends `hide off`, pressing
  the pedal DOWN again. The hysteresis band prevents chatter at the boundary.
- Only pointing past the **lower** edge triggers cover; pointing past the left,
  right or top edges alone never does.
- Auto-cover state resets safely (sending `hide off` when connected) on sensor
  stale, pause, disconnect, focus/gate loss and recalibration. On fresh valid
  input it resyncs: if still aimed below the lower edge it re-arms `hide on`. No
  auto-cover before a valid calibration or while calibrating.

### UNPAIR

**UNPAIR** sends `pause` and `hide off` if needed, closes the socket, drops the
token, calibration, listeners and sensor state on the page, and returns to the
**SCAN QR FROM MAC TERMINAL** screen. The slot is freed on the server. To play
again, rescan a current QR (restarting the server rotates the token).

### Status, pause and reconnect

- The status panel shows game and slot (e.g. `TIME CRISIS — P1`,
  `TIME CRISIS II — P2`), a **TEST MODE — CALIBRATION ONLY** badge for TC2, and
  chips for connection, active/focus (`MAME ACTIVE`/`MAME INACTIVE`, or
  `TEST ACTIVE`/`TEST INACTIVE` in dry-run/TC2), sensor (`SENSOR OFF`,
  `SENSOR WAITING`, `SENSOR LIVE`, `SENSOR STALE`) and calibration.
- Losing sensor freshness (~400 ms), hiding the page, or window blur sends
  `pause`, forces cover off, releases pedal and trigger, stops sending aim and
  ignores taps. No clicks are queued. On return with a fresh sensor the phone
  resumes aim and re-evaluates auto-cover; the server re-arms only on fresh aim
  (a fresh aim while still in automatic cover keeps the pedal UP).
- The phone reconnects automatically with bounded backoff/jitter while a token
  is present and UNPAIR was not pressed. Held/queued input is cleared and
  nothing is replayed. **4001** shows *pairing rejected — rescan the QR* (old
  token/server restart/wrong token); **4002** shows *slot busy* (another phone is
  already paired to that slot in TC2 or to the controller in TC1).
- A screen wake lock is requested best-effort on tap/visibility; failures are
  ignored and many iOS versions do not support it.

## Game profiles

| Profile | CLI | Slots / QR | Output | MAME launch |
| --- | --- | --- | --- | --- |
| Time Crisis (default) | `--game timecris` | 1 controller, 1 QR/token | Real gated mouse/button output, or dry-run with `--dry-run` | `play.sh` launches `timecris -window -mouse` after pairing |
| Time Crisis II (test only) | `--game timecrs2` | 2 independent slots **P1** / **P2**, one distinct QR/token each | Forced test/dry-run output, **never** OS input (even without `--dry-run`) | Never launched by `play.sh`; unsupported |

TC2 test profile details:

- Each phone pairs to P1 or P2 via its own token; the token selects the slot. A
  duplicate for an occupied slot gets 4002 while the other slot stays pairable.
  Each slot has isolated aim/fire/hide/pause state, staleness timer, heartbeat,
  dry-run events labeled `P1`/`P2`, and disconnect release; one phone's
  disconnect/pause does not affect the other.
- `ready` includes `game` and 1-based `player`; the phone shows the game and
  slot plus the TEST MODE badge. Each phone calibrates its own playfield.
- Startup prints an explicit TC2 test-only notice. `RealBackend` is rejected
  and never constructed in TC2 mode.
- Live TC2 (dashboard + `play-phones.py` + `tc2-mac` launchers + `phone.lua`)
  reaches the emulated JVS inputs through the file bridge instead of OS input.

## CLI options

| Flag | Default | Meaning |
| --- | --- | --- |
| `--host HOST` | auto-detected primary LAN IPv4; `127.0.0.1` + warning if none | Bind and advertised host (also used for the TLS SAN, Origin check and QR URL). `0.0.0.0` binds all interfaces and advertises the detected LAN IPv4. |
| `--port PORT` | `8443` | HTTPS/WSS port; `0` picks an ephemeral port (tests). |
| `--game GAME` | `timecris` | `timecris` or `timecrs2`; invalid values fail closed at startup. |
| `--dry-run` | off | Print timestamped events (`P1`/`P2`), never post OS input; `active` follows dry-run semantics. |
| `--rect x,y,w,h` | auto inner 4:3 | Override the inner game viewport in global display coordinates (top-left origin, inside titlebar/letterbox); positive, fully inside the MAME window and a display; still gated on frontmost MAME. |
| `--cert PATH --key PATH` | `certs/phone/{cert,key}.pem` | Supply a trusted cert/key pair (both or neither); loaded as-is, never regenerated. Missing/unreadable/invalid fails closed. |

Run `./run.sh --help` for argparse help. Startup prints the listening address,
game/profile, phone URL, QR block, TLS cert path/SAN summary, dry-run/TC2 notice
and (for real output) a non-blocking Accessibility / Input Monitoring hint; when
loopback can reach the listener it also prints a `Local URL` (its origin is
included in the `/ws` allow-list, so the printed link pairs). Requests are not
access-logged, and tokens are not logged.

## TLS and trust

- **Phone keypair** lives in `certs/phone/` (`0700`), `cert.pem` (`0644`) and
  `key.pem` (`0600`). The server generates it locally with system `openssl`:
  self-signed EC P-256, 30-day validity, `CN=timecris-gyro`, SANs
  `DNS:localhost`, `IP:127.0.0.1` and the advertised host (IP or DNS), written
  atomically through a private temp file.
- **Reuse:** if both files exist, key permissions are private, cert and key
  match, the cert is valid with > ~7 days left, and the SAN contains the
  advertised host, it is reused. Otherwise it is regenerated. Generation or
  validation failure exits non-zero with a clear error (fail closed).
- **`--cert`/`--key` override** bypasses generation entirely; the files are
  loaded as-is. If only one is supplied, startup fails.
- **Trust options** (the server does not install trust roots or change keychain
  or OS trust settings):
  1. **Per-session browser warning acceptance** — iOS Safari: *Show Details →
     Visit this website*; Chrome on Android: *Advanced → Proceed*. Easiest, but
     you must accept again on a new browser session; the connection is still
     encrypted.
  2. **Supply a trusted pair** — use certificates your phone already trusts
     (for example a local CA/mkcert setup you installed and trusted manually)
     with `./run.sh --cert /path/cert.pem --key /path/key.pem`. No warning.
  3. **Manual trust of the generated cert** is possible but the default pair is
     short-lived (30 days) and regenerates on IP/host changes, so a manual trust
     must be repeated; per-session acceptance or a user-supplied pair is simpler.
- Changing networks/`--host` changes the SAN requirement and triggers
  regeneration; phones must trust/accept the new certificate. TLS minimum is
  1.2.
- Keep `certs/` private and git-ignored; `openssl`-based generation does not
  touch the keychain.

## Permissions

- **macOS** — real output (Time Crisis, not `--dry-run`, not TC2 test, not live)
  posts synthesized mouse/button events and reads window/foreground info. Grant
  the **terminal app** running the server (Terminal, iTerm, IDE terminal…) both
  **System Settings → Privacy & Security → Accessibility** and **Input
  Monitoring**, then restart that app. The server prints a preflight hint but
  never changes settings or prompts for trust.
- **MAME must be frontmost** to receive input. The server does not focus it; you
  click MAME to bring it to the front. If another app is frontmost, the server
  drops `active`, releases trigger/pedal and resumes only when MAME is frontmost
  again (no queued input is replayed).
- **Phone motion** — the page must be on an HTTPS secure origin; tap
  **ENABLE MOTION — TAP HERE** (iOS calls `DeviceOrientationEvent.requestPermission()`
  from that gesture). If denied, reload and allow Motion & Orientation. A real
  phone with a gyroscope is required. The UI shows troubleshooting for insecure
  context, denied permission, missing `DeviceOrientationEvent`, stale sensor and
  unsupported browsers.
- **Dry-run / TC2 test** need no macOS Accessibility permissions and post no OS
  input.

## MAME launch, gating and controls

- Launch MAME yourself (`mame timecris -mouse`, optionally `-window`), or let
  `play.sh` do it after pairing.
- **Gating (fail closed):** active only when the frontmost application PID is
  the MAME process that owns a visible on-screen layer-0 window of reasonable
  size (alpha > 0, on a display). No desktop or main-screen fallback; no forced
  focus. Gate loss releases all held inputs immediately.
- **Viewport:** the server computes the largest centered 4:3 rectangle inside
  the window's content rect (excluding titlebar and letterbox/pillarbox). If
  the content rect cannot be determined reliably it stays inactive and prints a
  hint to use `--rect`. `--rect` is the escape hatch for unusual titlebars,
  decorations, multi-monitor or custom scaling.
- **Trigger / pedal:** left mouse button (P1 Button 1), a ~55 ms pulse (≥ one
  60 Hz MAME frame); the position is updated before button-down and button-up
  is guaranteed on every path. A second fire during a pulse is dropped, not
  queued. In active play (gated to frontmost MAME) the physical foot pedal
  **P1 Button 2 = middle mouse button is held DOWN** while aiming; automatic
  cover (looking down/away) **releases middle mouse (UP)** and suppresses fire.
  Any idle/paused/stale/gate-lost/disconnect/shutdown path releases the pedal
  and trigger; left-up is ordered before pedal-up. Dry-run logs physical
  `pedal down` / `pedal up` events (the wire protocol uses `hide` for the
  logical cover/UI state).
- **Manual binding check:** in MAME open `Tab → Input (this Machine)` and
  confirm the defaults assumed here:
  - `P1 Button 1` = **Gun Trigger** = left mouse click
  - `P1 Button 2` = **Foot Pedal** = middle mouse button (held DOWN while
    actively aiming in play, released in automatic cover)
  - Lightgun X/Y = mouse X/Y
  If your SDL/input mapping conflicts, fix it manually in MAME's Input menu or
  config; this project does not modify MAME settings.

## Tests

Run both suites from this directory (Node ≥ 22.7 for built-in type detection; no
npm packages needed):

```bash
node --test tests/*.mjs
.venv/bin/python -m unittest discover -s tests -v
```

- **Node** (`tests/aim-math.test.mjs`, `tests/aim-session.test.mjs`,
  `tests/aim-step.test.mjs`, `tests/aim-preview.test.mjs`,
  `tests/ui-static.test.mjs`, `tests/ui-motion-gate.test.mjs`,
  `tests/ui-calibration-visual.test.mjs`, `tests/ui-dashboard-*.test.mjs`,
  `tests/ui-browser-smoke.test.mjs`): W3C +Y ray math, roll invariance, yaw
  wrap, tangent projection, recenter, 5-point calibration validation, mirror
  rejection, piecewise-affine exactness/clamping, auto-cover
  boundary/hysteresis/heartbeat/reset/transport-failure handling, step and
  preview display-only signals, dashboard layout/solo/preview checks, static UI
  checks, and the headless Chrome browser smoke.
- **Python** (`tests/test_*.py`): CLI/QR, TLS lifecycle, protocol/auth/Origin/
  4001/4002/payload bounds, printed Local URL loopback pairing, default-port/
  host-normalized origins, stale/pause/heartbeat/shutdown release, fire pulse/
  hide suppression, gating/geometry/containment/`--rect`, dry-run loopback
  integration, TC2 two-slot profile/no-OS-backend tests, and live phone bridge
  gating/slot/mode isolation/dashboard/cleanup tests using a mock launcher only.
- **Browser smoke** — `node --test tests/ui-browser-smoke.test.mjs` starts
  `server.py --host 127.0.0.1 --port 0 --dry-run` with a temporary cert in
  `/tmp`, drives real `index.html` + `aim.js` in headless Chrome via CDP
  (mobile viewport/synthetic `deviceorientation`), and checks pairing,
  permission tap, 5-tap calibration, automatic cover releasing the pedal
  (`pedal up`), blocked fire in cover, FIRE after returning to play (`pedal
  down`), unpair, and same-origin-only resources. It needs Chrome, `openssl` and
  `.venv/bin/python`; otherwise it skips automatically. Set `CHROME_BIN` to
  override the browser path.
- Tests bind loopback only, use ephemeral/high ports, temporary certificates in
  `/tmp`, fake mouse backends/clock where timing matters; they never launch
  MAME, post OS input, open a LAN listener, touch `certs/` or change OS
  settings. Test output redacts tokens.
- `package.json` is included as `{"type":"module","private":true}` (no
  dependencies) so any supported Node version imports `static/aim.js` directly;
  `npm test` is not required (`node --test tests/*.mjs`).

## Manual verification still required

Automated tests cannot cover these; do them on the real phone/Mac:

1. **Real phone**: scan the terminal QR, accept/trust TLS (or use a trusted
   `--cert/--key` pair), open the page in mobile Safari/Chrome; tap to allow
   motion; calibrate center → TL → TR → BR → BL in your play posture; verify
   aim mapping, FIRE, automatic cover by pointing down past the lower edge
   (COVER / RELOADING banner, shots blocked, raise to bottom edge to release,
   no chatter, no HIDE button), CENTER, RECALIBRATE, optional wake lock,
   backgrounding/blur pause, stale sensor pause, reconnect and UNPAIR.
2. **Real MAME**: launch via `play.sh` manually; verify the QR is visible before
   MAME starts; confirm active only when MAME is frontmost and visible; confirm
   the auto inner 4:3 viewport excludes titlebar/letterbox on this Mac
   (otherwise use `--rect`); check `Tab → Input (this Machine)` bindings and
   resolve SDL conflicts manually; confirm a trigger pulse registers with the
   pedal held DOWN in play, looking down into automatic cover releases the pedal
   and suppresses fire, returning to play presses it DOWN again, and focus loss /
   stale / pause / disconnect release both trigger and pedal with no stuck
   buttons.
3. **Permissions**: Accessibility + Input Monitoring for the terminal app
   running the server; confirm no forced focus and clean releases when switching
   apps.
4. **TLS trust**: verify per-session warning acceptance; test a manually trusted
   `--cert/--key` pair; verify regeneration after an IP address change.
5. **Time Crisis II test profile**: `./run.sh --game timecrs2` (or choose 2 in
   `play.sh`); scan both P1 and P2 QRs on two phones; verify independent
   pairing, game/slot labels and TEST MODE badge, independent playfield
   calibration, labeled P1/P2 dry-run events for aim/fire/auto-cover, isolated
   stale/pause/disconnect, and that no OS input occurs and TC2 is never launched
   in MAME.
6. **Live TC2**: two phones on the dashboard (or Solo with one), real
   calibration against the 4:3 rectangle(s), both-ready gate, one-shot cabinet
   launch, and the file bridge into the TC2 kit.
7. **Limitations**: confirm drift/translation behavior, sleep/wake, browser
   variance and `--rect` behavior below match your setup.

## Known limitations and troubleshooting

- **No translation tracking; gyro drift.** Aim is orientation-only: stepping,
  leaning or moving the phone drifts aim. Re-aim at center with **CENTER** or
  redo **RECALIBRATE**. Calibration is in memory only; reloading the page or
  restarting the server requires recalibrating and rescanning.
- **Posture:** roll invariance assumes the flat, screen-up "remote" posture with
  the top edge (+Y) pointing at the screen. Other postures are not supported.
  Pitch near ±90° (β singularity) is rejected/clamped; standing behind the
  reference view is invalid.
- **Auto-cover boundary:** the calibrated lower edge and hand posture affect the
  hold feel; the enter/exit hysteresis is ~5% of screen height. Side/top exits
  never trigger cover.
- **Viewport / multi-monitor:** titlebar/content detection can vary; fail-closed
  plus `--rect x,y,w,h` is the escape hatch. Map only the actual 4:3 game
  picture, not bezel/letterbox.
- **MAME mapping:** defaults assumed for the stock Homebrew MAME build; if your
  SDL/input config differs, fix it in MAME. The project does not edit MAME
  config.
- **TLS warning:** expected with a self-signed cert; see trust options.
- **Phone/browser support:** real iOS/Android browser behavior varies; iOS
  motion permission requires HTTPS + user tap; wake lock is best-effort and may
  be unsupported. Keep the page in front for the sensor.
- **TC2 test profile:** calibration/test only — no emulator backend, no OS
  injection, no gameplay claim, no MAME launch from `play.sh`. Only TC1 has real
  OS output; TC2 gameplay uses the live file bridge in `tc2-mac`.
- **Mapping accuracy:** the piecewise affine mapper is exact at center and
  corners and within a few percent inside the fan on the calibrated on-axis
  scene; off-axis/angled seating is only approximated, so calibrate from the
  posture/seat you actually play in and expect larger edge error at extreme
  angles/FOV.
- **Symptom: phone shows pairing rejected (4001).** The server restarted (new
  token) or the QR is stale/wrong; rescan the current terminal QR.
- **Symptom: slot busy (4002).** Another phone already owns that slot/controller;
  press UNPAIR there or use the other TC2 slot.
- **Symptom: MAME INACTIVE on the phone.** Bring MAME to the front; ensure a
  visible game window exists and the content rect was detected (try `--rect`).
- **Symptom: no cursor movement / no trigger.** Check MAME is frontmost, the
  page is calibrated and active, macOS Accessibility/Input Monitoring for the
  terminal, and the MAME input bindings. Use `--dry-run` to see whether events
  arrive from the phone.
- **Symptom: QR hidden or terminal covered.** Use `./run.sh` and launch MAME
  separately after pairing, or keep `play.sh`'s windowed MAME; restart and
  rescan if MAME went fullscreen before you paired.

## Files

- `server.py` — aiohttp HTTPS+WSS server: CLI, TLS keypair manager, terminal
  QR/token, protocol/auth/origin/slot handling, dry-run and gated real output,
  viewport/`--rect`, input worker, clean shutdown, TC1/TC2 profiles, live-mode
  server support.
- `static/index.html` — self-contained portrait phone UI (no external
  resources).
- `static/aim.js` — ES module: ray math, calibration validation, piecewise
  affine mapper, DOM-free session state machine, browser bootstrap.
- `dashboard.html` — template for the live-mode loopback calibration dashboard.
- `play-phones.py` — opt-in live two-phone TCII session (dashboard, both-ready
  gate, one-shot launcher, red/blue file bridge, cleanup; never OS input;
  `--mode solo|linked` initial mode, `--public-url` tunnel origin override and
  `--verify-tunnel`).
- `play-ngrok.sh` — opt-in ngrok tunnel supervisor
  (`start [linked|solo]`/`status`/`stop`), loopback phone listener + private
  dashboard, verified safe switch from an idle session.
- `run.sh` — starts the server with the project `.venv` (arguments forwarded
  unchanged to `server.py`).
- `play.sh` — game choice → server + QR → wait for pairing → MAME (Time Crisis
  only; windowed by default; never launches TC2; skips MAME on `--dry-run`).
- `requirements.txt` — pinned Python deps (`aiohttp`, `pynput`, `pyobjc`,
  `segno`).
- `package.json` — minimal ESM marker (`"type":"module"`, `"private":true`, no
  dependencies) so `static/aim.js` imports work on older Node versions too.
- `tests/` — Python `test_*.py` + `support.py` and Node `*.mjs` suites,
  including the headless-Chrome loopback smoke test.
- `certs/phone/` — generated phone `cert.pem`/`key.pem` (created on first run,
  git-ignored). `certs/` itself is ignored and private.
- `.gitignore` — ignores `.venv/`, `certs/`, `calibration.json`,
  `__pycache__/`, generated `docs/aim-preview-*.png`.

Calibration lives per page session and is never written to disk; there is no
`/index.html` route and no manual HIDE control.
