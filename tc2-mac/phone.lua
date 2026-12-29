-- Time Crisis II phone input bridge (opt-in MAME autoboot script).
--
-- Loaded by play-linked.sh only when TC2_PHONE_DIR is set. Each cabinet reads
-- its own private bridge file, selected by TC2_PHONE_SIDE:
--   red  -> <TC2_PHONE_DIR>/red.txt   (P1, LEFT/RED cabinet)
--   blue -> <TC2_PHONE_DIR>/blue.txt  (P2, RIGHT/BLUE cabinet)
--
-- File contract (one ASCII line, atomically published by the phone bridge):
--   seq x y fire cover pedal coin
--     seq    non-negative integer, strictly advancing while fresh (~60 Hz)
--     x,y    normalized 0..10000, left->right / top->bottom
--     fire   0/1 held level  -> JVS Gun Trigger   (JVS_PLAYER1 bit 0x0001)
--     cover  0/1 logical automatic-cover/UI state (diagnostic; NOT the pedal)
--     pedal  0/1 held level  -> JVS Foot Pedal    (JVS_PLAYER1 bit 0x8000)
--            1 = pedal DOWN/pressed (active aiming in play, trigger allowed)
--            0 = pedal UP/released (automatic cover/look-down, and all neutral
--                / idle / stale / paused / missing / menu / shutdown states)
--     coin   0/1 held level  -> JVS Coin 1        (JVS_COIN1   bit 0x01)
--
-- The explicit `pedal` field is authoritative. `cover` is never inverted or
-- converted into the pedal here, so an old 6-field file, a zero/neutral line,
-- or any malformed/missing input leaves the pedal safely released.
--
-- This script only sets MAME's emulated I/O port fields; it never touches the
-- host mouse/keyboard. It never synthesizes coins or shots on its own.
-- Missing/malformed input clears overrides immediately; a file whose seq has
-- stopped advancing for 25 frames (~0.4 s at 60 Hz) also clears overrides.
-- The port values are read back every frame and mismatches fail closed.

local DIR = os.getenv("TC2_PHONE_DIR")
local SIDE = os.getenv("TC2_PHONE_SIDE")

if not DIR or DIR == "" then
    print("PHONE_BRIDGE disabled: TC2_PHONE_DIR not set")
    return
end
if SIDE ~= "red" and SIDE ~= "blue" then
    print("PHONE_BRIDGE disabled: TC2_PHONE_SIDE must be red or blue")
    return
end

local PATH = DIR .. "/" .. SIDE .. ".txt"

-- Verified from src/src/mame/namco/namcos23.cpp timecrs2 input ports:
--   JVS_SCREEN_POSITION_INPUT_X1: PORT_BIT(0xfff, 91+733/2, IPT_LIGHTGUN_X)
--      PORT_CROSSHAIR(X, 1.0, 0.0, 0) PORT_MINMAX(91, 91+733)
--   JVS_SCREEN_POSITION_INPUT_Y1: PORT_BIT(0xfff, 38+247/2, IPT_LIGHTGUN_Y)
--      PORT_CROSSHAIR(Y, 1.0, 0.0, 0) PORT_MINMAX(38, 38+247)
--   JVS_PLAYER1: 0x0001 Gun Trigger (IP_ACTIVE_HIGH), 0x0002 User Enter,
--                0x8000 Foot Pedal (IP_ACTIVE_HIGH)
--   JVS_COIN1:   0x01 Coin 1 (IP_ACTIVE_HIGH)
local X_MIN, X_MAX = 91, 824
local Y_MIN, Y_MAX = 38, 285
local X_DEFAULT, Y_DEFAULT = 457, 161
local STALE_FRAMES = 25

local m = manager.machine
local m_ui = m.ui
local p1_port = m.ioport.ports[":JVS_PLAYER1"]
local coin_port = m.ioport.ports[":JVS_COIN1"]
local gx_port = m.ioport.ports[":JVS_SCREEN_POSITION_INPUT_X1"]
local gy_port = m.ioport.ports[":JVS_SCREEN_POSITION_INPUT_Y1"]

local trigger_f = p1_port and p1_port:field(0x0001) or nil
local pedal_f   = p1_port and p1_port:field(0x8000) or nil
local coin_f    = coin_port and coin_port:field(0x01) or nil
local gx_f      = gx_port and gx_port:field(0x0fff) or nil
local gy_f      = gy_port and gy_port:field(0x0fff) or nil

if not (trigger_f and pedal_f and coin_f and gx_f and gy_f) then
    print("PHONE_BRIDGE disabled: required JVS input fields not found")
    return
end

-- Keep the runtime field metadata aligned with the constants above.
local function field_num(v, fallback)
    if type(v) == "number" then return v end
    return fallback
end
local xmin = field_num(gx_f.minvalue, X_MIN)
local xmax = field_num(gx_f.maxvalue, X_MAX)
local ymin = field_num(gy_f.minvalue, Y_MIN)
local ymax = field_num(gy_f.maxvalue, Y_MAX)

print(string.format("PHONE_BRIDGE ready side=%s file=%s x=[%d,%d] y=[%d,%d]",
    SIDE, PATH, xmin, xmax, ymin, ymax))

local function map_norm(v, lo, hi)
    -- 0 -> lo, 10000 -> hi, 5000 -> the game's default centre (integer floor).
    return lo + math.floor(v * (hi - lo) / 10000)
end

local function apply_values(x, y, fire, pedal, coin)
    gx_f:set_value(x)
    gy_f:set_value(y)
    if fire == 1 then trigger_f:set_value(1) else trigger_f:clear_value() end
    if pedal == 1 then pedal_f:set_value(1) else pedal_f:clear_value() end
    if coin == 1 then coin_f:set_value(1) else coin_f:clear_value() end
end

local function clear_values()
    gx_f:clear_value()
    gy_f:clear_value()
    trigger_f:clear_value()
    pedal_f:clear_value()
    coin_f:clear_value()
end

-- Expected port state from the previous frame; verified at the start of the
-- next frame (digital fields enter ioport digital state on the next frame).
local expected = {
    x = field_num(gx_f.defvalue, X_DEFAULT),
    y = field_num(gy_f.defvalue, Y_DEFAULT),
    fire = 0, pedal = 0, coin = 0,
}
local function reset_expected()
    expected.x = field_num(gx_f.defvalue, X_DEFAULT)
    expected.y = field_num(gy_f.defvalue, Y_DEFAULT)
    expected.fire = 0
    expected.pedal = 0
    expected.coin = 0
end

local last_seq = nil
local stale_count = 0
local last_state = nil

local function log_state(state, detail)
    -- Log only state transitions, not every 60 Hz heartbeat.
    if state ~= last_state then
        last_state = state
        local line = state
        if detail and detail ~= "" then line = state .. " " .. detail end
        print("PHONE_BRIDGE " .. line)
    end
end

local function clear_state(state, detail)
    clear_values()
    reset_expected()
    log_state(state or "cleared", detail)
end

local function verify_expected()
    local p1 = p1_port:read()
    local coin = coin_port:read()
    local gx = gx_port:read() & 0x0fff
    local gy = gy_port:read() & 0x0fff
    local fire = (p1 & 0x0001) ~= 0 and 1 or 0
    local pedal = (p1 & 0x8000) ~= 0 and 1 or 0
    local coin_on = (coin & 0x01) ~= 0 and 1 or 0
    if gx ~= expected.x or gy ~= expected.y or fire ~= expected.fire
            or pedal ~= expected.pedal or coin_on ~= expected.coin then
        local detail = string.format(
            "expected x=%d y=%d fire=%d pedal=%d coin=%d read x=%d y=%d fire=%d pedal=%d coin=%d",
            expected.x, expected.y, expected.fire, expected.pedal, expected.coin,
            gx, gy, fire, pedal, coin_on)
        clear_values()
        reset_expected()
        log_state("verify_fail", detail)
        return false
    end
    return true
end

local function parse_file()
    local f = io.open(PATH, "r")
    if not f then return nil, "missing" end
    local content = f:read("*a")
    f:close()
    if not content or #content == 0 or #content > 128 then
        return nil, "malformed"
    end
    local line = content:gsub("[\r\n]+$", "")
    if line:find("[\r\n]") then return nil, "malformed" end
    local seq, x, y, fire, cover, pedal, coin =
        line:match("^(%d+)%s+(%d+)%s+(%d+)%s+(%d+)%s+(%d+)%s+(%d+)%s+(%d+)%s*$")
    if not seq then return nil, "malformed" end
    seq = tonumber(seq)
    x = tonumber(x); y = tonumber(y)
    fire = tonumber(fire); cover = tonumber(cover)
    pedal = tonumber(pedal); coin = tonumber(coin)
    if not (seq and x and y and fire and cover and pedal and coin) then
        return nil, "malformed"
    end
    if seq > 9007199254740991 or x < 0 or x > 10000 or y < 0 or y > 10000
            or (fire ~= 0 and fire ~= 1)
            or (cover ~= 0 and cover ~= 1)
            or (pedal ~= 0 and pedal ~= 1)
            or (coin ~= 0 and coin ~= 1) then
        return nil, "malformed"
    end
    return {
        seq = seq, x = x, y = y,
        fire = fire, cover = cover, pedal = pedal, coin = coin,
    }
end

-- Keep the subscription object reachable: MAME's add_machine_frame_notifier
-- returns a subscription that auto-unsubscribes when garbage collected.
TC2_PHONE_BRIDGE_FRAME = emu.add_machine_frame_notifier(function()
    -- While MAME's own menu (e.g. Tab) is open, digital inputs are not
    -- sampled by the input port manager; release and wait for menu close.
    if m_ui and m_ui.menu_active then
        clear_state("menu")
        return
    end

    -- Check the JVS input ports still hold the state we applied last frame.
    verify_expected()

    local rec, err = parse_file()
    if not rec then
        clear_state(err)
        return
    end

    if last_seq ~= nil and rec.seq == last_seq then
        stale_count = stale_count + 1
        if stale_count >= STALE_FRAMES then
            clear_state("stale", string.format("seq=%d frames=%d", rec.seq, stale_count))
        end
        return
    end

    if last_seq ~= nil and rec.seq < last_seq then
        -- Sequence went backwards (replay or restarted writer): release and
        -- wait for a strictly newer sequence value before resuming.
        last_seq = rec.seq
        stale_count = 0
        clear_state("seq_reset", string.format("seq=%d", rec.seq))
        return
    end

    last_seq = rec.seq
    stale_count = 0
    local gx = map_norm(rec.x, xmin, xmax)
    local gy = map_norm(rec.y, ymin, ymax)
    apply_values(gx, gy, rec.fire, rec.pedal, rec.coin)
    expected.x = gx
    expected.y = gy
    expected.fire = rec.fire
    expected.pedal = rec.pedal
    expected.coin = rec.coin
    log_state("active", string.format(
        "side=%s seq=%d x=%d y=%d fire=%d cover=%d pedal=%d coin=%d",
        SIDE, rec.seq, gx, gy, rec.fire, rec.cover, rec.pedal, rec.coin))
end)
