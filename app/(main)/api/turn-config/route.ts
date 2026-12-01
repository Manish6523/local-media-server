import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export async function GET() {
  const username = process.env.TURN_USERNAME;
  const credential = process.env.TURN_CREDENTIAL;
  const stun = { urls: "stun:stun.metered.ca:80" };
  // A browser refuses the whole list for one relay server without its password.
  const turn = username && credential
    ? [
        "turn:standard.relay.metered.ca:80",
        "turn:standard.relay.metered.ca:80?transport=tcp",
        "turn:standard.relay.metered.ca:443",
        "turn:standard.relay.metered.ca:443?transport=tcp",
      ].map((urls) => ({ urls, username, credential }))
    : [];

  return NextResponse.json({ iceServers: [stun, ...turn] });
}
