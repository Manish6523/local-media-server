import { NextResponse } from "next/server";
import { newCode } from "@/lib/tvPairing";

export const dynamic = "force-dynamic";

/** A new pairing code for the PC settings page (same-origin only: proxy.ts). */
export async function POST() {
  return NextResponse.json(newCode());
}
