import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

/**
 * Who sent a request. "same": no Origin, or a page from this server's own address. "tv": a packaged app opened
 * from disk (Origin "null" or file://). "foreign": any other website.
 */
export function originAccess(origin: string | null, host: string | null): "same" | "tv" | "foreign" {
  if (!origin) return "same";
  if (origin === "null" || origin.startsWith("file://")) return "tv";
  try {
    return host !== null && new URL(origin).host === host ? "same" : "foreign";
  } catch {
    return "foreign";
  }
}

/**
 * What only pages of this server may do: start a program on this computer, change which programs it starts, make a
 * TV pairing code or remove a paired TV. (The TV itself pairs with `POST /api/tv-pair` and tests with `tv-pair/status`.)
 */
const SAME_ONLY = /^\/api\/(play-local|admin|clear-db|tv-pair\/(?!status\/?$)[^/]+)(\/|$)/;
/** What only pages of this server may read: the list of paired TVs. */
const SAME_ONLY_READ = /^\/api\/tv-pair\/?$/;

export function proxy(request: NextRequest) {
  // --- CORS Logic for API routes ---
  if (request.nextUrl.pathname.startsWith("/api")) {
    const sent = request.headers.get("origin");
    const access = originAccess(sent, request.headers.get("host"));
    const isWrite = !["GET", "HEAD", "OPTIONS"].includes(request.method);
    // Another website a person on the network opens may not change anything here, nor read it.
    if (access === "foreign") {
      if (isWrite || request.method === "OPTIONS") {
        return NextResponse.json({ error: "Cross-site request refused" }, { status: 403 });
      }
      return NextResponse.next(); // no CORS headers: the browser keeps the answer from that site
    }
    const path = request.nextUrl.pathname;
    if (access === "tv" && ((isWrite && SAME_ONLY.test(path)) || (request.method === "GET" && SAME_ONLY_READ.test(path)))) {
      return NextResponse.json({ error: "Not allowed from the TV app" }, { status: 403 });
    }
    const corsHeaders = {
      "Access-Control-Allow-Origin": sent || "*",
      "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Requested-With, Range, X-Vidlock-TV",
      "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges, X-HLS-Actual-Start",
      "Access-Control-Allow-Credentials": "true",
      "Vary": "Origin",
    };

    if (request.method === "OPTIONS") {
      return new NextResponse(null, { headers: corsHeaders, status: 200 });
    }

    const response = NextResponse.next();
    Object.entries(corsHeaders).forEach(([key, value]) => {
      response.headers.set(key, value);
    });
    return response;
  }

  // --- Redirect Logic for Root ---
  // Only redirect the root path — don't redirect API routes, /tv, or other pages
  if (request.nextUrl.pathname !== "/") {
    return NextResponse.next();
  }

  var ua = request.headers.get("user-agent") || "";

  // Detect LG webOS / NetCast / old Smart TV browsers
  if (ua.indexOf("Web0S") !== -1 || ua.indexOf("NetCast") !== -1) {
    return NextResponse.redirect(new URL("/tv", request.url));
  }

  return NextResponse.next();
}

export const config = {
  matcher: ["/", "/api/:path*"],
};
