import { NextRequest, NextResponse } from "next/server";
import { tvTokenValid } from "@/lib/tvPairing";

export const dynamic = "force-dynamic";

/** The TV's connection test: the server answers, and whether the token it sent (`X-Vidlock-TV`) is paired. */
export async function GET(request: NextRequest) {
  return NextResponse.json({ ok: true, paired: tvTokenValid(request.headers.get("x-vidlock-tv")) });
}
