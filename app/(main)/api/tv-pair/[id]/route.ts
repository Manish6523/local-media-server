import { NextRequest, NextResponse } from "next/server";
import { unpair } from "@/lib/tvPairing";

export const dynamic = "force-dynamic";

/** "Remove" on the PC settings page (same-origin only: proxy.ts). */
export async function DELETE(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return unpair(id) ? NextResponse.json({ success: true }) : NextResponse.json({ error: "Not found" }, { status: 404 });
}
