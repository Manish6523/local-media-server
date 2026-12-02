import { NextRequest, NextResponse } from "next/server";
import path from "path";
import { originAccess } from "@/proxy";
import { getConfig, setConfig, getShowOfflineMedia, setShowOfflineMedia, setPin, disablePin, getMediaPaths, setMediaPaths } from "@/lib/db";

export const dynamic = "force-dynamic";

/** What the TV app (Origin "null", which any website's sandboxed frame can also send) may change. */
const TV_WRITABLE = new Set(["mediaPaths", "showOfflineMedia", "enableAutoTrailerBg"]);

const fromTv = (request: NextRequest) => originAccess(request.headers.get("origin"), request.headers.get("host")) === "tv";

export async function GET(request: NextRequest) {
  try {
    const isTv = fromTv(request);
    const mediaPaths = getMediaPaths();
    const lastScan = getConfig("last_scan");
    const showOfflineMedia = getShowOfflineMedia();
    const customVideoPlayers = getConfig("custom_video_players");
    const showPlayOnPcRaw = getConfig("show_play_on_pc");
    const showPlayOnPc = showPlayOnPcRaw === null ? true : showPlayOnPcRaw === "true";
    const enableAutoTrailerBgRaw = getConfig("enable_auto_trailer_bg");
    const enableAutoTrailerBg = enableAutoTrailerBgRaw === null ? true : enableAutoTrailerBgRaw === "true";
    const showDiscoverTabRaw = getConfig("show_discover_tab");
    const showDiscoverTab = showDiscoverTabRaw === null ? false : showDiscoverTabRaw === "true";
    const enableEditModeRaw = getConfig("enable_edit_mode");
    const enableEditMode = enableEditModeRaw === null ? false : enableEditModeRaw === "true";
    
    // Background wallpaper settings
    const bgMode = getConfig("bg_mode") || "dynamic"; // 'dynamic' | 'custom' | 'dark'
    const customWallpaper = getConfig("custom_wallpaper") || "";
    const bgDim = getConfig("bg_dim") || "65"; // percentage darkness overlay
    const bgBlur = getConfig("bg_blur") || "24"; // blur px
    
    // API Keys
    const omdbApiKey = getConfig("omdb_api_key") || "";
    const fanartTvApiKey = getConfig("fanart_api_key") || "";
    const opensubtitlesApiKey = getConfig("opensubtitles_api_key") || "";

    if (isTv) {
      // No keys and no program paths for what may be another website.
      return NextResponse.json({ mediaPaths, lastScan, showOfflineMedia, enableAutoTrailerBg });
    }
    return NextResponse.json({ 
      mediaPaths,
      lastScan, 
      showOfflineMedia, 
      customVideoPlayers: customVideoPlayers ? JSON.parse(customVideoPlayers) : [],
      showPlayOnPc,
      enableAutoTrailerBg,
      showDiscoverTab,
      enableEditMode,
      bgMode,
      customWallpaper,
      bgDim: parseInt(bgDim, 10),
      bgBlur: parseInt(bgBlur, 10),
      omdbApiKey,
      fanartTvApiKey,
      opensubtitlesApiKey
    });
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    if (fromTv(request) && (typeof body !== "object" || body === null || Object.keys(body).some((k) => !TV_WRITABLE.has(k)))) {
      return NextResponse.json({ error: "Not allowed from the TV app" }, { status: 403 });
    }
    const { 
      mediaPaths, 
      showOfflineMedia, 
      customVideoPlayers, 
      showPlayOnPc, 
      enableAutoTrailerBg, 
      showDiscoverTab,
      enableEditMode,
      bgMode,
      customWallpaper,
      bgDim,
      bgBlur,
      omdbApiKey,
      fanartTvApiKey,
      opensubtitlesApiKey
    } = body;

    if (mediaPaths !== undefined) {
      const normalizedPaths = Array.isArray(mediaPaths) ? mediaPaths.map(p => path.normalize(p)) : [];
      setMediaPaths(normalizedPaths);
    }
    if (showOfflineMedia !== undefined) {
      console.log('[Config] Saving showOfflineMedia:', showOfflineMedia);
      setShowOfflineMedia(showOfflineMedia);
    }
    if (customVideoPlayers !== undefined) {
      setConfig("custom_video_players", JSON.stringify(customVideoPlayers));
    }
    if (showPlayOnPc !== undefined) {
      setConfig("show_play_on_pc", showPlayOnPc ? "true" : "false");
    }
    if (enableAutoTrailerBg !== undefined) {
      setConfig("enable_auto_trailer_bg", enableAutoTrailerBg ? "true" : "false");
    }
    if (showDiscoverTab !== undefined) {
      setConfig("show_discover_tab", showDiscoverTab ? "true" : "false");
    }
    if (enableEditMode !== undefined) {
      setConfig("enable_edit_mode", enableEditMode ? "true" : "false");
    }
    if (bgMode !== undefined) {
      setConfig("bg_mode", bgMode);
    }
    if (customWallpaper !== undefined) {
      setConfig("custom_wallpaper", customWallpaper);
    }
    if (bgDim !== undefined) {
      setConfig("bg_dim", String(bgDim));
    }
    if (bgBlur !== undefined) {
      setConfig("bg_blur", String(bgBlur));
    }
    if (omdbApiKey !== undefined) {
      setConfig("omdb_api_key", omdbApiKey);
    }
    if (fanartTvApiKey !== undefined) {
      setConfig("fanart_api_key", fanartTvApiKey);
    }
    if (opensubtitlesApiKey !== undefined) {
      setConfig("opensubtitles_api_key", opensubtitlesApiKey);
    }
    
    if (body.action === 'set-pin' && body.pin) {
      setPin(body.pin);
    }
    
    if (body.action === 'disable-pin') {
      disablePin();
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}
