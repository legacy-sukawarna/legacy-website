const DEFAULT_CHANNEL_ID = "UC60FtWzckVLMnLivRRWI8kw";
const YOUTUBE_CHANNELS_URL = "https://www.googleapis.com/youtube/v3/channels";
const YOUTUBE_PLAYLIST_ITEMS_URL = "https://www.googleapis.com/youtube/v3/playlistItems";
const YOUTUBE_VIDEOS_URL = "https://www.googleapis.com/youtube/v3/videos";

export const YOUTUBE_MAX_RESULTS = 12;
export const YOUTUBE_REVALIDATE_SECONDS = 300; // 5 min — ~576 units/day total

export type YouTubeBroadcastContent = "live" | "upcoming" | "none";

export interface YouTubeVideo {
  id: string;
  title: string;
  description: string;
  publishedAt: string;
  thumbnail: string;
  liveBroadcastContent: YouTubeBroadcastContent;
}

type YouTubeThumbnails = {
  maxres?: { url?: string };
  high?: { url?: string };
  medium?: { url?: string };
  default?: { url?: string };
};

type YouTubeChannelItem = {
  contentDetails?: {
    relatedPlaylists?: {
      uploads?: string;
    };
  };
};

type YouTubeChannelsResponse = {
  items?: YouTubeChannelItem[];
};

type YouTubePlaylistItem = {
  snippet?: {
    resourceId?: {
      videoId?: string;
    };
  };
};

type YouTubePlaylistItemsResponse = {
  items?: YouTubePlaylistItem[];
};

type YouTubeLiveStreamingDetails = {
  actualStartTime?: string;
  actualEndTime?: string;
  scheduledStartTime?: string;
};

type YouTubeVideoItem = {
  id?: string;
  snippet?: {
    title?: string;
    description?: string;
    publishedAt?: string;
    liveBroadcastContent?: string;
    thumbnails?: YouTubeThumbnails;
  };
  liveStreamingDetails?: YouTubeLiveStreamingDetails;
};

type YouTubeVideosResponse = {
  items?: YouTubeVideoItem[];
};

type LastGoodCache = {
  channelId: string;
  videos: YouTubeVideo[];
  fetchedAt: number;
};

let lastGoodCache: LastGoodCache | null = null;

export const clearYouTubeCache = (): void => {
  lastGoodCache = null;
};

export const decodeHtmlEntities = (text: string): string =>
  text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");

export const getUploadsPlaylistId = (channelId: string): string | null => {
  const trimmed = channelId.trim();
  if (trimmed.startsWith("UC") && trimmed.length > 2) {
    return `UU${trimmed.slice(2)}`;
  }
  if (trimmed.startsWith("UU") && trimmed.length > 2) {
    return trimmed;
  }
  return null;
};

export const parseYouTubeLimit = (
  raw: string | null | undefined,
  fallback = 5,
): number => {
  if (raw == null) return fallback;
  const trimmed = raw.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, 1), YOUTUBE_MAX_RESULTS);
};

const clampLimit = (value: number, fallback = YOUTUBE_MAX_RESULTS): number => {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.trunc(value), 1), YOUTUBE_MAX_RESULTS);
};

const resolveBroadcastContent = (
  snippetValue: string | undefined,
  liveDetails?: YouTubeLiveStreamingDetails,
): YouTubeBroadcastContent => {
  if (liveDetails?.actualStartTime && !liveDetails?.actualEndTime) {
    return "live";
  }
  if (snippetValue === "live") {
    return liveDetails?.actualEndTime ? "none" : "live";
  }
  if (snippetValue === "upcoming") {
    return "upcoming";
  }
  return "none";
};

const getBestThumbnail = (thumbnails?: YouTubeThumbnails): string =>
  thumbnails?.maxres?.url ??
  thumbnails?.high?.url ??
  thumbnails?.medium?.url ??
  thumbnails?.default?.url ??
  "";

const getLastGoodVideos = (channelId: string, limit: number): YouTubeVideo[] => {
  if (lastGoodCache && lastGoodCache.channelId === channelId && lastGoodCache.videos.length > 0) {
    return lastGoodCache.videos.slice(0, limit);
  }
  return [];
};

const resolveUploadsPlaylistId = async (
  channelId: string,
  apiKey: string,
): Promise<string | null> => {
  const derived = getUploadsPlaylistId(channelId);
  if (derived) return derived;

  const params = new URLSearchParams({
    key: apiKey,
    id: channelId,
    part: "contentDetails",
  });

  const response = await fetch(`${YOUTUBE_CHANNELS_URL}?${params.toString()}`, {
    next: { revalidate: YOUTUBE_REVALIDATE_SECONDS },
  });

  if (!response.ok) {
    console.error("YouTube channels API error:", response.status);
    return null;
  }

  const data = (await response.json()) as YouTubeChannelsResponse;
  return data.items?.[0]?.contentDetails?.relatedPlaylists?.uploads ?? null;
};

const fetchNormalizedChannelVideos = async (
  channelId: string,
  apiKey: string,
): Promise<YouTubeVideo[] | null> => {
  const playlistId = await resolveUploadsPlaylistId(channelId, apiKey);
  if (!playlistId) {
    console.error("Unable to resolve YouTube uploads playlist for channel:", channelId);
    return null;
  }

  // Always request a fixed maxResults=12 so every caller shares one cache key.
  const playlistParams = new URLSearchParams({
    key: apiKey,
    part: "snippet",
    playlistId,
    maxResults: String(YOUTUBE_MAX_RESULTS),
  });

  const playlistResponse = await fetch(
    `${YOUTUBE_PLAYLIST_ITEMS_URL}?${playlistParams.toString()}`,
    { next: { revalidate: YOUTUBE_REVALIDATE_SECONDS } },
  );

  if (!playlistResponse.ok) {
    console.error("YouTube playlistItems API error:", playlistResponse.status);
    return null;
  }

  const playlistData = (await playlistResponse.json()) as YouTubePlaylistItemsResponse;
  const seenVideoIds = new Set<string>();
  const videoIds: string[] = [];

  for (const item of playlistData.items ?? []) {
    const videoId = item.snippet?.resourceId?.videoId;
    if (!videoId || seenVideoIds.has(videoId)) continue;
    seenVideoIds.add(videoId);
    videoIds.push(videoId);
    if (videoIds.length >= YOUTUBE_MAX_RESULTS) break;
  }

  if (videoIds.length === 0) {
    return [];
  }

  const videosParams = new URLSearchParams({
    key: apiKey,
    part: "snippet,liveStreamingDetails",
    id: videoIds.join(","),
  });

  const videosResponse = await fetch(
    `${YOUTUBE_VIDEOS_URL}?${videosParams.toString()}`,
    { next: { revalidate: YOUTUBE_REVALIDATE_SECONDS } },
  );

  if (!videosResponse.ok) {
    console.error("YouTube videos API error:", videosResponse.status);
    return null;
  }

  const videosData = (await videosResponse.json()) as YouTubeVideosResponse;
  const videosById = new Map<string, YouTubeVideo>();

  for (const item of videosData.items ?? []) {
    const id = item.id;
    const snippet = item.snippet;
    if (!id || !snippet?.title || videosById.has(id)) continue;

    videosById.set(id, {
      id,
      title: decodeHtmlEntities(snippet.title),
      description: decodeHtmlEntities(snippet.description ?? ""),
      publishedAt: snippet.publishedAt ?? "",
      thumbnail: getBestThumbnail(snippet.thumbnails),
      liveBroadcastContent: resolveBroadcastContent(
        snippet.liveBroadcastContent,
        item.liveStreamingDetails,
      ),
    });
  }

  const ordered = videoIds
    .map((id) => videosById.get(id))
    .filter((video): video is YouTubeVideo => Boolean(video));

  const liveVideos = ordered.filter((video) => video.liveBroadcastContent === "live");
  const nonLiveVideos = ordered.filter((video) => video.liveBroadcastContent !== "live");

  return [...liveVideos, ...nonLiveVideos];
};

export async function getChannelVideos(
  maxResults = YOUTUBE_MAX_RESULTS,
): Promise<YouTubeVideo[]> {
  const apiKey = process.env.YOUTUBE_API_KEY?.trim();
  const channelId = process.env.YOUTUBE_CHANNEL_ID?.trim() || DEFAULT_CHANNEL_ID;
  const limit = clampLimit(maxResults, YOUTUBE_MAX_RESULTS);

  if (!apiKey) {
    console.warn("YouTube API key not configured, using fallback data");
    return [];
  }

  try {
    const videos = await fetchNormalizedChannelVideos(channelId, apiKey);

    if (videos === null) {
      return getLastGoodVideos(channelId, limit);
    }

    if (videos.length > 0) {
      lastGoodCache = {
        channelId,
        videos,
        fetchedAt: Date.now(),
      };
    }

    return videos.slice(0, limit);
  } catch (error) {
    console.error("Failed to fetch YouTube videos:", error);
    return getLastGoodVideos(channelId, limit);
  }
}
