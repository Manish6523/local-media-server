"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { useInviteLink } from "@/hooks/useInviteLink";
import { copyText } from "./copyText";

/** The link to join `code`, on the address others at home open, and a Copy button that works on plain http too. */
export default function InviteLink({ code, variant = "glass" }: { code: string; variant?: "glass" | "plain" }) {
  const link = useInviteLink(code);
  const [copied, setCopied] = useState<boolean | null>(null);

  if (link === undefined) return <div className="h-10" />;
  const isPathOnly = link.startsWith("/");

  const copy = async () => {
    const ok = await copyText(link);
    setCopied(ok);
    setTimeout(() => setCopied(null), 2000);
  };

  const field = variant === "glass"
    ? "flex-1 glass-card px-3.5 py-3 text-white/50 text-xs font-mono truncate focus:outline-none"
    : "flex-1 bg-white/5 border border-white/10 rounded-lg px-3 py-2.5 text-white/70 text-xs font-mono truncate";
  const button = variant === "glass"
    ? "glass-card hover:bg-white/10 text-white px-4 py-3 text-xs font-bold flex items-center gap-1.5 transition-all shrink-0"
    : "bg-white/10 hover:bg-white/20 border border-white/10 text-white px-3 py-2.5 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-colors shrink-0";

  return (
    <div className="space-y-1.5">
      <p className="text-white/30 text-[11px] font-bold uppercase tracking-widest">Same Wi-Fi</p>
      <div className="flex items-center gap-2">
        <input type="text" value={link} readOnly className={field} onFocus={(e) => e.target.select()} />
        {!isPathOnly && (
          <button onClick={copy} className={button}>
            {copied === true ? <><Check className="w-3.5 h-3.5 text-emerald-400" /> Copied</> : copied === false ? <>Select and copy</> : <><Copy className="w-3.5 h-3.5" /> Copy</>}
          </button>
        )}
      </div>
      {isPathOnly && (
        <p className="text-amber-300/80 text-[11px]">This computer has no network address others can open. Share the room code instead.</p>
      )}
    </div>
  );
}
