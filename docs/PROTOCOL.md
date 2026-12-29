# Protocol

Wire protocol (phone ↔ server), dashboard HTTP API, the Time Crisis II bridge
files and the `phone.lua` JVS mapping. Runtime/gating/geometry behaviour is in
[`ARCHITECTURE.md`](ARCHITECTURE.md); the cabinet launchers are in
[`TC2-MAC.md`](TC2-MAC.md).

## Pairing token and URL

- A fresh `secrets.token_urlsafe(32)` (≥256 bits) is generated at every server
  start and never persisted; the TC2 profile generates one distinct token per
  slot (P1, P2).
- The QR and printed link encode `https://<advertised-host>:<port>/#<token>`. The
  fragment is never sent in HTTP requests; the phone reads it once, strips it
  with `history.replaceState`, and sends it only in the first WSS `pair`
  message. `/` HTML, JSON status, access logs (disabled) and error text never
  contain the token.
- The token selects the slot; restarting the server invalidates old links, so a
  stale page is rescanned rather than reloaded.
- In live mode (`play-phones.py`, `announce=False`) tokens appear only in the QR
  SVGs of the keyed loopback dashboard and on the phone after scanning.

## WebSocket protocol

Server → client:

| Message | Shape | When |
| --- | --- | --- |
| `ready` | `{"type":"ready","active":<bool>,"game":"timecris"\|"timecrs2","player":1\|2}` | Exactly once, right after a successful pair (`player` is 1-based) |
| `status` | `{"type":"status","active":<bool>}` | On every change of `active` |

Live mode adds `live:true`, `livePhase` to `ready` and broadcasts
`{"type":"live","phase":...}` on phase change.

Client → server, after `pair`:

| Message | Shape | Meaning |
| --- | --- | --- |
| `aim` | `{"type":"aim","x":<num>,"y":<num>}` | Normalized finite aim, `0..1`, up to 60 Hz; the server keeps only the latest and never queues |
| `fire` | `{"type":"fire","x":<num>,"y":<num>}` | Trigger tap at the freshest mapped position; dropped unless active, fresh, unpaused, not in cover and calibrated |
| `hide` | `{"type":"hide","on":<bool>}` | Logical automatic cover, sent by the phone from orientation: `true` releases the physical pedal and suppresses fire, `false` presses it DOWN in active play. Idempotent |
| `pause` | `{"type":"pause"}` | Release all held inputs, drop pending fire/aim, mark paused, ignore queued clicks |

Live-only messages (ignored/rejected in other modes):

| Message | Shape | Effect |
| --- | --- | --- |
| `calibrated` | `{"type":"calibrated","on":<bool>}` | Marks the slot calibrated/uncalibrated; `false` also resets the ready gate |
| `coin` | `{"type":"coin"}` | Coin pulse for the launched cabinet, via `coin=1` in the bridge file |
| `step` | `{"type":"step","step":0\|1\|2\|3\|4\|null}` | Display-only calibration step for the Mac dashboard; cleared on reset/disconnect/pause, re-synced after reconnect |
| `preview` | `{"type":"preview","x":<num>,"y":<num>}` | Display-only rough aim at ~20 Hz for the dashboard rectangles; validated finite `[0,1]`, stored per socket with a timestamp, dropped after ~400 ms |

- **Close codes:** `4001` for a missing/timeout/non-pair-first/wrong or
  otherwise invalid token, and for an unknown slot token; `4002` when a second
  authenticated controller targets an occupied slot (per slot in TC2).
  Oversized frames close the socket. All failure paths release held inputs and
  leave existing controllers untouched.
- **`active` semantics:** in dry-run/test it is `true` (still released on
  pause/stale/disconnect). With real output it requires the frontmost-MAME gate,
  a usable viewport, not paused and not stale. In live mode `active` means the
  slot is currently being forwarded (launched, paired, calibrated, fresh aim,
  not paused).
- **Stale aim:** ~400 ms without fresh valid aim while paired releases all held
  inputs, drops pending fire and sets `active=false`; the next fresh aim
  resumes. The phone keeps sending a fresh clamped aim heartbeat while in
  automatic cover so the pedal is not released.
- **Validation:** strict — exact keys, finite numbers (bools/strings rejected),
  `0..1` coordinates, bool flags; malformed post-auth messages are ignored
  without crashing and oversized frames close.
- **Heartbeat:** WS ping ~10 s; no pong/activity for ~20–30 s closes the socket
  and releases everything.

## Dashboard HTTP API (live mode)

Loopback-only, ephemeral port, random key; wrong or missing key → 404.

| Route | Behaviour |
| --- | --- |
| `GET /` | Self-contained dashboard HTML; pairing tokens exist only inside QR SVGs |
| `GET /status` (keyed) | Per-slot state, `mode`/`mode_locked`, `step`, `preview: {x,y,approximate,age_ms}\|null`; never contains tokens or the key |
| `POST /api/mode?key=<key>` | JSON `{"mode":"linked"\|"solo"}`; accepted only with a valid key, header `X-TC2-Dashboard: 1`, same-origin (or absent) `Origin`, non-cross-site `Sec-Fetch-Site` and `Content-Type: application/json`. `409` once the mode is latched |
| `GET /api/mode` | Never mutates state (`404` wrong key, `405` otherwise) |

A rejected mode switch (bad body/headers, missing or non-executable launcher)
leaves the current mode unchanged and shows the error on the dashboard.

## Session directory and launcher env contract

`play-phones.py` creates `phone-session-*` directly under the TC2 kit
(`tempfile.mkdtemp(prefix="phone-session-", dir=<kit>)`, mode `0700`) and invokes
the kit launcher with `TC2_PHONE_DIR=<absolute path>` (ambient `TC2_PHONE_SIDE`
removed). Launchers fail closed if `TC2_PHONE_DIR` is not an absolute existing
directory whose basename starts with `phone-session-` and which is a direct
child of the kit root. The session directory is removed after the launcher exits.

## Bridge files (TC2 live)

`<TC2_PHONE_DIR>/red.txt` (RED/P1) and `blue.txt` (BLUE/P2, linked only). One
ASCII line, seven space-separated integers plus newline:

```
seq x y fire cover pedal coin
```

| Field | Meaning |
| --- | --- |
| `seq` | Non-negative integer, strictly advancing at ~60 Hz while fresh |
| `x`, `y` | Normalized `0..10000`, left→right and top→bottom |
| `fire` | `0/1` trigger level (allowed only with `pedal=1` in play) |
| `cover` | `0/1` logical automatic-cover/UI state — diagnostic only, never converted into the pedal |
| `pedal` | `0/1` explicit physical foot-pedal level: `1` = DOWN while actively aiming in play, `0` = UP in automatic look-down cover and in every neutral/idle/waiting/unpaired/calibrating/stale/paused/missing/menu/shutdown state |
| `coin` | `0/1` coin level |

- Published atomically (temp file in the same directory plus `os.replace`).
- Neutral line on stale/unpaired/uncalibrated/paused/disconnected slots:
  `seq 5000 5000 0 0 0 0` with an incrementing `seq`; removed or neutral means
  released.
- No input is written before launch and no shot or coin is ever synthesized;
  coins and fire come from the phone's own COIN/FIRE controls.

## `phone.lua` mapping and staleness

`phone.lua` is a MAME autoboot script loaded per cabinet (`-autoboot_script`),
reading `<TC2_PHONE_DIR>/red.txt` or `blue.txt` per `TC2_PHONE_SIDE` every
frame. It only touches emulated JVS ports — never the OS mouse/keyboard.

| Phone field | MAME port | Range / bit | Polarity |
| --- | --- | --- | --- |
| `x` | `:JVS_SCREEN_POSITION_INPUT_X1` mask `0x0fff` (`IPT_LIGHTGUN_X`) | `[91, 824]`, default `457` | increasing left→right |
| `y` | `:JVS_SCREEN_POSITION_INPUT_Y1` mask `0x0fff` (`IPT_LIGHTGUN_Y`) | `[38, 285]`, default `161` | increasing top→bottom |
| `fire` | `:JVS_PLAYER1` mask `0x0001` (`Gun Trigger`) | `IP_ACTIVE_HIGH` | `1` = held |
| `cover` | not a JVS field | — | never drives the pedal |
| `pedal` | `:JVS_PLAYER1` mask `0x8000` (`Foot Pedal`) | `IP_ACTIVE_HIGH` | `1` = DOWN in play, `0` = UP in cover/safe states |
| `coin` | `:JVS_COIN1` mask `0x01` (`Coin 1`) | `IP_ACTIVE_HIGH` | `1` = held |

- Normalized mapping is integer floor:
  `out = min + floor(value * (max - min) / 10000)`. Endpoints and neutral
  `5000` (→ `457`/`161`) map exactly.
- `JVS_PLAYER1` bit `0x0002` is `User Enter` and is deliberately not used for
  cover. The BLUE cabinet's Link ID bit `0x4000` is preserved; `phone.lua` masks
  only the trigger and pedal bits and read-back ignores unrelated bits.
- Runtime min/max/default are queried from the port and logged in the
  `PHONE_BRIDGE ready` line, falling back to the constants above. Changing the
  ROM/driver port definitions requires updating these values.

Per machine frame (`emu.add_machine_frame_notifier`):

1. the previous frame's expected JVS port state is read back from
   `:JVS_PLAYER1`, `:JVS_COIN1`, `:JVS_SCREEN_POSITION_INPUT_X1/Y1`; any
   mismatch clears all overrides (fail closed) and logs `PHONE_BRIDGE verify_fail`;
2. a missing or malformed file (including the old six-int form) clears all
   overrides immediately;
3. a valid seven-int line with a strictly newer `seq` applies
   `x/y/fire/pedal/coin`;
4. a repeated `seq` holds the current overrides for 25 frames (~0.42 s at
   60 Hz), then clears everything and logs `PHONE_BRIDGE stale`;
5. a backwards `seq` after a clear/replay clears overrides and waits for a
   strictly newer sequence (`PHONE_BRIDGE seq_reset`).

Clearing restores the game defaults: gun centre `457/161`, trigger, pedal and
coin released.

- **Frame timing:** the input-port manager updates once per frame before the Lua
  frame notifier's port read snapshot, so analog lightgun `x/y` changes are
  visible in the same Lua frame while digital trigger/pedal/coin changes become
  visible on the next frame (~16.7 ms at 60 Hz). Read-back therefore verifies the
  previous frame's expected state at the start of the next frame.
- **While MAME's own menu is open** (for example `Tab`), digital inputs are not
  sampled; `phone.lua` releases overrides and waits instead of raising a false
  mismatch.
- **Lua gotcha:** `emu.add_machine_frame_notifier()` returns a subscription
  object that unsubscribes when garbage collected. `phone.lua` keeps it reachable
  as the global `TC2_PHONE_BRIDGE_FRAME`; any other script using this API must
  retain the return value the same way.
