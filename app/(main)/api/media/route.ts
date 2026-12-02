import { NextRequest, NextResponse } from "next/server";
import { getAllMedia, getMediaById, getMediaByType, searchMedia, getMediaStats, getConfig, getShowOfflineMedia } from "@/lib/db";
import { probe } from "@/lib/media/probe";

export const dynamic = "force-dynamic";

const NO_CACHE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
  "Pragma": "no-cache",
  "Expires": "0",
};

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get("id");
    const type = searchParams.get("type");
    const search = searchParams.get("search");
    const stats = searchParams.get("stats");
    const includeOffline = searchParams.get("includeOffline") === "true";

    const showOffline = getShowOfflineMedia();
    const shouldFilterOffline = !showOffline && !includeOffline;

    // Return stats
    if (stats === "true") {
      const mediaStats = getMediaStats();
      const lastScan = getConfig("last_scan");
      const localPath = getConfig("local_path");
      const hddPath = getConfig("hdd_path");

      return NextResponse.json({
        ...mediaStats,
        lastScan,
        localPath,
        hddPath,
      }, { headers: NO_CACHE_HEADERS });
    }

    // Return single media entry
    if (id) {
      const media = getMediaById(parseInt(id, 10));
      if (!media) {
        return NextResponse.json({ error: "Not found" }, { status: 404, headers: NO_CACHE_HEADERS });
      }

      // Exact duration via ffprobe (cached, off the event loop) for accurate seeking
      let exactDuration = media.runtime ? media.runtime * 60 : 0;
      if (media.available && media.source !== "online") {
        try {
          const { duration } = await probe(media.filepath);
          if (duration > 0) exactDuration = duration;
        } catch (err) {
          console.error("[Media] ffprobe duration error:", err);
        }
      }

      return NextResponse.json({ ...media, exactDuration }, { headers: NO_CACHE_HEADERS });
    }

    // Search
    if (search) {
      let results = searchMedia(search);
      if (shouldFilterOffline) results = results.filter(m => m.available === 1);
      return NextResponse.json(results, { headers: NO_CACHE_HEADERS });
    }

    // Filter by type
    if (type === "movie" || type === "show") {
      let results = getMediaByType(type);
      if (shouldFilterOffline) results = results.filter(m => m.available === 1);
      return NextResponse.json(results, { headers: NO_CACHE_HEADERS });
    }

    // Return all media
    let all = getAllMedia();
    if (shouldFilterOffline) all = all.filter(m => m.available === 1);
    return NextResponse.json(all, { headers: NO_CACHE_HEADERS });
  } catch (err) {
    console.error("[Media API] Error:", err);
    return NextResponse.json(
      { error: String(err) },
      { status: 500, headers: NO_CACHE_HEADERS }
    );
  }
}
