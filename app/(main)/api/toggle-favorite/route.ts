import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { eq } from "drizzle-orm";
import { playbackProgress } from "@/db/schema";

export async function PUT(request: NextRequest) {
  try {
    const body = await request.json();
    const { id, isFavorite } = body;

    if (!id || typeof isFavorite !== 'boolean') {
      return NextResponse.json({ error: "Missing required fields" }, { status: 400 });
    }

    const { db } = getDb();
    
    db.insert(playbackProgress)
      .values({
        mediaAssetId: id,
        isFavorite: isFavorite ? 1 : 0,
      })
      .onConflictDoUpdate({
        target: playbackProgress.mediaAssetId,
        set: { isFavorite: isFavorite ? 1 : 0 },
      })
      .run();

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Failed to toggle favorite:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}
