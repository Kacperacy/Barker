# Kick realtime chat socket

Kick retired the Pusher app its chat used (`wss://ws-us2.pusher.com/app/32cbd69e4b950bf97679`
now closes with `4001 App key not in this cluster` on every cluster) and moved chat to a
[Centrifugo](https://centrifugal.dev) server. This is what its web client does, observed on
2026-12-14 in an anonymous browser session and reproduced from Bun with no cookies. It is
undocumented and may change.

## Bootstrap (HTTPS, anonymous)

The site picks the provider and gets a connection token from `web.kick.com/api`. No cookie,
`Authorization`, `Origin` or bot-protection header is needed; a plain `User-Agent` and JSON
bodies are enough.

`client_id` is any UUID the client makes up; the site generates one per tab.

### `POST https://web.kick.com/api/v1/realtime/connection`

```json
{ "client": { "id": "<uuid>", "type": "web" },
  "capabilities": { "accepted_providers": [{ "provider": "pusher" }, { "provider": "centrifugo" }] } }
```

```json
{ "data": { "mode": "websocket",
            "connections": [{ "provider": "centrifugo",
                              "credentials": { "url": "wss://realtime.us-east-1.platform.kick.com/connection/websocket" } }] },
  "message": "success" }
```

`POST /v1/realtime/channels/<channel id>/chat/connection` (same body, the *channel* id, not the
chatroom id) answers the same today. The site takes the first connection whose provider it
supports; a `pusher` entry would carry `credentials.app_key` and `credentials.cluster` instead.

### `POST https://web.kick.com/api/v1/realtime/auth/connection`

```json
{ "client_id": "<uuid>" }
```

```json
{ "data": { "token": "<JWT>" }, "message": "success" }
```

The token is an anonymous JWT (claims `sub`, `iat`, `exp`) valid for 45 minutes. A logged-in
session gets its token the same way; private channels (`private-<user id>`) additionally use
`POST /v1/realtime/auth/channel {"channel": …}`, which Barker does not need. The site treats
HTTP 400 on the connection token and 401/403/404 on a channel token as "denied".

## WebSocket

`wss://realtime.us-east-1.platform.kick.com/connection/websocket` — Centrifugo `6.9.7 PRO`,
JSON client protocol (the one `centrifuge-js` speaks). Request headers are a standard
WebSocket upgrade; the server accepts a connection without `Origin`. Several commands or replies
may share one frame, separated by `\n`.

Client → server, right after open:

```json
{"id":1,"connect":{"token":"<JWT>","name":"js"}}
```

Server:

```json
{"id":1,"connect":{"client":"<uuid>","version":"6.9.7 PRO","expires":true,"ttl":2699,"ping":25,"pong":true}}
```

Subscribe to a public channel — no channel token:

```json
{"id":2,"subscribe":{"channel":"chatrooms.<chatroom id>.v2"}}
```

```json
{"id":2,"subscribe":{}}
```

The site subscribes to `chatrooms.<id>.v2` (chat messages, deletions, bans, unbans, subs,
clears), `chatroom_<id>` (gifted subs, reward redemptions), `chatrooms.<id>` (hosts) and
`channel_<channel id>` — the same names it used on Pusher. A failed command would answer
`{"id":n,"error":{"code":…,"message":"…"}}`.

**Ping.** Every 25 s (`ping`) the server sends an empty frame `{}`; with `pong: true` the client
must answer `{}`. Observed: pings at +14 s, then every 25 s.

**Token expiry.** `expires: true, ttl: 2699` means the connection token must be refreshed before
the TTL runs out with `{"id":n,"refresh":{"token":"<new JWT>"}}`; otherwise the server
disconnects (Centrifugo code 3005, "token expired", reconnectable).

**Publications.**

```json
{"push":{"channel":"chatrooms.<id>.v2","pub":{
  "data":{"event":"App\\Events\\ChatMessageEvent","data":"{\"id\":\"<uuid>\",\"chatroom_id\":<id>,\"content\":\"…\",\"type\":\"message\",\"created_at\":\"2026-12-14T21:36:18+00:00\",\"sender\":{\"id\":<user id>,\"username\":\"User_A\",\"slug\":\"user-a\",\"identity\":{…}},\"metadata\":{\"message_ref\":\"…\"}}"},
  "tags":{"event":"App\\Events\\ChatMessageEvent"}}}}
```

```json
{"push":{"channel":"chatrooms.<id>.v2","pub":{
  "data":{"event":"App\\Events\\UserBannedEvent","data":"{\"id\":\"<uuid>\",\"user\":{\"id\":<user id>,\"username\":\"user_b\",\"slug\":\"user-b\"},\"banned_by\":{\"id\":0,\"username\":\"mod_c\",\"slug\":\"mod-c\"},\"permanent\":true}"},
  "tags":{"event":"App\\Events\\UserBannedEvent"}}}}
```

`pub.data` is the old Pusher envelope minus the channel: `event` is the same Laravel event
name and `data` is the same JSON *string*. The site parses it exactly so
(`{event: string, data: unknown}`, then `JSON.parse(data)` if it is a string).

`MessageDeletedEvent`, `UserUnbannedEvent` and `ChatroomClearEvent` did not occur in about
30 minutes on two busy channels (≈7,000 messages, ≈50 bans), so no frame of theirs was captured.
Kick's site subscribes to them on the same `chatrooms.<id>.v2` channel through the same
envelope parser, and the bans and messages that did arrive carry byte-for-byte the payloads
they had on Pusher, so Barker assumes their payloads are unchanged as well.

**Missed pongs.** A client that does not answer a ping in time is closed with
`3012 no pong` (seen once, after a ~20 s stall on the client's side); that is in the
reconnect range.

**Close codes.** Centrifugo's convention, which the site follows: 3000–3499 reconnect,
3500–3999 do not (3500 invalid token, 3501 bad request, 3503 force no reconnect, 3504/3505
connection/channel limit, 3507 permission denied, …). The site treats `3502` ("stale") as
recoverable all the same. 4000–4499 / 4500–4999 are the application's reconnect / no-reconnect
ranges.

## `wss://websockets.kick.com/viewer/v1/connect`

A separate socket (token from `websockets.kick.com/viewer/v1/token`) for the viewer count. Not
chat; Barker does not use it.
