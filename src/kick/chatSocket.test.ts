import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { runMigrations } from "../database/migrations/index";
import { db } from "../database/connection";
import { insertChatMessages, listChatMessages } from "../database/repositories/chatMessages";
import { listModerationEvents } from "../database/repositories/moderationEvents";
import { stopChatLogging } from "../chat/ingest";
import {
  handleKickSocketEvent,
  fetchKickRealtimeSession,
  isFatalKickClose,
  startKickChatSocket,
  stopKickChatSocket,
  type KickSocketLike,
} from "./chatSocket";

// Payloads as Kick's chat socket sends them: `data` is a JSON string.
const AT = "2026-09-24T18:30:00.000Z";

runMigrations();

beforeEach(() => {
  stopChatLogging();
  db.query("DELETE FROM chat_messages").run();
  db.query("DELETE FROM moderation_events").run();
});

describe("handleKickSocketEvent", () => {
  test("stores a deletion against the message and its sender", () => {
    insertChatMessages(
      [
        {
          platform: "kick",
          messageId: "msg-1",
          broadcasterLogin: "alice",
          sentAt: "2026-09-24T18:29:00.000Z",
          content: "bad words",
          senderUserId: "7",
          senderLogin: "troll",
          senderDisplay: "Troll",
        },
      ],
      db,
    );

    const data = JSON.stringify({ id: "evt-1", message: { id: "msg-1" }, aiModerated: false });
    expect(handleKickSocketEvent("alice", "App\\Events\\MessageDeletedEvent", data, AT)).toBe(
      "message_delete",
    );

    expect(listModerationEvents({}, db).events[0]).toMatchObject({
      platform: "kick",
      action: "message_delete",
      event_id: "delete:msg-1",
      target_message_id: "msg-1",
      target_login: "troll",
      target_display: "Troll",
      created_at: AT,
    });
    // The log itself now carries the deletion on the message.
    expect(listChatMessages({}, db).messages[0]).toMatchObject({
      message_id: "msg-1",
      deleted_at: AT,
      deleted_by: null,
    });
  });

  test("counts a redelivered deletion once", () => {
    const data = JSON.stringify({ id: "evt-1", message: { id: "msg-9" } });
    handleKickSocketEvent("alice", "App\\Events\\MessageDeletedEvent", data, AT);
    handleKickSocketEvent("alice", "App\\Events\\MessageDeletedEvent", data, AT);
    expect(listModerationEvents({}, db).total).toBe(1);
  });

  test("stores an unban with who lifted it", () => {
    const data = JSON.stringify({
      id: "u-1",
      user: { id: 7, username: "Some_User", slug: "some-user" },
      unbanned_by: { id: 1, username: "Mod", slug: "mod" },
      permanent: true,
    });
    expect(handleKickSocketEvent("alice", "App\\Events\\UserUnbannedEvent", data, AT)).toBe("unban");
    expect(listModerationEvents({}, db).events[0]).toMatchObject({
      action: "unban",
      target_login: "some-user",
      target_display: "Some_User",
      actor_login: "mod",
    });
  });

  test("stores a chat clear", () => {
    expect(
      handleKickSocketEvent("alice", "App\\Events\\ChatroomClearEvent", JSON.stringify({ id: "c-1" }), AT),
    ).toBe("chat_clear");
    expect(listModerationEvents({}, db).events[0]).toMatchObject({ action: "chat_clear" });
  });

  test("leaves messages and bans to the webhooks, and ignores what it cannot read", () => {
    expect(handleKickSocketEvent("alice", "App\\Events\\ChatMessageEvent", "{}", AT)).toBe("ignored");
    expect(handleKickSocketEvent("alice", "App\\Events\\UserBannedEvent", "{}", AT)).toBe("ignored");
    expect(handleKickSocketEvent("alice", "App\\Events\\MessageDeletedEvent", "not json", AT)).toBe(
      "ignored",
    );
    expect(listModerationEvents({}, db).total).toBe(0);
  });

  test("ignores a channel that is not being logged", () => {
    const data = JSON.stringify({ id: "c-2" });
    handleKickSocketEvent("someone-else", "App\\Events\\ChatroomClearEvent", data, AT);
    expect(listModerationEvents({}, db).total).toBe(0);
  });
});


// A fake socket that records what the module sends and lets a test play the
// server.
interface FakeSocket extends KickSocketLike {
  url: string;
  sent: string[];
  closed: boolean;
  server(...lines: unknown[]): void;
}

function fakeSocket(url: string): FakeSocket {
  const fake: FakeSocket = {
    url,
    sent: [],
    closed: false,
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send: (data) => fake.sent.push(data),
    close: () => {
      fake.closed = true;
    },
    // Centrifugo batches replies one per line in a single frame.
    server: (...lines) => {
      const data = lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n");
      fake.onmessage?.({ data });
    },
  };
  return fake;
}

const sentJson = (fake: FakeSocket) => fake.sent.map((s) => JSON.parse(s));

// Frames as Kick's Centrifugo server sends them (2026-12-14), with users and ids
// replaced: the publication data is the old Pusher envelope, `data` a JSON string.
const CONNECT_REPLY = {
  id: 1,
  connect: {
    client: "c0ffee00-0000-4000-8000-000000000000",
    version: "6.9.7 PRO",
    expires: true,
    ttl: 2699,
    ping: 25,
    pong: true,
  },
};
const pub = (channel: string, event: string, data: unknown) => ({
  push: { channel, pub: { data: { event, data: JSON.stringify(data) }, tags: { event } } },
});

const MAX_WAIT = 10 * 60 * 1000;

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

describe("startKickChatSocket", () => {
  let sockets: FakeSocket[];
  let sessions: number;

  const start = (overrides: Partial<Parameters<typeof startKickChatSocket>[0]> = {}) =>
    startKickChatSocket({
      createSocket: (url) => {
        const fake = fakeSocket(url);
        sockets.push(fake);
        return fake;
      },
      fetchSession: async () => {
        sessions += 1;
        return { url: "wss://realtime.example/connection/websocket", token: `token-${sessions}` };
      },
      listChannels: () => ["alice"],
      resolveChatroom: async () => 42,
      ...overrides,
    });

  // The most recent socket, opened and connected.
  async function connected(): Promise<FakeSocket> {
    const fake = sockets.at(-1)!;
    fake.onopen?.({});
    fake.server(CONNECT_REPLY);
    return fake;
  }

  beforeEach(() => {
    sockets = [];
    sessions = 0;
    jest.useFakeTimers();
  });

  afterEach(() => {
    stopKickChatSocket();
    jest.useRealTimers();
  });

  test("connects with the session token and subscribes only after the connect reply", async () => {
    await start();
    const fake = sockets[0]!;
    expect(fake.url).toBe("wss://realtime.example/connection/websocket");

    fake.onopen?.({});
    expect(sentJson(fake)).toEqual([{ id: 1, connect: { token: "token-1", name: "js" } }]);

    fake.server(CONNECT_REPLY);
    expect(sentJson(fake)[1]).toEqual({ id: 2, subscribe: { channel: "chatrooms.42.v2" } });
  });

  test("answers the server's empty-object ping with the same", async () => {
    await start();
    const fake = await connected();
    const before = fake.sent.length;
    fake.server("{}");
    expect(fake.sent.slice(before)).toEqual(["{}"]);
  });

  test("routes publications by channel to the event mapping", async () => {
    await start({
      listChannels: () => ["alice", "bob"],
      // alice is a logged channel in the test config; bob only shares the socket.
      resolveChatroom: async (slug) => (slug === "alice" ? 43 : 42),
    });
    const fake = await connected();
    fake.server({ id: 2, subscribe: {} }, { id: 3, subscribe: {} });

    // Messages and bans are the webhooks' — they arrive here too and are ignored.
    fake.server(
      pub("chatrooms.43.v2", "App\\Events\\ChatMessageEvent", {
        id: "65cc00c0-0000-4000-8000-000000000001",
        chatroom_id: 43,
        content: "hello",
        type: "message",
        created_at: "2026-12-14T21:36:18+00:00",
        sender: { id: 1001, username: "User_A", slug: "user-a", identity: { color: "#F2708A", badges: [] } },
        metadata: { message_ref: "1797284178442" },
      }),
      pub("chatrooms.43.v2", "App\\Events\\UserBannedEvent", {
        id: "cddfc8db-0000-4000-8000-000000000002",
        user: { id: 1002, username: "user_b", slug: "user-b" },
        banned_by: { id: 0, username: "mod_c", slug: "mod-c" },
        permanent: true,
      }),
    );
    expect(listModerationEvents({}, db).total).toBe(0);

    fake.server(
      pub("chatrooms.43.v2", "App\\Events\\ChatroomClearEvent", { id: "c-3" }),
      // A channel this process did not subscribe to is not attributed to anyone.
      pub("chatrooms.99.v2", "App\\Events\\ChatroomClearEvent", { id: "c-4" }),
    );
    const { events } = listModerationEvents({}, db);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ platform: "kick", broadcaster_login: "alice", action: "chat_clear" });
  });

  test("refreshes the connection token a minute before it expires", async () => {
    await start();
    const fake = await connected();
    // The server keeps pinging all along, or the watchdog would end it first.
    for (let s = 0; s < 2699 - 60; s += 20) {
      jest.advanceTimersByTime(20000);
      fake.server("{}");
    }
    await flush();
    expect(fake.closed).toBe(false);
    expect(sentJson(fake).filter((c) => "refresh" in c)).toEqual([{ id: 3, refresh: { token: "token-2" } }]);
  });

  test("reconnects with backoff after an ordinary close, resetting only after a subscription", async () => {
    await start();
    let fake = await connected();
    fake.onclose?.({ code: 3001, reason: "shutdown" });
    expect(fake.closed).toBe(true);

    jest.advanceTimersByTime(4999);
    await flush();
    expect(sockets).toHaveLength(1);
    jest.advanceTimersByTime(1);
    await flush();
    expect(sockets).toHaveLength(2);

    // Connected but never subscribed: the next wait doubles.
    fake = await connected();
    fake.onclose?.({ code: 1006 });
    jest.advanceTimersByTime(9999);
    await flush();
    expect(sockets).toHaveLength(2);
    jest.advanceTimersByTime(1);
    await flush();
    expect(sockets).toHaveLength(3);

    // A working subscription brings it back to the first step.
    fake = await connected();
    fake.server({ id: 2, subscribe: {} });
    fake.onclose?.({ code: 1006 });
    jest.advanceTimersByTime(5000);
    await flush();
    expect(sockets).toHaveLength(4);
  });

  test("reconnects when the server goes silent past its ping interval", async () => {
    await start();
    const fake = await connected();
    jest.advanceTimersByTime(25000 + 10000);
    expect(fake.closed).toBe(true);
    jest.advanceTimersByTime(5000);
    await flush();
    expect(sockets).toHaveLength(2);
  });

  test("starts over when the connect command is refused", async () => {
    await start();
    const fake = sockets[0]!;
    fake.onopen?.({});
    fake.server({ id: 1, error: { code: 109, message: "token expired" } });
    expect(fake.closed).toBe(true);
    jest.advanceTimersByTime(5000);
    await flush();
    expect(sockets).toHaveLength(2);
  });

  test("retries when no session can be had", async () => {
    let fail = true;
    await start({
      fetchSession: async () => (fail ? null : { url: "wss://realtime.example/x", token: "t" }),
    });
    expect(sockets).toHaveLength(0);
    fail = false;
    jest.advanceTimersByTime(5000);
    await flush();
    expect(sockets).toHaveLength(1);
  });

  test("stops for good on a no-reconnect close code", async () => {
    await start();
    const fake = await connected();
    fake.onclose?.({ code: 3501, reason: "bad request" });
    jest.advanceTimersByTime(MAX_WAIT);
    await flush();
    // No reconnect scheduled: a fresh start is the only way back.
    expect(sockets).toHaveLength(1);
    expect(sessions).toBe(1);
  });

  test("tells no-reconnect close codes from ordinary ones", () => {
    for (const code of [3500, 3501, 3503, 3507, 3999, 4500, 4999]) expect(isFatalKickClose(code)).toBe(true);
    // 3502 ("stale") is recoverable in Kick's own client; 4001 was Pusher's.
    for (const code of [1000, 1006, 3001, 3005, 3012, 3502, 4001, 4499, undefined]) {
      expect(isFatalKickClose(code)).toBe(false);
    }
  });
});


describe("fetchKickRealtimeSession", () => {
  const answer = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  test("takes the Centrifugo URL Kick offers and an anonymous connection token", async () => {
    const calls: { url: string; body: unknown }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return url.endsWith("/auth/connection")
        ? answer({ data: { token: "jwt" }, message: "success" })
        : answer({
            data: {
              mode: "websocket",
              connections: [
                {
                  provider: "centrifugo",
                  credentials: { url: "wss://realtime.us-east-1.platform.kick.com/connection/websocket" },
                },
              ],
            },
            message: "success",
          });
    }) as unknown as typeof fetch;

    expect(await fetchKickRealtimeSession(fetchImpl)).toEqual({
      url: "wss://realtime.us-east-1.platform.kick.com/connection/websocket",
      token: "jwt",
    });
    expect(calls.map((c) => c.url)).toEqual([
      "https://web.kick.com/api/v1/realtime/connection",
      "https://web.kick.com/api/v1/realtime/auth/connection",
    ]);
    // The same client id goes to both, as the token is issued for it.
    const clientId = (calls[0]!.body as { client: { id: string } }).client.id;
    expect(calls[1]!.body).toEqual({ client_id: clientId });
  });

  test("gives up when Kick offers only another provider or refuses", async () => {
    const pusherOnly = (async () =>
      answer({
        data: {
          mode: "websocket",
          connections: [{ provider: "pusher", credentials: { app_key: "k", cluster: "us2" } }],
        },
      })) as unknown as typeof fetch;
    expect(await fetchKickRealtimeSession(pusherOnly)).toBeNull();

    const refused = (async () => answer({ message: "denied" }, 400)) as unknown as typeof fetch;
    expect(await fetchKickRealtimeSession(refused)).toBeNull();
  });
});
