import { NextRequest, NextResponse } from "next/server";
import { codeExpiresAt, pair, pairings } from "@/lib/tvPairing";

export const dynamic = "force-dynamic";

/** For the PC settings page: the paired TVs, and when the current code ends (null once used or expired). */
export async function GET() {
  return NextResponse.json({ pairings: pairings(), codeExpiresAt: codeExpiresAt() });
}

/** The TV sends the code shown on the PC: `{ code, name }` → `{ token, id }`, or 403 `{"error":"code"}`. */
export async function POST(request: NextRequest) {
  let body: { code?: unknown; name?: unknown } | null = null;
  try { body = await request.json(); } catch { body = null; }
  const paired = pair(body?.code, body?.name);
  if (!paired) return NextResponse.json({ error: "code" }, { status: 403 });
  return NextResponse.json(paired);
}
