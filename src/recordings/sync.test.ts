import { beforeEach, describe, expect, test } from "bun:test";
import { runMigrations } from "../database/migrations/index";
import { db } from "../database/connection";
import { listRecordings } from "../database/repositories/recordings";
import { fromKick, kickRecordingUrl, kickTime, syncRecordingsOnce, twitchDuration } from "./sync";

// test/setup.ts logs twitch:alice and kick:alice.
runMigrations();

beforeEach(() => {
  db.query("DELETE FROM recordings").run();
});

// Trimmed from kick.com/api/v2/channels/<slug>/videos.
const kickVideo = (id: number, start: string, extra: Record<string, unknown> = {}) => ({
  id,
  slug: "x",
  start_time: start,
  duration: 15_185_000,
  source: `https://stream.kick.com/${id}/master.m3u8`,
  session_title: "co się dzieje na internetach?",
  views: 60,
  thumbnail: { src: `https://images.kick.com/${id}/720.webp` },
  categories: [{ name: "Just Chatting" }],
  ...extra,
});

const kickFetch = (list: unknown[] | null) =>
  (async () =>
    list === null ? new Response("nope", { status: 503 }) : new Response(JSON.stringify(list))) as unknown as typeof fetch;

describe("parsing", () => {
  test("reads Kick's unzoned times as UTC and its entries as recordings", () => {
    expect(kickTime("2026-09-24 16:57:47")).toBe("2026-09-24T16:57:47.000Z");
    expect(fromKick([kickVideo(128904405, "2026-09-24 16:57:47"), { junk: true }], "alice")).toEqual([
      {
        platform: "kick",
        videoId: "128904405",
        channelLogin: "alice",
        streamId: "128904405",
        title: "co się dzieje na internetach?",
        category: "Just Chatting",
        startedAt: "2026-09-24T16:57:47.000Z",
        durationSeconds: 15_185,
        sourceUrl: "https://stream.kick.com/128904405/master.m3u8",
        thumbnailUrl: "https://images.kick.com/128904405/720.webp",
        views: 60,
      },
    ]);
  });

  test("reads Twitch durations", () => {
    expect(twitchDuration("3h8m33s")).toBe(11_313);
    expect(twitchDuration("45m2s")).toBe(2_702);
    expect(twitchDuration("59s")).toBe(59);
    expect(twitchDuration("nonsense")).toBe(0);
  });
});

describe("syncRecordingsOnce", () => {
  const twitch = async () => [
    {
      platform: "twitch" as const,
      videoId: "2567890123",
      channelLogin: "alice",
      startedAt: "2026-09-24T17:00:00.000Z",
      durationSeconds: 3600,
    },
  ];

  test("stores both platforms, and marks what a platform stopped listing as gone", async () => {
    await syncRecordingsOnce({
      fetchImpl: kickFetch([kickVideo(1, "2026-09-23 18:00:00"), kickVideo(2, "2026-09-24 16:57:47")]),
      readTwitch: twitch,
    });
    expect(listRecordings([]).total).toBe(3);

    // Kick deleted recording 1.
    await syncRecordingsOnce({ fetchImpl: kickFetch([kickVideo(2, "2026-09-24 16:57:47")]), readTwitch: twitch });
    expect(listRecordings([]).recordings.map((row) => row.video_id).sort()).toEqual(["2", "2567890123"]);
    const all = listRecordings([], { includeGone: true }).recordings;
    expect(all.find((row) => row.video_id === "1")?.gone_at).not.toBeNull();
  });

  test("an empty Kick source neither counts as a playlist nor erases a known one", async () => {
    expect(fromKick([kickVideo(3, "2026-09-24 16:57:47", { source: "" })], "alice")[0]?.sourceUrl).toBeNull();
    await syncRecordingsOnce({ fetchImpl: kickFetch([kickVideo(3, "2026-09-24 16:57:47")]), readTwitch: async () => [] });
    await syncRecordingsOnce({
      fetchImpl: kickFetch([kickVideo(3, "2026-09-24 16:57:47", { source: "" })]),
      readTwitch: async () => [],
    });
    const row = listRecordings([]).recordings.find((entry) => entry.video_id === "3");
    expect(row?.source_url).toBe("https://stream.kick.com/3/master.m3u8");
  });

  test("a failed read changes nothing", async () => {
    await syncRecordingsOnce({ fetchImpl: kickFetch([kickVideo(2, "2026-09-24 16:57:47")]), readTwitch: twitch });
    await syncRecordingsOnce({ fetchImpl: kickFetch(null), readTwitch: async () => null });
    expect(listRecordings([]).total).toBe(2);
  });

  // As Kick lists recordings since late November 2026: every source empty, the
  // playlist only in web.kick.com/api/v1/channels/<channel id>/videos/<uuid>.
  const PLAYLIST =
    "https://stream.kick.com/0f3cb0ebce7/ivs/v1/196233775518/veqMWpIh6hmB/2026/12/14/4/4/9zufeQjBtAGp/media/hls/master.m3u8";
  const listedWithoutSource = (id: number) =>
    kickVideo(id, "2026-12-14 04:05:03", {
      source: "",
      channel_id: 72419502,
      video: { id: 139394476, live_stream_id: id, uuid: "01a272b9-b598-73f1-bb98-860f98e015a5" },
    });

  function kickFetchWithDetail(list: unknown[], detail: () => Response) {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      return url.includes("web.kick.com") ? detail() : new Response(JSON.stringify(list));
    }) as unknown as typeof fetch;
    return { calls, fetchImpl };
  }

  test("takes the playlist from Kick's single-video endpoint when the list has none, once", async () => {
    const { calls, fetchImpl } = kickFetchWithDetail([listedWithoutSource(143696816)], () =>
      Response.json({ data: { id: "01a272b9-b598-73f1-bb98-860f98e015a5", is_live: false, recording_url: PLAYLIST } }),
    );
    await syncRecordingsOnce({ fetchImpl, readTwitch: async () => [] });
    expect(listRecordings([]).recordings[0]?.source_url).toBe(PLAYLIST);
    expect(calls).toContain(
      "https://web.kick.com/api/v1/channels/72419502/videos/01a272b9-b598-73f1-bb98-860f98e015a5",
    );

    // Known now: the next sync reads only the list.
    calls.length = 0;
    await syncRecordingsOnce({ fetchImpl, readTwitch: async () => [] });
    expect(calls.filter((url) => url.includes("web.kick.com"))).toEqual([]);
    expect(listRecordings([]).recordings[0]?.source_url).toBe(PLAYLIST);
  });

  test("a recording stored with an empty source gets its playlist on the next sync", async () => {
    db.query(
      `INSERT INTO recordings (platform, video_id, channel_login, started_at, duration_seconds, source_url,
                               first_seen_at, last_seen_at)
       VALUES ('kick', '143696816', 'alice', '2026-12-14T04:05:03.000Z', 0, '', ?1, ?1)`,
    ).run("2026-12-14T04:15:52.363Z");
    const { fetchImpl } = kickFetchWithDetail([listedWithoutSource(143696816)], () =>
      Response.json({ data: { recording_url: PLAYLIST } }),
    );
    await syncRecordingsOnce({ fetchImpl, readTwitch: async () => [] });
    expect(listRecordings([]).recordings[0]?.source_url).toBe(PLAYLIST);
  });

  test("a failed single-video read still stores the recording, without a playlist", async () => {
    const { fetchImpl } = kickFetchWithDetail([listedWithoutSource(143696816)], () =>
      new Response("nope", { status: 503 }),
    );
    await syncRecordingsOnce({ fetchImpl, readTwitch: async () => [] });
    const row = listRecordings([]).recordings[0];
    expect(row?.video_id).toBe("143696816");
    expect(row?.source_url).toBeNull();
    const empty = (async () => Response.json({ data: { recording_url: "" } })) as unknown as typeof fetch;
    expect(await kickRecordingUrl(1, "x", empty)).toBeNull();
  });

  test("a video Kick no longer serves is asked about once", async () => {
    const { calls, fetchImpl } = kickFetchWithDetail(
      [{ ...listedWithoutSource(140000000), video: { uuid: "0000-gone" } }],
      () => Response.json({ message: "not found" }, { status: 404 }),
    );
    await syncRecordingsOnce({ fetchImpl, readTwitch: async () => [] });
    await syncRecordingsOnce({ fetchImpl, readTwitch: async () => [] });
    expect(calls.filter((url) => url.includes("web.kick.com"))).toHaveLength(1);
    expect(listRecordings([]).recordings[0]?.source_url).toBeNull();
  });
});
