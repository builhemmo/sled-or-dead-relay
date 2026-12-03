# SLED OR DEAD! relay protocol, version 1

Transport: one WebSocket per game client, path `/ws`. Text frames = JSON control messages; binary frames = game data.

## Control (JSON, field "t")
- client -> server `{"t":"host","v":1,"max":N}` (N = 2..8 players incl. host) -> server -> client `{"t":"hosted","code":"KX7QD","id":1}`. Codes: 5 chars from "ABCDEFGHJKMNPQRSTUVWXYZ23456789" (no 0/O/1/I/L), unique among live rooms.
- client -> server `{"t":"join","v":1,"code":"KX7QD"}` (case-insensitive) -> server -> joiner `{"t":"joined","id":k,"code":"KX7QD"}` (k = 2,3,... never reused within a room) and server -> every other member `{"t":"peer_join","id":k}`; the joiner also receives `{"t":"peer_join","id":m}` for every member already present (so it knows the host 1 and the others).
- errors: server -> client `{"t":"error","reason":"no_room"|"full"|"version"|"bad_request"|"rate"|"server_full"|"closed"}` then close (code 4000+).
- a member leaves / disconnects -> server -> remaining members `{"t":"peer_leave","id":k}`. If the HOST (id 1) leaves, every member gets `{"t":"closed","reason":"host_left"}` and is disconnected; the room is deleted.
- keepalive: client may send `{"t":"ping"}` -> `{"t":"pong"}`; the server also uses WebSocket ping/pong every 20 s and terminates dead sockets (no pong in 45 s).

## Data (binary)
client -> server: [int32 little-endian target][uint8 channel][payload...]. target 0 = every other member; target > 0 = that member; target < 0 = everyone except -target (and except the sender). server -> client: [int32 LE from][uint8 channel][payload...]. The server never inspects the payload. Data before host/join is refused (bad_request + close).

## Limits (constants at the top of server.js, documented)
max frame 65536 bytes (control 1024); per-socket rate token bucket (e.g. 300 frames/s, burst 600) and bytes/s cap (e.g. 1 MB/s) -> `rate` error + close on abuse; max 8 members per room; max 300 live rooms -> `server_full`; a room with only the host and no traffic for 10 min is closed; max 4 host/join attempts per socket; unknown "t" -> bad_request.

## HTTP
GET `/health` -> 200 JSON {"ok":true,"rooms":n,"version":"1"} (Render health check and the game's wake-up call); GET `/` -> short plain text; everything else 404. Listen on process.env.PORT (Render sets it), host 0.0.0.0. Graceful shutdown on SIGTERM (close sockets with "closed"/"server_restart").

## Privacy/safety
log only counts and events (no IPs, no payloads); no persistence.

---

## Implementation details (server.js, protocol version 1)
These fill in points the spec above leaves open. They do not change any message.

- WebSocket close codes after an error: `bad_request` 4000, `version` 4001, `no_room` 4002, `full` 4003,
  `rate` 4004, `server_full` 4005, `closed` 4006. Members of a closed room (`host_left`, `idle`,
  `server_restart`) are closed with 4006. A receiver that falls more than 4 MB behind is closed with 1013.
- `{"t":"closed","reason":...}` reasons: `host_left`, `idle` (host-only room without traffic for 10 min),
  `server_restart` (SIGTERM / redeploy).
- `v` must be exactly the number 1, otherwise `version`. `max` must be an integer 2..8, otherwise `bad_request`.
- A second `host` / `join` on a socket that is already in a room -> `bad_request`. More than 4 host/join
  attempts on one socket -> `rate`.
- Binary target > 0 that is not a member (or is the sender) is dropped silently; the sender stays connected.
- Binary frames shorter than 5 bytes or longer than 65536 bytes (header included) -> `bad_request`.
  Frames above 262144 bytes are cut off by the WebSocket library itself (close 1009, no JSON error).
- Control text that is not a JSON object with a string `t`, or longer than 1024 bytes -> `bad_request`.
- Rate limits count every frame (control and data): 300 frames/s refill with a bucket of 600, and
  1 MB/s refill with a bucket of 2 MB.
- "Traffic" for the idle rule = any control or data frame from any member of the room, or a join/leave.
- A socket that has not hosted or joined within 60 s gets `bad_request` and is closed.
- More than 2400 open sockets -> `server_full` on connect.
- Joiner message order: `joined`, then `peer_join` for each present member in ascending id order; the
  others get `peer_join` for the new id after that.
- Every limit can be overridden with an environment variable (`RELAY_MAX_ROOMS`, `RELAY_IDLE_ROOM_MS`,
  `RELAY_RATE_FRAMES`, ... see `defaults()` in server.js); the tests use this for short timeouts.
