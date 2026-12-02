import { NextRequest, NextResponse } from "next/server";
import { getMediaById, getConfig } from "@/lib/db";
import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import { openWith, openWithDefault, startSeconds, type Launch } from "./launch";

export async function POST(request: NextRequest) {
  try {
    const { mediaId, player, startTime = 0 } = await request.json();

    if (!mediaId) {
      return NextResponse.json({ error: "Missing mediaId" }, { status: 400 });
    }

    const media = getMediaById(Number(mediaId));
    if (!media) {
      return NextResponse.json({ error: "Media not found" }, { status: 404 });
    }

    const filepath = media.filepath;
    if (!fs.existsSync(filepath)) {
      return NextResponse.json({ error: "File does not exist on disk" }, { status: 404 });
    }

    const platform = os.platform();
    const seconds = startSeconds(startTime);
    let launch: Launch | null = null;

    if (player === "vlc") {
      let vlcPath = "vlc"; // Fallback to PATH (works on Linux and sometimes Mac/Win)
      if (platform === "win32") {
        for (const p of [`C:\\Program Files\\VideoLAN\\VLC\\vlc.exe`, `C:\\Program Files (x86)\\VideoLAN\\VLC\\vlc.exe`]) {
          if (fs.existsSync(p)) {
            vlcPath = p;
            break;
          }
        }
      } else if (platform === "darwin") {
        const macVlc = "/Applications/VLC.app/Contents/MacOS/VLC";
        if (fs.existsSync(macVlc)) vlcPath = macVlc;
      }
      launch = openWith(vlcPath, filepath, seconds);
    } else if (player === "default") {
      // Default player depending on OS (most OS default open commands don't support start times)
      launch = openWithDefault(platform, filepath);
    } else {
      // Check for custom player ID
      const customVideoPlayersStr = getConfig("custom_video_players");
      if (customVideoPlayersStr) {
        try {
          const players = JSON.parse(customVideoPlayersStr);
          const customPlayer = players.find((p: any) => p.id === player);
          if (customPlayer && typeof customPlayer.path === "string" && customPlayer.path) {
            launch = openWith(customPlayer.path, filepath, seconds);
          }
        } catch (e) {
          console.error("[PlayLocal] Failed to parse custom players:", e);
        }
      }

      if (!launch) {
        return NextResponse.json({ error: "Player configuration not found" }, { status: 404 });
      }
    }

    const child = spawn(launch.file, launch.args, { detached: true, stdio: "ignore", windowsHide: false });
    child.on("error", (error) => console.error("[PlayLocal] Failed to launch player:", error));
    child.unref();

    return NextResponse.json({ success: true });
  } catch (error: any) {
    console.error("[PlayLocal] Error:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
