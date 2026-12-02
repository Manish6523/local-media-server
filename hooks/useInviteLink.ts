"use client";

import { useEffect, useState } from "react";
import { inviteOrigin } from "@/lib/party/lan";

let asked: Promise<string | null> | null = null;

/** Asked once per page; asked again after a failure. */
function askOrigin(): Promise<string | null> {
  asked ??= fetch("/api/local-ip")
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
    .then((d: { lan: string | null; port: string }) => inviteOrigin({ lan: d.lan, port: String(d.port), page: window.location.origin }))
    .catch(() => {
      asked = null;
      return inviteOrigin({ lan: null, port: window.location.port, page: window.location.origin });
    });
  return asked;
}

/**
 * The link others at home open to join `code`: on the LAN address, never localhost. Undefined while it is asked for; a path
 * alone (`/join/CODE`) when this server has no address others can reach.
 */
export function useInviteLink(code: string | null | undefined): string | undefined {
  const [origin, setOrigin] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let isOver = false;
    askOrigin().then((o) => { if (!isOver) setOrigin(o); });
    return () => { isOver = true; };
  }, []);
  if (!code || origin === undefined) return undefined;
  return `${origin ?? ""}/join/${code}`;
}
