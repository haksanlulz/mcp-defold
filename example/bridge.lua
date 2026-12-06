-- example/bridge.lua — skeleton in-game debug bridge for mcp-defold.
-- Drop into your project (e.g. main/debug/bridge.lua), require it from a
-- script that runs every frame, and fill in the game-specific hooks.
-- Gate it behind a debug flag so it never ships in a release build.
--
-- Protocol: newline-delimited JSON over localhost TCP. See PROTOCOL.md.

local M = {}

local PORT = 17890 -- match your projects.json entry

-- Limits that keep one misbehaving client from stalling the bridge or the game.
local MAX_REQUEST = 1024 * 1024 -- bytes in one request line; past this the client is dropped
local CLIENT_TIMEOUT = 5        -- seconds a client may hold the bridge without completing a request
local SEND_TIMEOUT = 2          -- seconds send_all waits for a client that stopped reading

local server = nil
local client = nil
local client_since = 0
local buf = ""

-- ---- game-specific hooks: fill these in -----------------------------------

-- Compose the current screen as text. This is what the agent "sees".
local function compose_screen()
  -- TODO: build a text frame from your game state, e.g. an ASCII map + HUD.
  return "day 1  hp 10/10\n@ . . .\n. . # ."
end

-- Compact state as a table (serialized to JSON for the client).
local function read_state()
  -- TODO: return the fields an agent needs to reason about your game.
  return { location = "start", hp = 10, flags = {} }
end

-- Inject one input action as pressed + released.
local function inject_input(trigger)
  -- TODO: route to your input handling, e.g. by posting to your controller:
  -- msg.post("/player#controller", "bridge_input", { action = hash(trigger) })
  print("bridge input: " .. trigger)
end

-- Skip the front-end and begin a run. opts is the decoded start request.
local function start_run(opts)
  -- TODO: bypass title/menu screens and start a game with the given options.
  print("bridge start")
end

local function tail_log(n)
  -- TODO: return the last n lines of your mirrored log, if you keep one.
  -- Must be a list of strings: an empty Lua table encodes as a JSON object,
  -- not the array the protocol documents.
  return { "(log tail not wired: fill in tail_log)" }
end

-- ---- protocol plumbing (usually no changes needed) -------------------------

-- Write an entire frame to the (non-blocking) client socket before it closes.
-- On a non-blocking socket, send() can accept only part of the data: it returns
-- the index of the last byte sent, or `nil, "timeout", last_byte_sent` when it
-- would block partway through. Sending once and closing (the old behavior)
-- truncated any frame larger than the OS send buffer. Loop from the byte after
-- the last one sent until the whole frame is out. This runs inside update(),
-- so a client that stops reading must not hold the game here: give up after
-- SEND_TIMEOUT seconds (socket.select with no timeout would wait forever).
local function send_all(sock, data)
  local i, n = 1, #data
  local deadline = socket.gettime() + SEND_TIMEOUT
  while i <= n do
    local last, err, sent = sock:send(data, i)
    if last then
      i = last + 1                 -- success: last = index of last byte sent
    elseif err == "timeout" then
      i = (sent or i - 1) + 1       -- partial write: resume after last byte sent
      local left = deadline - socket.gettime()
      if left <= 0 then return nil, "timeout" end
      socket.select(nil, { sock }, left)  -- wait until writable, don't busy-spin
    else
      return nil, err              -- "closed" or a real error: nothing more to do
    end
  end
  return true
end

local function respond(req)
  if req.cmd == "ping" then
    return { ok = true }
  elseif req.cmd == "screen" then
    return { frame = compose_screen() }
  elseif req.cmd == "state" then
    return read_state()
  elseif req.cmd == "input" then
    -- Optional per-key fields defold_input's stop_on reads (PROTOCOL.md), e.g.
    -- local before = in_combat()  -- read BEFORE the key is applied
    -- inject_input(...)
    -- return { ok = true, in_combat_before = before, in_combat = in_combat() }
    -- in_combat_before lets combat_end fire when the batch's first key ends a
    -- fight that was already under way.
    inject_input(tostring(req.trigger))
    return { ok = true }
  elseif req.cmd == "start" then
    start_run(req)
    return { ok = true }
  elseif req.cmd == "log" then
    return { lines = tail_log(tonumber(req.tail) or 40) }
  elseif req.cmd == "quit" then
    msg.post("@system:", "exit", { code = 0 })
    return { ok = true }
  else
    return { error = "unknown cmd: " .. tostring(req.cmd) }
  end
end

function M.init()
  server = socket.tcp()
  server:setoption("reuseaddr", true)
  assert(server:bind("127.0.0.1", PORT))
  server:listen(1)
  server:settimeout(0) -- non-blocking accept
  print("bridge listening on " .. PORT)
end

local function drop_client()
  client:close()
  client = nil
  buf = ""
end

-- The reply to one request line. Valid JSON that is not an object (null, a
-- number) and an error raised by a game hook both become an error reply, so
-- neither escapes update() with the client left open.
local function reply_to(text)
  local ok, req = pcall(json.decode, text)
  if not ok then return { error = "bad json" } end
  if type(req) ~= "table" then return { error = "bad request: expected a JSON object" } end
  local rok, res = pcall(respond, req)
  if not rok then return { error = "bridge error: " .. tostring(res) } end
  return res
end

-- Call every frame (from a script's update).
function M.update()
  if not server then return end
  if not client then
    client = server:accept()
    if client then
      client:settimeout(0)
      client_since = socket.gettime()
    end
    return
  end
  local line, err, partial = client:receive("*l")
  if partial and #partial > 0 then buf = buf .. partial end
  if line then
    local res = reply_to(buf .. line)
    buf = ""
    send_all(client, json.encode(res) .. "\n")
    drop_client()
  elseif err == "closed" then
    client = nil
    buf = ""
  elseif #buf > MAX_REQUEST or socket.gettime() - client_since > CLIENT_TIMEOUT then
    -- One client at a time: one that never finishes its line must not keep
    -- every other caller out, or grow buf without limit.
    drop_client()
  end
end

return M
