import { NextRequest, NextResponse } from "next/server";
import { getMediaById } from "@/lib/db";
import { downloadSubtitle } from "@/lib/opensubtitles";
import { subtitleFileName } from "@/lib/subtitle-access";
import path from "path";
import fs from "fs";

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { mediaId, file_id, language, subName } = body;

    if (!mediaId || !file_id || !language || !subName) {
      return NextResponse.json({ error: "Missing required fields" }, { status: 400 });
    }

    const media = getMediaById(parseInt(mediaId, 10));
    if (!media) {
      return NextResponse.json({ error: "Media not found" }, { status: 404 });
    }

    const videoDir = path.dirname(media.filepath);
    const videoBasename = path.basename(media.filepath, path.extname(media.filepath));
    
    // e.g., Movie.Airplane.1980.Bluray.english-sdh.en.srt
    const savePath = path.join(videoDir, subtitleFileName(videoBasename, subName, language));

    await downloadSubtitle(file_id, savePath);

    return NextResponse.json({ success: true, path: savePath });
  } catch (err: any) {
    console.error("[Subtitle Download]", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
