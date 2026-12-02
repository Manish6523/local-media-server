import os from "os";
import { NextRequest } from "next/server";
import { pickLanAddress } from "@/lib/party/lan";

export const dynamic = "force-dynamic";

/**
 * The address other devices at home reach this server on. `lan` is null when there is none (never localhost); `port` is the one
 * the server listens on, so that a page opened on localhost can still give a link others can open.
 */
export async function GET(request: NextRequest) {
  const lan = pickLanAddress(os.networkInterfaces());
  const localIP = lan ?? "localhost";

  const requestUrl = new URL(request.url);
  const protocol = request.headers.get("x-forwarded-proto") || requestUrl.protocol.replace(":", "");
  const port = process.env.PORT || request.headers.get("x-forwarded-port") || requestUrl.port || "2886";
  const isDefaultPort = (protocol === "http" && port === "80") || (protocol === "https" && port === "443");
  const url = `${protocol}://${localIP}${isDefaultPort ? "" : `:${port}`}`;

  return Response.json({ ip: localIP, lan, port, url });
}
