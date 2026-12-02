"use client";

import type { MemberStatus } from "@/lib/party/protocol";

interface Member {
  id?: string;
  name: string;
  isHost: boolean;
  home?: boolean;
  status?: MemberStatus;
  waitingFor?: boolean;
}

const GRADIENTS = [
  "from-violet-500 to-indigo-600",
  "from-cyan-500 to-blue-600",
  "from-fuchsia-500 to-pink-600",
  "from-emerald-500 to-teal-600",
  "from-amber-500 to-orange-600",
  "from-purple-500 to-rose-600",
];

/** How each member is doing, for people. */
export const STATUS: Record<MemberStatus, { label: string; dot: string }> = {
  insync: { label: "In sync", dot: "bg-emerald-400" },
  loading: { label: "Loading", dot: "bg-sky-400 animate-pulse" },
  catchingUp: { label: "Catching up", dot: "bg-amber-400" },
  reconnecting: { label: "Reconnecting", dot: "bg-orange-500 animate-pulse" },
  blocked: { label: "Needs a tap to play", dot: "bg-fuchsia-400" },
  hidden: { label: "In the background", dot: "bg-zinc-400" },
  cannotPlay: { label: "Can't play this file", dot: "bg-red-500" },
};

function StatusDot({ status, size }: { status: MemberStatus; size: string }) {
  const s = STATUS[status];
  return (
    <span
      data-status={status}
      aria-label={s.label}
      className={`${size} rounded-full ${s.dot} ring-2 ring-black/70 inline-block shrink-0`}
    />
  );
}

/**
 * The members as avatars with a dot for how each is doing; `rows` lists them with the words, and for the host a way to hand the
 * role over to another member at home.
 */
export default function MembersList({
  members,
  compact = false,
  rows = false,
  onMakeHost,
}: {
  members: Member[];
  compact?: boolean;
  rows?: boolean;
  onMakeHost?: (memberId: string) => void;
}) {
  if (rows) {
    return (
      <ul className="space-y-1.5">
        {members.map((member, i) => (
          <li key={member.id ?? `${member.name}-${i}`} className="flex items-center gap-2.5 min-w-0" data-member={member.name}>
            <div
              className={`w-7 h-7 text-[10px] bg-gradient-to-br ${GRADIENTS[i % GRADIENTS.length]} rounded-full flex items-center justify-center font-bold text-white uppercase relative ring-2 shrink-0 ${
                member.isHost ? "ring-amber-400/90" : "ring-white/20"
              }`}
              title={`${member.name}${member.isHost ? " (Host)" : ""}`}
            >
              {member.name.slice(0, 2)}
              {member.status && (
                <span className="absolute -bottom-0.5 -right-0.5 flex">
                  <StatusDot status={member.status} size="w-2.5 h-2.5" />
                </span>
              )}
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-white text-xs font-semibold truncate">
                {member.name}
                {member.isHost && <span className="text-amber-300/90 font-medium"> · Host</span>}
              </p>
              {member.status && (
                <p className="text-white/45 text-[10px] font-medium truncate">
                  {STATUS[member.status].label}
                  {member.waitingFor ? " · waited for" : ""}
                </p>
              )}
            </div>
            {onMakeHost && member.id && !member.isHost && member.home !== false && member.status !== "reconnecting" && (
              <button
                onClick={() => onMakeHost(member.id!)}
                className="glass-md rounded-full px-2.5 py-1 text-[10px] font-semibold text-white/70 hover:text-white hover:bg-white/15 transition-all shrink-0"
                title={`Make host: ${member.name}`}
              >
                Make host
              </button>
            )}
          </li>
        ))}
      </ul>
    );
  }

  return (
    <div className={`flex items-center ${compact ? "gap-1.5" : "gap-2.5"} flex-wrap`}>
      {members.map((member, i) => (
        <div
          key={member.id ?? `${member.name}-${i}`}
          className="group relative"
          title={`${member.name}${member.isHost ? " (Host)" : ""}`}
        >
          <div
            className={`${
              compact ? "w-8 h-8 text-[11px]" : "w-10 h-10 text-xs"
            } bg-gradient-to-br ${
              GRADIENTS[i % GRADIENTS.length]
            } rounded-full flex items-center justify-center font-bold text-white uppercase relative ring-2 ${
              member.isHost
                ? "ring-amber-400/90 shadow-[0_0_10px_rgba(251,191,36,0.4)]"
                : "ring-white/20"
            } transition-all hover:scale-110 shadow-md`}
          >
            {member.name.slice(0, 2)}
            {member.isHost && (
              <span className="absolute -top-1.5 -right-1 text-[11px] drop-shadow-md">👑</span>
            )}
            {member.status && (
              <span className="absolute -bottom-0.5 -right-0.5 flex">
                <StatusDot status={member.status} size={compact ? "w-2.5 h-2.5" : "w-3 h-3"} />
              </span>
            )}
          </div>

          {/* Tooltip */}
          <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 px-2.5 py-1 glass-md text-white text-[10px] font-semibold rounded-xl whitespace-nowrap opacity-0 group-hover:opacity-100 transition-all pointer-events-none z-50 shadow-xl">
            {member.name} {member.isHost ? "👑 (Host)" : ""}
            {member.status ? ` · ${STATUS[member.status].label}` : ""}
          </div>
        </div>
      ))}
    </div>
  );
}
