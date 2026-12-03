# SLED OR DEAD! relay server

## What it is
A small program that lets players play together over the internet without opening ports on their
routers. Every game connects to this server. One player "hosts" and gets a 5-letter room code
(for example `KX7QD`); friends type that code to join. The server then passes the game's messages
between the players in the room. It does not look at the game data, saves nothing, and its log holds
only counts (no IP addresses, no names, no chat).

It runs for free on Render (render.com).

## How Render runs it
1. Put this repository on GitHub (the `relay/` folder must be included).
2. Sign in to https://render.com with GitHub (free account; choose the **Free** instance type, which costs nothing).
3. In the Render dashboard choose **New -> Blueprint**, pick this repository, and set the
   **Blueprint Path** to `relay/render.yaml`. Render reads that file and creates one free web service
   called `sled-or-dead-relay` in Frankfurt.
4. Press **Apply**. Render runs `npm ci` (downloads the one library, `ws`) and starts `node server.js`.
5. When it is live, Render shows an address like `https://sled-or-dead-relay.onrender.com`.
   - Check it in a browser: `https://<your-address>/health` should show `{"ok":true,...}`.
   - The game connects to `wss://<your-address>/ws`.
6. Every new commit to the GitHub branch that touches the service redeploys it automatically
   (`autoDeploy: true`). Players in a room during a redeploy are disconnected with "server restart".

## Free-plan limits to know
- 512 MB memory; the relay itself uses far less.
- **Sleeps after 15 minutes without visitors.** The first player afterwards waits about 30-60 seconds
  while it wakes up. The game calls `/health` first to wake it.
- Render gives free services a monthly amount of running hours; one relay that sleeps when unused
  fits in it.

## Built-in limits (protect the free server)
- Rooms: 2 to 8 players; at most 300 rooms at once.
- A room where the host waits alone with no activity for 10 minutes is closed.
- A player who floods messages (over 300 per second or 1 MB per second) is disconnected.
- A single message may be at most 64 KB.
- When the host leaves, the room closes for everyone.

## Run it on your own PC (for testing)
Needs Node.js 20 or newer.
```
cd relay
npm ci
npm start          # listens on port 10000 (or the PORT environment variable)
npm test           # automatic tests
```
Then open http://localhost:10000/health.

The exact message format is in `PROTOCOL.md`.
