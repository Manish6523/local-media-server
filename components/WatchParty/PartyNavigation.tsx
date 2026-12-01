"use client";

import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import { getSession } from "@/lib/party/session";

const partyOf = (path: string) => /^\/(?:watch|join)\/([^/]+)/.exec(path)?.[1].toUpperCase() ?? null;

/**
 * Leaves the party when the app goes from its lobby or player to another page, whichever way: a link, the player's X or the
 * browser's back button. A refresh or a closed tab is not that, and keeps the seat. It lives in the layout, above the page, so
 * that its effect runs before those of the page that is gone to.
 */
export default function PartyNavigation() {
  const pathname = usePathname();
  const last = useRef<string | null>(null);

  useEffect(() => {
    const before = last.current;
    last.current = partyOf(pathname);
    if (before === null || before === last.current) return;
    const { room } = getSession().getState();
    if (!room || room.code === before) getSession().leave(); // on a page of one party there may be a seat in another
  }, [pathname]);

  return null;
}
