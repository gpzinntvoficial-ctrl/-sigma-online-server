# Sigma Online server

Small Node 20 WebSocket relay intended for the existing Sigma protocol, with a `/health` HTTP route and `/ws` WebSocket endpoint. Render terminates public TLS; clients must connect using `wss://.../ws`. The process binds to `0.0.0.0:$PORT`.

## Configuration

Set `SUPABASE_URL=https://poylaxhdefignoouvmgn.supabase.co` and **one** server-side public key variable on Render: `SUPABASE_PUBLISHABLE_KEY` (recommended) or `SUPABASE_ANON_KEY` (legacy). These are public API keys, not service-role keys. Never set a Supabase secret/service-role key here. The server validates each access token by requesting `/auth/v1/user` with the public key and bearer token. If no public key is configured, WSS handshakes close with `AUTH_NOT_CONFIGURED`.

## Wire protocol

After a WebSocket connection, the first UTF-8 text message is `HELLO|1|<Supabase access token>|<nickname>`. A valid session receives `WELCOME|<server-id>` and room/player snapshots. Existing TCP commands are retained as newline-free text WebSocket messages: `MOVE|x|y|z|yaw|state`, `ROOM|name`, `ROOMS`, `EQUIP|Pistol|Rifle|None`, `RELOAD`, `FIRE|target-id`, and `PING`. Movement and combat are validated server-side. A room is capped at 30 connected peers. Duplicate concurrent sessions for one Supabase user are rejected.

## Deploy

Render is already linked to this repository, branch `main`, Dockerfile at `./Dockerfile`, with auto-deploy enabled. Commit/pushes to `main` trigger Render. No paid resources or persistent database are provisioned by this service. `/health` reports process health only; it does not assert database availability.

## Current limits

This initial relay keeps rooms and game state in process memory, so deploys/restarts disconnect players and multiple Render instances would not share state. The current game protocol does not yet implement durable player profiles or match history. Supabase database schema/RLS still needs an authorized migration after MCP database access is available. Bots are not included in this transport commit.

