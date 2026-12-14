import { z } from "zod";
import { logger } from "../utils/logger";
import { chatLogTargets, flushChatMessages, saveModerationEvent } from "../chat/ingest";
import { findChatMessageSender } from "../database/repositories/chatMessages";

// Kick's own chat client listens on a public realtime socket, and it is the only
// place Kick reports what its webhooks leave out: a moderator deleting a
// message, lifting a ban, or clearing the chat. It is undocumented, so it is used
// for exactly those three and nothing else — messages and bans keep coming from
// the signed webhooks (kick/webhooks.ts), which carry the reason and moderator
// this socket would not.
//
// The socket is a Centrifugo server (it replaced a Pusher app Kick retired in
// December 2026); docs/kick-realtime.md records the protocol as observed.
// Read-only and anonymous: the connection token is handed to any client, and
// public chatroom channels need no channel token.
const REALTIME_API = "https://web.kick.com/api/v1/realtime";
const CHANNEL_URL = "https://kick.com/api/v2/channels";
const USER_AGENT = "Mozilla/5.0 (Barker chat log)";
const INITIAL_RECONNECT_DELAY = 5000;
const MAX_RECONNECT_DELAY = 300000;
// Centrifugo pings every `ping` seconds; this much slack past that before a
// silent socket counts as dead, the same allowance Kick's own client gives.
const PING_GRACE_MS = 10000;
// Refresh the connection token this long before it expires, so a slow token
// request does not cost the connection.
const REFRESH_MARGIN_S = 60;

// Centrifugo's close codes 3500–3999 (server) and 4500–4999 (application) mean
// "do not reconnect": the token, the request or the permission is wrong, so
// retrying only repeats the same refusal. 3502 ("stale") is the exception Kick's
// own client makes, and so does this one.
export function isFatalKickClose(code: unknown): boolean {
  if (typeof code !== "number" || code === 3502) return false;
  return (code >= 3500 && code < 4000) || (code >= 4500 && code < 5000);
}

// A channel whose chatroom could not be resolved is retried on this cadence
// rather than dropped for the life of the process.
const RESOLVE_RETRY_MS = 10 * 60 * 1000;

export interface KickSocketLike {
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

// Where to connect and with what, as Kick's realtime API hands it out.
export interface KickRealtimeSession {
  url: string;
  token: string;
}

const userSchema = z
  .object({
    id: z.union([z.number(), z.string()]).optional(),
    username: z.string().optional(),
    slug: z.string().optional(),
  })
  .passthrough();

const messageDeletedSchema = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  message: z.object({ id: z.string() }),
  aiModerated: z.boolean().optional(),
});

const userUnbannedSchema = z.object({
  id: z.union([z.string(), z.number()]),
  user: userSchema,
  unbanned_by: userSchema.nullish(),
});

const chatroomClearSchema = z.object({
  id: z.union([z.string(), z.number()]),
});

const channelSchema = z.object({ chatroom: z.object({ id: z.number() }) });

export type KickSocketOutcome = "message_delete" | "unban" | "chat_clear" | "ignored";

function login(user: z.infer<typeof userSchema> | null | undefined): string | null {
  const name = user?.slug ?? user?.username;
  return name ? name.toLowerCase() : null;
}

function parseData(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// One socket frame for one channel, stored if it is one of the three events this
// source is for. Split from the socket so the mapping is tested on real payloads.
export function handleKickSocketEvent(
  slug: string,
  event: string,
  rawData: unknown,
  now: string = new Date().toISOString(),
): KickSocketOutcome {
  const data = parseData(rawData);

  if (event === "App\\Events\\MessageDeletedEvent") {
    const parsed = messageDeletedSchema.safeParse(data);
    if (!parsed.success) return "ignored";
    const messageId = parsed.data.message.id;

    // The message may still be in the one-second write buffer.
    flushChatMessages();
    const sender = findChatMessageSender("kick", messageId);

    saveModerationEvent({
      platform: "kick",
      // Keyed by the message, so a redelivery or a second deletion of the same
      // message is one row.
      eventId: `delete:${messageId}`,
      broadcasterLogin: slug,
      createdAt: now,
      action: "message_delete",
      targetMessageId: messageId,
      targetUserId: sender?.userId ?? null,
      targetLogin: sender?.login ?? null,
      targetDisplay: sender?.display ?? null,
      reason: parsed.data.aiModerated ? "AI moderation" : null,
    });
    return "message_delete";
  }

  if (event === "App\\Events\\UserUnbannedEvent") {
    const parsed = userUnbannedSchema.safeParse(data);
    if (!parsed.success) return "ignored";

    saveModerationEvent({
      platform: "kick",
      eventId: `unban:${parsed.data.id}`,
      broadcasterLogin: slug,
      createdAt: now,
      action: "unban",
      targetUserId: parsed.data.user.id === undefined ? null : String(parsed.data.user.id),
      targetLogin: login(parsed.data.user),
      targetDisplay: parsed.data.user.username ?? null,
      actorLogin: login(parsed.data.unbanned_by),
    });
    return "unban";
  }

  if (event === "App\\Events\\ChatroomClearEvent") {
    const parsed = chatroomClearSchema.safeParse(data);
    if (!parsed.success) return "ignored";

    saveModerationEvent({
      platform: "kick",
      eventId: `clear:${parsed.data.id}`,
      broadcasterLogin: slug,
      createdAt: now,
      action: "chat_clear",
    });
    return "chat_clear";
  }

  return "ignored";
}

// The chatroom id is not in Kick's public API, only in the channel endpoint its
// own site reads.
export async function fetchKickChatroomId(
  slug: string,
  fetchImpl: typeof fetch = fetch,
): Promise<number | null> {
  try {
    const res = await fetchImpl(`${CHANNEL_URL}/${encodeURIComponent(slug)}`, {
      headers: { Accept: "application/json", "User-Agent": USER_AGENT },
    });
    if (!res.ok) {
      logger.error(`[Kick socket] chatroom lookup for ${slug} answered ${res.status}`);
      return null;
    }
    const parsed = channelSchema.safeParse(await res.json());
    return parsed.success ? parsed.data.chatroom.id : null;
  } catch (error) {
    logger.error(`[Kick socket] chatroom lookup for ${slug} failed:`, error);
    return null;
  }
}

const connectionSchema = z.object({
  data: z.object({
    connections: z.array(
      z.object({ provider: z.string(), credentials: z.object({ url: z.string().optional() }).passthrough() }),
    ),
  }),
});
const tokenSchema = z.object({ data: z.object({ token: z.string().min(1) }) });
// A publication's data is the envelope Kick's chat events have always had: the
// Laravel event name and its payload as a JSON string.
const envelopeSchema = z.object({ event: z.string(), data: z.unknown() });

// One id per process, as the site keeps one per tab; Kick ties the token to it.
const clientId = crypto.randomUUID();

async function postRealtime(path: string, body: unknown, fetchImpl: typeof fetch): Promise<unknown> {
  const res = await fetchImpl(`${REALTIME_API}${path}`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": USER_AGENT },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${path} answered ${res.status}`);
  return res.json();
}

// The socket URL is asked for rather than hard-coded, so a region or provider
// move on Kick's side is followed instead of breaking the log. Only Centrifugo
// is accepted: if Kick stops offering it, the log says what it offers instead.
export async function fetchKickRealtimeSession(
  fetchImpl: typeof fetch = fetch,
): Promise<KickRealtimeSession | null> {
  try {
    const offer = connectionSchema.safeParse(
      await postRealtime(
        "/connection",
        {
          client: { id: clientId, type: "web" },
          capabilities: { accepted_providers: [{ provider: "centrifugo" }] },
        },
        fetchImpl,
      ),
    );
    if (!offer.success) {
      logger.error("[Kick socket] realtime connection answer has an unexpected shape");
      return null;
    }
    const url = offer.data.data.connections.find((c) => c.provider === "centrifugo")?.credentials.url;
    if (!url) {
      const offered = offer.data.data.connections.map((c) => c.provider).join(", ") || "nothing";
      logger.error(`[Kick socket] Kick offers no Centrifugo connection (offers: ${offered})`);
      return null;
    }
    const auth = tokenSchema.safeParse(
      await postRealtime("/auth/connection", { client_id: clientId }, fetchImpl),
    );
    if (!auth.success) {
      logger.error("[Kick socket] realtime token answer has no token");
      return null;
    }
    return { url, token: auth.data.data.token };
  } catch (error) {
    logger.error("[Kick socket] realtime session request failed:", error);
    return null;
  }
}

let socket: KickSocketLike | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let resolveTimer: ReturnType<typeof setTimeout> | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectDelay = INITIAL_RECONNECT_DELAY;
let stopped = false;
// Bumped by every connect and stop, so a session request that resolves after
// the module moved on is dropped instead of opening a second socket.
let generation = 0;
let connecting = false;
// Set by the connect reply: only then may commands other than connect be sent.
let ready = false;
let pingSeconds = 0;
let answerPings = false;
let nextCommandId = 1;
// Subscribe command id → channel, to tell which subscription a reply is about.
const pendingSubscriptions = new Map<number, string>();
// Channel name → channel slug.
const rooms = new Map<string, string>();

export interface KickChatSocketDeps {
  createSocket?: (url: string) => KickSocketLike;
  fetchSession?: () => Promise<KickRealtimeSession | null>;
  listChannels?: () => string[];
  resolveChatroom?: (slug: string) => Promise<number | null>;
}

let createSocket: (url: string) => KickSocketLike = (url) =>
  new WebSocket(url) as unknown as KickSocketLike;
let fetchSession: () => Promise<KickRealtimeSession | null> = () => fetchKickRealtimeSession();

function roomName(chatroomId: number): string {
  return `chatrooms.${chatroomId}.v2`;
}

function command(current: KickSocketLike, body: Record<string, unknown>): number {
  const id = nextCommandId++;
  current.send(JSON.stringify({ id, ...body }));
  return id;
}

function subscribe(current: KickSocketLike, channel: string): void {
  pendingSubscriptions.set(command(current, { subscribe: { channel } }), channel);
}

function clearTimer(timer: ReturnType<typeof setTimeout> | null): null {
  if (timer) clearTimeout(timer);
  return null;
}

function dropConnection(): void {
  reconnectTimer = clearTimer(reconnectTimer);
  refreshTimer = clearTimer(refreshTimer);
  watchdogTimer = clearTimer(watchdogTimer);
  ready = false;
  pendingSubscriptions.clear();
  const current = socket;
  socket = null;
  if (!current) return;
  current.onopen = null;
  current.onmessage = null;
  current.onerror = null;
  current.onclose = null;
  try {
    current.close();
  } catch {
    // ignore: a socket that cannot close is already gone
  }
}

function scheduleReconnect(): void {
  if (stopped || reconnectTimer) return;
  logger.info(`[Kick socket] reconnecting in ${reconnectDelay / 1000}s`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connect();
  }, reconnectDelay);
  reconnectTimer.unref?.();
  reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY);
}

// A socket can die without a close event (a NAT dropping it, a sleeping host);
// the server's pings are the only proof it is alive.
function armWatchdog(current: KickSocketLike): void {
  if (!ready || pingSeconds <= 0) return;
  watchdogTimer = clearTimer(watchdogTimer);
  watchdogTimer = setTimeout(() => {
    watchdogTimer = null;
    if (socket !== current) return;
    logger.error(`[Kick socket] no ping for ${pingSeconds}s; reconnecting`);
    dropConnection();
    scheduleReconnect();
  }, pingSeconds * 1000 + PING_GRACE_MS);
  watchdogTimer.unref?.();
}

// The connection token expires (45 minutes today); a fresh one is sent on the
// open socket so the subscriptions survive. If that fails the server closes
// the connection as expired, which is an ordinary reconnect.
function scheduleRefresh(current: KickSocketLike, ttlSeconds: number): void {
  refreshTimer = clearTimer(refreshTimer);
  const delay = Math.max(ttlSeconds - REFRESH_MARGIN_S, 1) * 1000;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    void (async () => {
      const session = await fetchSession();
      if (socket !== current || !ready) return;
      if (!session) {
        logger.error("[Kick socket] could not refresh the connection token; expecting a reconnect");
        return;
      }
      command(current, { refresh: { token: session.token } });
    })();
  }, delay);
  refreshTimer.unref?.();
}

interface Reply {
  id?: unknown;
  error?: { code?: unknown; message?: unknown };
  connect?: { ping?: unknown; pong?: unknown; expires?: unknown; ttl?: unknown };
  subscribe?: unknown;
  refresh?: { expires?: unknown; ttl?: unknown };
  push?: { channel?: unknown; pub?: { data?: unknown } };
}

function handleReply(current: KickSocketLike, line: string): void {
  let reply: Reply;
  try {
    reply = JSON.parse(line);
  } catch {
    return;
  }
  if (typeof reply !== "object" || reply === null) return;

  // An empty object is the server's ping; it wants the same back when the
  // connect reply asked for pongs.
  if (Object.keys(reply).length === 0) {
    if (answerPings) current.send("{}");
    return;
  }

  if (reply.push) {
    const channel = reply.push.channel;
    const slug = typeof channel === "string" ? rooms.get(channel) : undefined;
    if (!slug) return;
    const envelope = envelopeSchema.safeParse(reply.push.pub?.data);
    if (!envelope.success) return;
    handleKickSocketEvent(slug, envelope.data.event, envelope.data.data);
    return;
  }

  const id = typeof reply.id === "number" ? reply.id : null;
  const subscribed = id === null ? undefined : pendingSubscriptions.get(id);
  if (id !== null) pendingSubscriptions.delete(id);

  if (reply.error) {
    const what = subscribed ? `subscription to ${subscribed}` : ready ? "command" : "connect";
    logger.error(
      `[Kick socket] ${what} refused (${String(reply.error.code)}: ${String(reply.error.message ?? "")})`,
    );
    if (!ready) {
      // Without a connection nothing else can be sent; start over on a new token.
      dropConnection();
      scheduleReconnect();
    }
    return;
  }

  if (reply.connect) {
    ready = true;
    pingSeconds = typeof reply.connect.ping === "number" ? reply.connect.ping : 0;
    answerPings = reply.connect.pong === true;
    if (reply.connect.expires === true && typeof reply.connect.ttl === "number") {
      scheduleRefresh(current, reply.connect.ttl);
    }
    armWatchdog(current);
    for (const channel of rooms.keys()) subscribe(current, channel);
    logger.info(`[Kick socket] listening to ${[...rooms.values()].join(", ")}`);
    return;
  }

  if (reply.refresh) {
    if (reply.refresh.expires === true && typeof reply.refresh.ttl === "number") {
      scheduleRefresh(current, reply.refresh.ttl);
    }
    return;
  }

  if (subscribed && reply.subscribe) {
    // Only a working subscription proves the socket is healthy; a connection
    // that is closed right away must keep backing off.
    reconnectDelay = INITIAL_RECONNECT_DELAY;
  }
}

async function connect(): Promise<void> {
  if (stopped || rooms.size === 0 || socket || connecting) return;

  const mine = ++generation;
  connecting = true;
  let session: KickRealtimeSession | null;
  try {
    session = await fetchSession();
  } catch (error) {
    logger.error("[Kick socket] realtime session request failed:", error);
    session = null;
  } finally {
    connecting = false;
  }
  if (stopped || mine !== generation || socket) return;
  if (!session) {
    scheduleReconnect();
    return;
  }
  const { url, token } = session;

  let current: KickSocketLike;
  try {
    current = createSocket(url);
  } catch (error) {
    logger.error("[Kick socket] connection failed:", error);
    scheduleReconnect();
    return;
  }
  socket = current;
  ready = false;
  nextCommandId = 1;
  pendingSubscriptions.clear();

  current.onopen = () => {
    if (socket !== current) return;
    command(current, { connect: { token, name: "js" } });
  };

  current.onmessage = (event) => {
    if (socket !== current) return;
    armWatchdog(current);
    // Centrifugo may batch several replies into one frame, one per line.
    for (const line of String(event.data).split("\n")) {
      if (socket !== current) return;
      if (line) handleReply(current, line);
    }
  };

  current.onerror = (error) => {
    logger.error("[Kick socket] socket error:", error);
  };

  current.onclose = (event) => {
    if (socket !== current) return;
    const { code, reason } = (event ?? {}) as { code?: unknown; reason?: unknown };
    dropConnection();
    if (isFatalKickClose(code)) {
      stopped = true;
      logger.error(
        `[Kick socket] closed for good (${String(code)}: ${String(reason ?? "")}); not reconnecting — ` +
          "message deletions, unbans and chat clears from Kick are not logged until this is fixed",
      );
      return;
    }
    logger.info(`[Kick socket] closed (${String(code ?? "?")}${reason ? `: ${String(reason)}` : ""})`);
    scheduleReconnect();
  };
}

// Resolves each Kick channel's chatroom and connects. Channels whose chatroom
// cannot be resolved yet are retried later and joined on the open socket.
export async function startKickChatSocket(deps: KickChatSocketDeps = {}): Promise<string[]> {
  stopped = false;
  if (deps.createSocket) createSocket = deps.createSocket;
  if (deps.fetchSession) fetchSession = deps.fetchSession;
  const resolve = deps.resolveChatroom ?? ((slug: string) => fetchKickChatroomId(slug));
  const channels =
    deps.listChannels?.() ??
    chatLogTargets()
      .filter((target) => target.platform === "kick")
      .map((target) => target.login);

  if (channels.length === 0) return [];

  const pending: string[] = [];
  for (const slug of channels) {
    const id = await resolve(slug);
    if (id === null) pending.push(slug);
    else rooms.set(roomName(id), slug);
  }

  if (pending.length > 0 && !stopped) {
    logger.error(`[Kick socket] no chatroom yet for ${pending.join(", ")}; retrying later`);
    resolveTimer = setTimeout(() => {
      resolveTimer = null;
      void retryPending(pending, resolve);
    }, RESOLVE_RETRY_MS);
    resolveTimer.unref?.();
  }

  await connect();
  return channels;
}

async function retryPending(
  pending: string[],
  resolve: (slug: string) => Promise<number | null>,
): Promise<void> {
  if (stopped) return;
  const still: string[] = [];
  for (const slug of pending) {
    const id = await resolve(slug);
    if (id === null) {
      still.push(slug);
      continue;
    }
    const name = roomName(id);
    rooms.set(name, slug);
    // Before the connect reply the room is joined with the others.
    if (socket && ready) subscribe(socket, name);
  }
  await connect();
  if (still.length > 0 && !stopped) {
    resolveTimer = setTimeout(() => {
      resolveTimer = null;
      void retryPending(still, resolve);
    }, RESOLVE_RETRY_MS);
    resolveTimer.unref?.();
  }
}

export function stopKickChatSocket(): void {
  stopped = true;
  generation += 1;
  resolveTimer = clearTimer(resolveTimer);
  dropConnection();
  rooms.clear();
  reconnectDelay = INITIAL_RECONNECT_DELAY;
}
