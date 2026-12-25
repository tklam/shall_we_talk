# Shall We Talk

One page: press the button (or Space) to talk and again to stop. Everyone else on the page hears you live.
The microphone stays on if you switch tabs; the tab title shows when you are live.
Next to it is a shared board for drawing and text.
Audio goes through a [LiveKit](https://livekit.io) media server, which forwards each speaker to all listeners.

## Run locally

    cp .env.example .env     # then set PAGE_PASSWORD, and LIVEKIT_API_SECRET (openssl rand -hex 32)
    npm install
    npm run media            # starts LiveKit in Docker, see below
    npm start                # http://localhost:3000

Open the page in two tabs or browsers and use headphones to avoid feedback.

## Set up LiveKit in Docker

LiveKit is the media server that forwards voice and board data. It must be running before anyone can join a room.

1. Install [Docker Engine](https://docs.docker.com/engine/install/) with the Compose plugin. Check with `docker compose version`.
2. Create `.env` as shown above. Docker Compose reads `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` from it,
   so LiveKit and the web app always share the same key.
3. Start it. The first run downloads the image:

       docker compose up -d      # same as: npm run media

4. Check that it works:

       curl http://localhost:7880      # prints OK
       docker compose logs livekit     # look here if it does not

LiveKit uses these ports, which must be free on the machine:

| Port | Used for |
|---|---|
| 7880/tcp | Joining rooms (WebSocket) |
| 7882/udp | Voice and board data |
| 7881/tcp | Fallback when a network blocks UDP |

Everyday commands:

    docker compose ps                        # is it running?
    docker compose logs -f livekit           # follow the log
    docker compose up -d --force-recreate    # apply changes to .env or livekit.yaml (ends calls in progress)
    docker compose down                      # stop and remove it

- It restarts by itself after a crash, and after a reboot if Docker starts at boot (`sudo systemctl enable docker`).
- After changing the LiveKit key or secret, restart the web app as well.
- To upgrade, change the version in `docker-compose.yml` and run `docker compose up -d`.
- The setup uses Docker's host networking, which works directly on Linux. Docker Desktop on Mac and Windows
  needs host networking turned on in its settings; that is untested here.

## Password

The page needs the password in `PAGE_PASSWORD` (`.env`, at least 12 characters). It is shared by everyone.
People stay logged in for 7 days. Changing it and restarting logs everyone out, but does not end calls in progress.
After 10 wrong attempts an address is blocked for 15 minutes.
The password controls who can use the site. Who can join a room is still decided by its invite link.

## Private rooms

- Opening the page without an invite creates a new room. "Copy invite link" gives the link to share.
- The link contains a secret after the `#`. Browsers do not send that part to the server.
- Voice and the board are end-to-end encrypted with a key derived from that secret, so the server cannot read them.
- The server still sees names, IP addresses, room ids, and who talks when.
- Anyone with the link can join, and it cannot be revoked. If it leaks, create a new room.
- You have to trust whoever hosts the page: a modified page could steal the secret.

## The board

- Text tool: click an empty spot to add text, click text to edit it, drag it to move it. Ctrl+Enter or a click elsewhere saves, Esc cancels.
- Eraser removes whole strokes or text. Anyone can erase anything. Clear empties the current page for everyone.
- Add page creates a page for everyone. Each person chooses which page they are looking at.
- The board is kept only in participants' browsers. When the last person leaves, it is gone.

## Put it online

Browsers only allow the microphone on `localhost` or `https://`, so you need:

- A server with a public IP, and two domain names, e.g. `talk.example.com` and `media.example.com`.
- An HTTPS reverse proxy (e.g. Caddy): `talk` to port 3000, `media` to port 7880 (WebSocket).
- `LIVEKIT_URL=wss://media.example.com` in `.env`.
- `use_external_ip: true` in `livekit.yaml` if the server is behind NAT, as most cloud servers are.
- Firewall: open 443/tcp, 7881/tcp and 7882/udp. Keep 3000 and 7880 closed to the public.
- TURN over TLS (see the LiveKit docs) if users are on strict corporate networks.

Run the reverse proxy on the same machine, so the limit on wrong passwords sees real client addresses.
# shall_we_talk
