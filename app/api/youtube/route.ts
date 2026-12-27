import { NextResponse } from "next/server";
import { getChannelVideos, parseYouTubeLimit } from "@/lib/youtube";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const limit = parseYouTubeLimit(searchParams.get("limit"), 5);

  const videos = await getChannelVideos(limit);
  return NextResponse.json(videos, {
    headers: {
      "Cache-Control": "public, s-maxage=60, stale-while-revalidate=300",
    },
  });
}
