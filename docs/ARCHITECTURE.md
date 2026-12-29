# Architecture

Reference for the controller (`timecris-gyro/`) and how it drives MAME. Wire
messages, HTTP endpoints, the TC2 file bridge and the JVS mapping live in
[`PROTOCOL.md`](PROTOCOL.md); the Time Crisis II cabinet kit and fork build are
in [`TC2-MAC.md`](TC2-MAC.md).

## Components

| Path | Role |
| --- | --- |
| `timecris-gyro/server.py` | aiohttp HTTPS + WSS server on one origin: CLI, TLS keypair manager, terminal QR/token, protocol/auth/origin/slot handling, dry-run and gated real output, viewport/`--rect`, input worker, shutdown, TC1/TC2 profiles |
| `timecris-gyro/static/index.html` | Self-contained portrait phone UI (no external assets, fonts, CDNs or non-local requests) |
| `timecris-gyro/static/aim.js` | ES module: ray math, calibration validation, piecewise-affine mapper, DOM-free session state machine, browser bootstrap |
| `timecris-gyro/play-phones.py`, `dashboard.html` | Opt-in live two-phone Time Crisis II session: loopback keyed calibration dashboard, ready gate, one-shot cabinet launcher, `red.txt`/`blue.txt` bridge writer |
| `timecris-gyro/play-ngrok.sh` | Opt-in ngrok tunnel supervisor for the live session |
| `timecris-gyro/run.sh`, `play.sh` | venv wrapper for the server; game choice → server + QR → pair → MAME (TC1 only) |
| `tc2-mac/` | Time Crisis II arm64 kit: `play-linked.sh`, `play-solo.sh`, `phone.lua`, `arrange-linked-windows.py`, headless tests |

The phone streams orientation as an aim ray (device +Y = natural portrait top
edge). The server maps it onto the inner 4:3 viewport of the frontmost MAME
window, warps the mouse cursor there and synthesizes the trigger and foot
pedal. The server never activates or focuses MAME itself.

## Server runtime

- `run.sh` execs `.venv/bin/python server.py` (Python 3.11, pinned
  `aiohttp`). HTTPS and WSS share one origin.
- No focus API (`NSApplicationActivate*`), no `focus_mame`/`focus_task`, no
  desktop or main-screen rect fallback. Only `/`, `/aim.js` and `/ws` are
  served; access logging is disabled and the pairing token is never logged.
- `--host` default is the auto-detected primary non-loopback LAN IPv4
  (interface/route enumeration only, no packet sends); with no LAN IPv4 the
  server falls back to `127.0.0.1` and warns. `--host 0.0.0.0` binds all
  interfaces and advertises the detected LAN IPv4. When loopback reaches the
  listener, startup also prints a `Local URL`, and that exact origin is added to
  the `/ws` allow-list.
- `--port` defaults to `8443` (`0` picks an ephemeral port for tests).
- `--dry-run` prints timestamped events labeled `P1`/`P2` and performs no OS
  input. `--game timecris|timecrs2` selects the profile; invalid values fail
  closed at startup.
- `--rect x,y,w,h` overrides the inner game viewport in global display
  coordinates (top-left origin, already inside titlebar/letterbox); it must be
  positive, fully inside the MAME window and on a display, and remains gated on
  the frontmost-MAME rule.
- `--cert PATH --key PATH` loads a user-supplied trusted pair as-is (both or
  neither; missing/unreadable/invalid fails closed).
- Startup prints the listening address, game/profile, phone URL, QR block, TLS
  cert path/SAN summary, dry-run/TC2 notice, and — for real output — a
  non-blocking Accessibility / Input Monitoring preflight hint. It never changes
  OS settings or prompts for trust.
- SIGINT/SIGTERM shut down cleanly: release held inputs, stop the watchdog and
  input worker, close sockets; `release_all()` is idempotent and runs on every
  path including `finally`.

## TLS keypair lifecycle

- Generated phone keypair lives in `timecris-gyro/certs/phone/` (dir `0700`,
  `cert.pem` `0644`, `key.pem` `0600`): self-signed EC P-256, 30-day validity,
  `CN=timecris-gyro`, SANs `DNS:localhost`, `IP:127.0.0.1` and the advertised
  host (IP or DNS), created with system `openssl` and written atomically through
  a private temp file.
- **Reuse:** both files exist, the key has no group/other bits, cert and key
  match, the cert is valid with more than ~7 days remaining, and the SAN
  contains the advertised host. Otherwise it is regenerated. Any generation or
  validation failure exits non-zero (fail closed).
- A user-supplied `--cert`/`--key` pair bypasses generation entirely.
- TLS context is `PROTOCOL_TLS_SERVER` with a minimum of TLS 1.2.
- Trust options (the server never installs trust roots or edits the keychain):
  accept the per-session browser warning (iOS Safari *Show Details → Visit this
  website*; Chrome Android *Advanced → Proceed*), supply a pair the phone
  already trusts (local CA / `mkcert`), or manually trust the generated cert
  (which must be repeated because it is short-lived and regenerates on host/IP
  change).
- Tests always use temporary cert directories, never `certs/`.

## Routes, origin and connection lifecycle

- `GET /` serves `static/index.html` (`text/html`, no-store, no token);
  `GET /aim.js` serves `static/aim.js` (`text/javascript`, no-store);
  `GET /ws` upgrades to WebSocket. Every other path returns 404 (no directory
  listing, no `/index.html` route).
- **Origin:** upgrades require the exact expected `Origin`
  (`https://<advertised-host>:<port>`, plus printed loopback origins). Missing or
  mismatched Origin is rejected before upgrade.
- **Auth:** within 5 s of connecting, and before any other message, the client
  sends `{"type":"pair","token":"<token>"}`; comparison uses
  `hmac.compare_digest`. Missing/timeout/non-pair-first/wrong/malformed → close
  `4001`. In the TC2 profile the token selects the P1/P2 slot; a second
  authenticated controller for an occupied slot → close `4002` per slot.
- **Payload bounds:** WS frames are limited to a few KiB; JSON must be an
  object with exact expected keys, finite numbers, `0..1` coordinates and bool
  flags. Oversized frames close and release; malformed post-auth messages are
  ignored without crashing.
- **Heartbeat:** server ping roughly every 10 s; a socket with no pong or valid
  activity for ~20–30 s is closed and all held inputs released. The app-level
  stale-aim watchdog is separate and faster; test timers are injectable.

## Output backend, gating, geometry and timing

- **Dry-run / test** output never imports or constructs the real backend: events
  are printed with per-player labels and no token. In `timecrs2` mode this is
  forced for both slots and a real backend is rejected.
- **Real backend** (Time Crisis only) uses Quartz cursor warp plus synthesized
  mouse buttons on a dedicated input worker off the asyncio event loop. The loop
  only updates latest state and wakes the worker; it never blocks on Quartz or
  sleeps. The worker consumes a small latest-state snapshot, never an unbounded
  queue.
- **Gating (fail closed), checked every ~200 ms and immediately before each
  dispatched action:**
  1. the frontmost application PID equals the PID of the MAME process owning
     the target window;
  2. that PID owns a visible on-screen layer-0 window of reasonable size
     (alpha > 0, not minimized/offscreen, intersecting a display).
  If either fails the gate is inactive, all held inputs are released, and MAME
  is never focused. Returning to MAME re-arms the gate but replays no queued
  input.
- **Viewport:** the server takes the MAME window's content rect (excluding
  titlebar) and fits the largest centered 4:3 rectangle inside it, so letterbox
  and pillarbox are excluded. If the content rect cannot be determined
  reliably, output stays inactive and prints a hint to use `--rect`; it never
  guesses the full window or desktop. Normalized aim maps as
  `px = x0 + x*w`, `py = y0 + y*h`.
- **Trigger:** left button (P1 Button 1) pulsed ~55 ms (at least one 60 Hz MAME
  frame). The cursor position is updated to the fire coordinates immediately
  before button-down; an active pulse is released first; button-up is
  guaranteed on every path. A second fire during a pulse is dropped, not queued.
- **Foot pedal:** middle mouse button (P1 Button 2) is held **DOWN** while
  actively aiming in gated play. Automatic look-down cover **releases** it (UP)
  and suppresses fire. Idle, waiting, unpaired, calibrating, paused, stale,
  gate-lost, disconnected and shutdown states all release it. Release ordering
  is left-up before middle-up. Dry-run prints physical `pedal down` / `pedal up`
  events; the wire protocol keeps `hide` for the logical cover state.
- **MAME bindings to check manually:** `Tab → Input (this Machine)` — Gun
  Trigger = left click, Foot Pedal = middle mouse button, Lightgun X/Y = mouse
  X/Y. Conflicts are fixed in MAME's own Input menu; the kit never edits MAME
  config.

## Phone UI and session state machine

- Portrait-first, self-contained, safe-area aware, `touch-action: none` on the
  controls, large touch targets. Only `/` and `/aim.js` load.
- **Pairing:** the token is read once from `location.hash` and stripped with
  `history.replaceState`; the page connects with the exact origin, sends `pair`
  first, handles `ready`/`status`, and maps close codes 4001/4002 to actionable
  messages. No token in the URL hash means the "scan QR from Mac" screen and no
  connection.
- **Motion permission:** tappable gate calling
  `DeviceOrientationEvent.requestPermission()` when present, else attaching
  listeners; troubleshooting for insecure context, denied permission, missing
  `DeviceOrientationEvent`, stale/missing sensor and unsupported browsers. No
  motion output before permission and calibration. Wake lock is requested
  best-effort on tap/visibility and failures are ignored.
- **Posture:** flat, screen up like a remote, natural portrait top edge (+Y)
  toward the screen; roll does not affect aim.
- **5-point calibration (in memory only):** RECALIBRATE repurposes the FIRE pad
  as CAPTURE (no fire) and captures **center → TL → TR → BR → BL**. Captures use
  recent stable samples (age ≤ ~200 ms, short stability window); a missing,
  stale or moving sensor shows *hold steady* and the capture is rejected. No
  aim/fire/hide output while calibrating, and calibration is unavailable during
  active play.
- **CENTER** re-aims the current reference: the orientation aimed at now becomes
  image center, angular scale is unchanged, no fire. Available only when
  calibrated and not calibrating.
- **FIRE** is a single primary-pointer `pointerdown` tap carrying the freshest
  mapped aim. It never auto-repeats or queues, and is disabled unless paired,
  server active, calibrated, sensor fresh, page visible/focused, not paused and
  not in automatic cover.
- **Automatic cover (no HIDE control):** derived from the raw, pre-clamp aim.
  Pointing past the calibrated **lower** edge (~5% of screen height below the
  bottom, with hysteresis) sends `hide on`: the passive **COVER / RELOADING**
  banner appears, FIRE is blocked, the pedal releases (UP), and the phone keeps
  sending a fresh clamped aim heartbeat so the session does not go stale.
  Returning to the bottom edge sends `hide off`, pressing the pedal DOWN again.
  Left/right/top exits alone never trigger cover. Auto-cover resets safely
  (`hide off` when connected) on sensor stale, pause, disconnect, focus/gate
  loss and recalibration, and resyncs on fresh valid input. No auto-cover before
  a valid calibration or while calibrating.
- **UNPAIR** sends `pause` and `hide off` if needed, closes the socket, and
  drops token, calibration, listeners and sensor state, returning to the pairing
  screen and freeing the slot.
- **Pause on hidden/blur/stale:** hiding the page, window blur or ~400 ms
  without fresh sensor sends `pause`, forces cover off, releases pedal and
  trigger, stops sending aim and ignores taps; no click is queued. On return
  with a fresh sensor the phone resumes and re-evaluates auto-cover; the server
  re-arms only on fresh aim.
- **Reconnect:** automatic with bounded backoff/jitter while a token is present
  and UNPAIR was not pressed; held/queued input is cleared and nothing is
  replayed. Server restart invalidates old tokens.

## Orientation math

- W3C `DeviceOrientationEvent` angles in degrees converted to radians; null or
  non-finite values rejected. Only relative orientation is used (no compass
  heading).
- With `R = Rz(alpha) · Rx(beta) · Ry(gamma)` applied to device `(0,1,0)` the
  aim ray is `r = (-sin α cos β, cos α cos β, sin β)`. `gamma` (roll) cancels,
  so aim is roll-invariant. Yaw `= atan2(-r_x, r_y)`, pitch `= asin(clamp(r_z))`;
  relative yaw wraps to `(-π, π]`. Unit vectors avoid singular resets and handle
  the 0°/360° wraparound. Beta near ±90° is a documented singularity; samples
  behind the camera (`r · f ≤ small epsilon`) are rejected.
- **Tangent-plane projection:** the measured center ray `f` defines an
  orthonormal tangent basis `(e1, e2)`; any ray projects to
  `t = (r·e1 / r·f, r·e2 / r·f)` (gnomonic). `r·f ≤ 0` clamps to an edge.
- **Calibration records:** the center tap sets `f`; the corner taps store the
  four absolute corner rays in the page session. Center maps to image
  `(0.5, 0.5)` and the corner rays to exact corners.
- **Recenter (CENTER):** `f` becomes the current stable ray and the stored
  corners are re-projected into the new reference; the tangent origin still maps
  to `(0.5, 0.5)` and the angular scale is unchanged.
- **Mapping:** piecewise-affine fan over triangles
  `(origin, t_i, t_{i+1})` with image vertices
  `((0.5,0.5), img_i, img_{i+1})` for `(TL,TR) → (TR,BR) → (BR,BL) → (BL,TL)`,
  inverted with barycentric coordinates. Exact center and corner rays hit exact
  image points; points outside the corner fan clamp to the nearest fan
  edge/vertex in tangent space, then the output clamps to `[0,1]`.
- **Auto-cover detection** uses the raw unclamped projection plus the sample
  pitch against the interpolated lower edge (bottom boundary BL→BR) for steep
  downward tilts. Enter at ~5% of screen height below the bottom edge
  (`v_raw >= 1.0 + 0.05` or pitch equivalently below), exit at the bottom edge
  (`v_raw <= 1.0`); the hysteresis band prevents boundary chatter.
- No heading, reference or calibration is persisted between page loads.

## Calibration validation

Validated before aim is armed; an invalid calibration never arms aim and keeps
the UI in calibration with the reason shown:

- enforced tap order center → TL → TR → BR → BL (out-of-order or missing taps
  rejected);
- sample freshness and stability per capture;
- non-degenerate triangles (signed area above a small epsilon, no coincident or
  duplicate points);
- angular spans above a minimum and below a sane maximum (no near-zero edge);
- consistent geometry: all four signed triangle areas share one sign (convex,
  non-folded fan, no swapped corners), center inside the corner polygon,
  opposite corners distinct.

## Live two-phone Time Crisis II session

`play-phones.py` is an opt-in orchestrator on top of the same two-slot server
machinery; the wire and HTTP details are in [`PROTOCOL.md`](PROTOCOL.md).

- It creates a private `phone-session-*` directory under the TC2 kit
  (`0700`, direct child), starts the HTTPS/WSS server with pairing tokens
  absent from stdout, and serves a loopback-only, random-keyed calibration
  dashboard on an ephemeral port (wrong/missing key → 404). The dashboard HTML
  carries pairing tokens only inside the QR SVGs; status JSON never contains
  them.
- **Mode:** the dashboard defaults to **Linked** (RED P1 + BLUE P2, two
  cabinets, `play-linked.sh`) and can switch to **Solo** (one RED P1 slot, one
  QR, one centered 4:3 rectangle, `play-solo.sh`) before pairing via the keyed
  `POST /api/mode`. The mode latches once any phone pairs or the game launches.
  A mode switch requires the selected launcher to exist and be executable,
  clears any pending gate timer and regenerates the QR/layout. In Solo the BLUE
  token is rejected and only `red.txt` is published.
- **Gate:** every required slot must be currently paired, explicitly
  calibrated (`calibrated:true`) and sending fresh aim simultaneously for
  ≥0.5 s (`--gate-seconds`); any stale/pause/disconnect/calibration reset
  resets the timer. When satisfied the launcher runs once, asynchronously, with
  `TC2_PHONE_DIR=<session dir>` (no tokens in env, ambient `TC2_PHONE_SIDE`
  removed). No pre-launch input is queued and no bridge files are written before
  launch.
- **Bridge publishing:** after launch, each slot publishes to its bridge file
  every ~1/60 s (see [`PROTOCOL.md`](PROTOCOL.md)); stale, unpaired,
  uncalibrated, paused or disconnected slots publish a neutral line with the
  pedal UP. Reconnects resume once the phone re-emits `calibrated` and fresh
  aim; the other slot is unaffected.
- **Phone UI in live mode:** shows LIVE LINK (not TEST MODE), game/slot,
  calibrated and link status; during calibration a focus view dominates with the
  asked direction and arrow, `STEP n OF 5`, player context, a 4:3 diagram with
  one bright ring on the requested point, a short cue and a large fixed CAPTURE
  button. After launch only FIRE plus the separate COIN button remain active;
  CENTER/RECALIBRATE/UNPAIR are hidden. Requested-step and rough-preview
  messages are display-only and never affect readiness, gate, launch or bridge
  output.
- **Dashboard presentation:** self-contained portal (`dashboard.html`, no
  external assets), fixed reserved geometry so ~20 Hz status updates do not
  reflow the page, non-overlapping keyed polling with a watchdog, tab-hidden
  pause, a `Solo | Linked` segmented control with a Locked state, a single phase
  cue with a real ready count and gate progress, one **How to play** disclosure,
  per-player state chips and instructions, segno QR codes kept visible for
  rescanning, and 4:3 fields with ring targets on the true center and corners.
  Copy is generated from the active `public_origin`: LAN copy says same Wi-Fi and
  mentions the local certificate warning conditionally, tunnel copy says public
  link and tap **Visit Site** once.
- **Shutdown:** closing the game window(s) normally lets MAME save cfg/NVRAM;
  `play-phones.py` then stops the server and dashboard and removes only its own
  session directory. Ctrl+C terminates only its own launcher child, stops the
  server and cleans the directory.

## Permissions

- **macOS** — real output (Time Crisis, not `--dry-run`/TC2/live) reads window and
  foreground info and posts synthesized mouse events. Grant the app launching the
  server (Terminal, iTerm, IDE terminal…) both **Accessibility** and **Input
  Monitoring** in *System Settings → Privacy & Security*, then restart it.
- **Window placement** (`arrange-linked-windows.py`) needs Accessibility for the
  launching app; without it the helper prints guidance and leaves windows
  centred.
- **MAME must be frontmost**; the server never focuses it and drops `active`
  when another app is frontmost.
- **Phone motion** requires an HTTPS secure origin and a user tap.
