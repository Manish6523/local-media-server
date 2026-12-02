import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import { getMediaById } from "@/lib/db";
import { probe } from "@/lib/media/probe";

export const dynamic = "force-dynamic";

const LANG_LABELS: Record<string, string> = {
  hin: "Hindi",
  eng: "English",
  spa: "Spanish",
  fre: "French",
  ger: "German",
  ita: "Italian",
  jpn: "Japanese",
  kor: "Korean",
  por: "Portuguese",
  rus: "Russian",
  ara: "Arabic",
  chi: "Chinese",
  und: "Unknown",
};

function getLanguageLabel(langCode: string | undefined): string {
  if (!langCode) return "Unknown";
  return LANG_LABELS[langCode] || langCode.charAt(0).toUpperCase() + langCode.slice(1);
}

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get("id");

    if (!id) {
      return NextResponse.json({ error: "Missing id parameter" }, { status: 400 });
    }

    const media = getMediaById(parseInt(id, 10));
    if (!media) {
      return NextResponse.json({ error: "Media not found" }, { status: 404 });
    }

    if (!(await fs.promises.access(media.filepath).then(() => true, () => false))) {
      return NextResponse.json({ error: "File not found" }, { status: 404 });
    }

    try {
      const { audio } = await probe(media.filepath);

      const audioTracks = audio.map((stream, idx) => {
        const language = stream.language || "und";
        const label = stream.title || getLanguageLabel(language);

        return {
          index: idx,
          label,
          language: language === "und" ? "und" : language.substring(0, 2),
          codec: stream.codec || "unknown",
        };
      });

      return NextResponse.json(audioTracks);
    } catch (probeErr) {
      console.error("[AudioTracks] ffprobe error:", probeErr);
      // Return empty array if ffprobe fails
      return NextResponse.json([]);
    }
  } catch (err) {
    console.error("[AudioTracks] Error:", err);
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}
