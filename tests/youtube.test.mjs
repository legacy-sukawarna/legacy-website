import assert from "node:assert/strict";
import test from "node:test";
import {
  clearYouTubeCache,
  getChannelVideos,
  getUploadsPlaylistId,
  parseYouTubeLimit,
  YOUTUBE_MAX_RESULTS,
  YOUTUBE_REVALIDATE_SECONDS,
} from "../lib/youtube.ts";

const withEnv = (t, overrides) => {
  const previous = {};
  for (const [key, value] of Object.entries(overrides)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    clearYouTubeCache();
  });
};

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

test("getUploadsPlaylistId derives UU uploads playlist from UC channel IDs", () => {
  assert.equal(getUploadsPlaylistId("UC60FtWzckVLMnLivRRWI8kw"), "UU60FtWzckVLMnLivRRWI8kw");
  assert.equal(getUploadsPlaylistId("UU60FtWzckVLMnLivRRWI8kw"), "UU60FtWzckVLMnLivRRWI8kw");
  assert.equal(getUploadsPlaylistId("UC"), null);
  assert.equal(getUploadsPlaylistId("custom-handle"), null);
});

test("parseYouTubeLimit validates integers and clamps to [1, 12]", () => {
  assert.equal(parseYouTubeLimit(null), 5);
  assert.equal(parseYouTubeLimit(undefined), 5);
  assert.equal(parseYouTubeLimit(""), 5);
  assert.equal(parseYouTubeLimit("NaN"), 5);
  assert.equal(parseYouTubeLimit("abc"), 5);
  assert.equal(parseYouTubeLimit("5abc"), 5);
  assert.equal(parseYouTubeLimit("3.5"), 5);
  assert.equal(parseYouTubeLimit("-3"), 1);
  assert.equal(parseYouTubeLimit("0"), 1);
  assert.equal(parseYouTubeLimit("1"), 1);
  assert.equal(parseYouTubeLimit("6"), 6);
  assert.equal(parseYouTubeLimit("12"), 12);
  assert.equal(parseYouTubeLimit("99"), YOUTUBE_MAX_RESULTS);
});

test("getChannelVideos uses playlistItems + videos (2 calls, fixed maxResults=12), prioritizes live, and slices in memory", async (t) => {
  clearYouTubeCache();
  withEnv(t, {
    YOUTUBE_API_KEY: "test-api-key",
    YOUTUBE_CHANNEL_ID: "UCtestChannel123",
  });

  const calls = [];
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    const parsed = new URL(String(url));

    assert.ok(!parsed.pathname.endsWith("/search"), "must never call expensive search endpoint");

    if (parsed.pathname.endsWith("/playlistItems")) {
      assert.equal(parsed.searchParams.get("part"), "snippet");
      assert.equal(parsed.searchParams.get("playlistId"), "UUtestChannel123");
      assert.equal(parsed.searchParams.get("maxResults"), "12");
      assert.equal(init?.next?.revalidate, YOUTUBE_REVALIDATE_SECONDS);

      return jsonResponse({
        items: [
          { snippet: { resourceId: { videoId: "vid-upcoming" } } },
          { snippet: { resourceId: { videoId: "vid-regular" } } },
          { snippet: { resourceId: { videoId: "vid-live-details" } } },
          { snippet: { resourceId: { videoId: "vid-ended" } } },
        ],
      });
    }

    if (parsed.pathname.endsWith("/videos")) {
      assert.equal(parsed.searchParams.get("part"), "snippet,liveStreamingDetails");
      assert.equal(
        parsed.searchParams.get("id"),
        "vid-upcoming,vid-regular,vid-live-details,vid-ended",
      );
      assert.equal(init?.next?.revalidate, YOUTUBE_REVALIDATE_SECONDS);

      return jsonResponse({
        items: [
          {
            id: "vid-upcoming",
            snippet: {
              title: "Sunday &amp; Worship",
              description: "Join &quot;us&quot;",
              publishedAt: "2026-12-27T01:00:00Z",
              liveBroadcastContent: "upcoming",
              thumbnails: { medium: { url: "https://i.ytimg.com/vi/vid-upcoming/mq.jpg" } },
            },
          },
          {
            id: "vid-regular",
            snippet: {
              title: "Regular &#39;Message&#39;",
              description: "A &lt;great&gt; sermon",
              publishedAt: "2026-12-20T01:00:00Z",
              liveBroadcastContent: "none",
              thumbnails: {
                maxres: { url: "https://i.ytimg.com/vi/vid-regular/maxres.jpg" },
                high: { url: "https://i.ytimg.com/vi/vid-regular/hq.jpg" },
              },
            },
          },
          {
            id: "vid-live-details",
            snippet: {
              title: "Live Stream Now",
              description: "Happening right now",
              publishedAt: "2026-12-27T02:00:00Z",
              liveBroadcastContent: "none",
              thumbnails: {
                high: { url: "https://i.ytimg.com/vi/vid-live-details/hq.jpg" },
                default: { url: "https://i.ytimg.com/vi/vid-live-details/default.jpg" },
              },
            },
            liveStreamingDetails: {
              actualStartTime: "2026-12-27T02:00:00Z",
            },
          },
          {
            id: "vid-ended",
            snippet: {
              title: "Ended Stream",
              description: "",
              publishedAt: "2026-12-13T01:00:00Z",
              liveBroadcastContent: "live",
              thumbnails: { default: { url: "https://i.ytimg.com/vi/vid-ended/default.jpg" } },
            },
            liveStreamingDetails: {
              actualStartTime: "2026-12-13T01:00:00Z",
              actualEndTime: "2026-12-13T03:00:00Z",
            },
          },
        ],
      });
    }

    throw new Error(`Unexpected URL: ${url}`);
  };

  const videos = await getChannelVideos(3);
  assert.equal(calls.length, 2);
  assert.equal(videos.length, 3);
  assert.deepEqual(
    videos.map((v) => ({ id: v.id, liveBroadcastContent: v.liveBroadcastContent })),
    [
      { id: "vid-live-details", liveBroadcastContent: "live" },
      { id: "vid-upcoming", liveBroadcastContent: "upcoming" },
      { id: "vid-regular", liveBroadcastContent: "none" },
    ],
  );
  assert.equal(videos[0].thumbnail, "https://i.ytimg.com/vi/vid-live-details/hq.jpg");
  assert.equal(videos[1].title, "Sunday & Worship");
  assert.equal(videos[1].description, 'Join "us"');
  assert.equal(videos[2].title, "Regular 'Message'");
  assert.equal(videos[2].description, "A <great> sermon");
  assert.equal(videos[2].thumbnail, "https://i.ytimg.com/vi/vid-regular/maxres.jpg");

  // Full slice also confirms ended stream is normalized to "none"
  const allVideos = await getChannelVideos(12);
  assert.equal(allVideos.length, 4);
  assert.equal(allVideos[3].id, "vid-ended");
  assert.equal(allVideos[3].liveBroadcastContent, "none");
});

test("getChannelVideos returns last-known-good videos on transient HTTP or network errors", async (t) => {
  clearYouTubeCache();
  withEnv(t, {
    YOUTUBE_API_KEY: "test-api-key",
    YOUTUBE_CHANNEL_ID: "UCstaleFallback123",
  });

  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let mode = "ok";
  globalThis.fetch = async (url) => {
    if (mode === "http-error") return jsonResponse({ error: { code: 403 } }, 403);
    if (mode === "network-error") throw new Error("network down");

    const parsed = new URL(String(url));
    if (parsed.pathname.endsWith("/playlistItems")) {
      return jsonResponse({
        items: [
          { snippet: { resourceId: { videoId: "good-1" } } },
          { snippet: { resourceId: { videoId: "good-2" } } },
        ],
      });
    }
    return jsonResponse({
      items: [
        {
          id: "good-1",
          snippet: { title: "Good 1", description: "", publishedAt: "2026-12-20T00:00:00Z" },
        },
        {
          id: "good-2",
          snippet: { title: "Good 2", description: "", publishedAt: "2026-12-13T00:00:00Z" },
        },
      ],
    });
  };

  const initial = await getChannelVideos(2);
  assert.deepEqual(initial.map((v) => v.id), ["good-1", "good-2"]);

  mode = "http-error";
  const afterHttpError = await getChannelVideos(1);
  assert.deepEqual(afterHttpError.map((v) => v.id), ["good-1"]);

  mode = "network-error";
  const afterNetworkError = await getChannelVideos(5);
  assert.deepEqual(afterNetworkError.map((v) => v.id), ["good-1", "good-2"]);
});

test("getChannelVideos handles non-UC channel IDs via channels lookup and skips fetch without API key", async (t) => {
  clearYouTubeCache();
  withEnv(t, {
    YOUTUBE_API_KEY: "",
    YOUTUBE_CHANNEL_ID: "UCunused",
  });

  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let called = 0;
  globalThis.fetch = async () => {
    called += 1;
    return jsonResponse({});
  };

  assert.deepEqual(await getChannelVideos(5), []);
  assert.equal(called, 0);

  process.env.YOUTUBE_API_KEY = "test-api-key";
  process.env.YOUTUBE_CHANNEL_ID = "non-uc-channel-id";
  const urls = [];

  globalThis.fetch = async (url) => {
    urls.push(new URL(String(url)).pathname);
    if (String(url).includes("/channels?")) {
      return jsonResponse({
        items: [{ contentDetails: { relatedPlaylists: { uploads: "UUresolved123" } } }],
      });
    }
    if (String(url).includes("/playlistItems?")) {
      return jsonResponse({
        items: [{ snippet: { resourceId: { videoId: "resolved-vid" } } }],
      });
    }
    return jsonResponse({
      items: [{ id: "resolved-vid", snippet: { title: "Resolved Video" } }],
    });
  };

  const resolved = await getChannelVideos(5);
  assert.deepEqual(resolved.map((v) => v.id), ["resolved-vid"]);
  assert.deepEqual(urls, [
    "/youtube/v3/channels",
    "/youtube/v3/playlistItems",
    "/youtube/v3/videos",
  ]);
});
