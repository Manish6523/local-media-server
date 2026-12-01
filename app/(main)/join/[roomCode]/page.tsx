"use client";

import { useEffect, useState, useCallback } from "react";
import { useParams, useRouter } from "next/navigation";
import { Users, Loader2, AlertCircle, LogOut, WifiOff, RefreshCw, XCircle } from "lucide-react";
import { reasonOf, rememberedName, rememberName, useWatchParty } from "@/hooks/useWatchParty";
import { getSession } from "@/lib/party/session";
import MembersList from "@/components/WatchParty/MembersList";

interface RoomInfo {
  mediaId: number;
  hostName: string;
  members: { name: string; isHost: boolean }[];
  status: string;
}

/** Time to say "not me" before the remembered name is used. */
const AUTO_JOIN_AFTER = 600;
const RETRY_AFTER = 1000;

const REFUSALS: Record<string, string> = {
  declined: "The host declined your request to join.",
  timeout: "The host didn't respond in time.",
  full: reasonOf("full"),
  busy: reasonOf("busy"),
};

export default function JoinRoomPage() {
  const params = useParams();
  const router = useRouter();
  const roomCode = (params.roomCode as string).toUpperCase();
  const { connection, room, members, pending, ended } = useWatchParty();
  const here = room?.code === roomCode ? room : null;

  const [name, setName] = useState("");
  const [info, setInfo] = useState<RoomInfo | "missing" | "unreachable" | null>(null);
  const [media, setMedia] = useState<{ title: string; poster: string } | null>(null);
  const [autoJoining, setAutoJoining] = useState(false);
  const [asked, setAsked] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // What party this is
  useEffect(() => {
    let isOver = false;
    let timer: ReturnType<typeof setTimeout>;
    const ask = async () => {
      const ack = await getSession().info(roomCode);
      if (isOver) return;
      if (ack.ok) {
        setInfo(ack as unknown as RoomInfo);
        const saved = rememberedName();
        setName(saved);
        setAutoJoining(saved !== "");
      } else if (ack.error === "noRoom" || ack.error === "invalid") {
        setInfo("missing");
      } else {
        setInfo("unreachable");
        timer = setTimeout(ask, RETRY_AFTER);
      }
    };
    ask();
    return () => {
      isOver = true;
      clearTimeout(timer);
    };
  }, [roomCode]);

  const known = typeof info === "object" ? info : null;
  const mediaId = here?.mediaId || known?.mediaId;
  useEffect(() => {
    if (!mediaId) return;
    let isOver = false;
    fetch(`/api/media?id=${mediaId}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => { if (data && !isOver) setMedia({ title: data.title || "Unknown", poster: data.poster || "" }); })
      .catch(() => {});
    return () => { isOver = true; };
  }, [mediaId]);

  const join = useCallback(async (raw: string) => {
    const joinName = raw.trim();
    if (!joinName) return;
    rememberName(joinName);
    setError(null);
    setAsked(true);
    const ack = await getSession().join(roomCode, joinName);
    setAutoJoining(false);
    if (ack.ok || ack.error === "pending" || ack.error === "cancelled") return;
    if (ack.error === "noRoom") setInfo("missing");
    else setError(reasonOf(ack.error));
  }, [roomCode]);

  useEffect(() => {
    if (!autoJoining) return;
    const timer = setTimeout(() => join(name), AUTO_JOIN_AFTER);
    return () => clearTimeout(timer);
  }, [autoJoining, name, join]);

  // Started, or let in. It takes the place of this page, so that going back leaves the party.
  const isStarted = here?.status === "started";
  useEffect(() => {
    if (isStarted) router.replace(`/watch/${roomCode}`);
  }, [isStarted, roomCode, router]);

  const handleJoin = () => join(name);

  const handleChangeName = () => {
    const session = getSession();
    session.resume(roomCode); // a seat that is only stored yet, so that it can be given back
    session.leave(roomCode);
    setAutoJoining(false);
  };

  const handleLeave = () => {
    getSession().leave();
    router.push("/");
  };

  const handleCancelRequest = () => {
    getSession().cancelJoin();
    router.push("/");
  };

  const handleRetry = () => window.location.reload();

  const mediaTitle = media?.title ?? "";
  const mediaPoster = media?.poster ?? "";
  const displayMembers = here ? members : known?.members ?? [];
  const hostName = displayMembers.find((m) => m.isHost)?.name ?? known?.hostName ?? "the host";
  const refusal = asked && ended ? REFUSALS[ended] : undefined;
  const isMissing = info === "missing" || (asked && ended === "ended");

  return (
    <div className="min-h-screen bg-[#141414] flex items-center justify-center p-4">
      <div className="w-full max-w-md space-y-6">
        <div className="text-center">
          <h1 className="text-[#E50914] font-bold text-3xl tracking-tight">VidLock</h1>
          <p className="text-white/40 text-sm mt-1">Watch Party</p>
        </div>

        {here === null && (ended === "replaced" || ended === "update") ? (
          <div className="bg-[#1a1a1a] border border-white/10 rounded-xl p-8 text-center space-y-4">
            <AlertCircle className="w-12 h-12 text-[#E50914] mx-auto" />
            <p className="text-white font-medium">
              {ended === "update" ? "VidLock was updated." : "This watch party is open in another tab."}
            </p>
            <button
              onClick={ended === "update" ? handleRetry : () => getSession().resume(roomCode)}
              className="text-[#E50914] hover:text-[#f6121d] text-sm transition-colors"
            >
              {ended === "update" ? "Reload" : "Use this tab"}
            </button>
          </div>
        ) : here === null && !isMissing && !pending && known === null ? (
          <div className="bg-[#1a1a1a] border border-white/10 rounded-xl p-8 flex flex-col items-center gap-3">
            <Loader2 className="w-8 h-8 text-white/50 animate-spin" />
            <p className="text-white/50 text-sm">
              {info === "unreachable" ? "The server cannot be reached. Trying again..." : "Loading room..."}
            </p>
          </div>
        ) : here === null && isMissing ? (
          <div className="bg-[#1a1a1a] border border-white/10 rounded-xl p-8 text-center space-y-4">
            <AlertCircle className="w-12 h-12 text-[#E50914] mx-auto" />
            <p className="text-white font-medium">Room Not Found</p>
            <p className="text-white/50 text-sm">The room code &quot;{roomCode}&quot; doesn&apos;t exist or has expired.</p>
            <button onClick={handleLeave} className="text-[#E50914] hover:text-[#f6121d] text-sm transition-colors">
              ← Go to home
            </button>
          </div>
        ) : here ? (
          /* ═══ STATE: LOBBY ═══ */
          <div className="bg-[#1a1a1a] border border-white/10 rounded-xl overflow-hidden">
            {mediaPoster ? (
              <div className="relative h-44 overflow-hidden">
                <img src={mediaPoster} alt="" className="w-full h-full object-cover opacity-30" />
                <div className="absolute inset-0 bg-gradient-to-t from-[#1a1a1a] via-[#1a1a1a]/60 to-transparent" />
                <div className="absolute bottom-4 left-5 right-5">
                  <p className="text-white font-semibold text-lg">{mediaTitle}</p>
                  <p className="text-white/40 text-xs mt-0.5">Hosted by {hostName}</p>
                </div>
              </div>
            ) : (
              <div className="p-5 border-b border-white/10">
                <p className="text-white font-semibold">{mediaTitle || "Watch Party"}</p>
                <p className="text-white/40 text-xs">Hosted by {hostName}</p>
              </div>
            )}

            <div className="p-5 space-y-5">
              <div className="bg-white/5 rounded-lg p-3 text-center">
                <p className="text-white/40 text-[10px] uppercase tracking-wider">Room Code</p>
                <p className="text-white text-2xl font-mono font-bold tracking-[0.2em]">{roomCode}</p>
              </div>

              {connection !== "online" ? (
                <div className="bg-red-500/10 border border-red-500/20 rounded-lg p-4 text-center space-y-3">
                  <WifiOff className="w-8 h-8 text-red-400 mx-auto" />
                  <p className="text-red-300 text-sm font-medium">Connection lost</p>
                  <button onClick={handleRetry} className="inline-flex items-center gap-2 text-red-400 hover:text-red-300 text-xs font-medium transition-colors">
                    <RefreshCw className="w-3.5 h-3.5" /> Retry
                  </button>
                </div>
              ) : here.isHost && !isStarted ? (
                <button
                  onClick={() => getSession().start()}
                  className="w-full bg-[#E50914] hover:bg-[#f6121d] text-white font-medium py-3 rounded-lg transition-colors"
                >
                  Start Watching
                </button>
              ) : (
                <div className="text-center py-4 space-y-2">
                  <div className="flex justify-center">
                    <Loader2 className="w-6 h-6 text-white/30 animate-[spin_3s_linear_infinite]" />
                  </div>
                  <p className="text-white text-sm font-medium">Waiting for host to start...</p>
                  <p className="text-white/30 text-xs">You&apos;ll be taken to the player automatically</p>
                </div>
              )}

              <div>
                <p className="text-white/40 text-xs mb-2 font-medium">
                  {displayMembers.length} {displayMembers.length === 1 ? "member" : "members"} in room
                </p>
                <MembersList members={displayMembers} />
              </div>

              <button onClick={handleLeave} className="w-full bg-white/5 hover:bg-white/10 border border-white/10 text-white/50 hover:text-white/80 font-medium py-3 rounded-lg transition-all flex items-center justify-center gap-2 text-sm">
                <LogOut className="w-4 h-4" /> Leave
              </button>
            </div>
          </div>
        ) : pending ? (
          /* ═══ STATE: PENDING (KNOCK) ═══ */
          <div className="bg-[#1a1a1a] border border-white/10 rounded-xl p-8 text-center space-y-6">
            <div className="relative w-16 h-16 mx-auto">
              <Loader2 className="w-16 h-16 text-[#E50914] animate-[spin_3s_linear_infinite]" />
              <div className="absolute inset-0 flex items-center justify-center">
                <Users className="w-6 h-6 text-[#E50914]" />
              </div>
            </div>
            
            <div className="space-y-2">
              <h2 className="text-white font-medium text-lg">Request Sent</h2>
              <p className="text-white/50 text-sm max-w-[250px] mx-auto">
                Waiting for {hostName} to let you in. The party is already in progress.
              </p>
            </div>

            <button onClick={handleCancelRequest} className="text-white/40 hover:text-white/70 text-sm transition-colors mt-4 inline-block">
              Cancel request
            </button>
          </div>
        ) : refusal ? (
          /* ═══ STATE: DECLINED ═══ */
          <div className="bg-[#1a1a1a] border border-white/10 rounded-xl p-8 text-center space-y-6">
            <XCircle className="w-16 h-16 text-white/20 mx-auto" />
            
            <div className="space-y-2">
              <h2 className="text-white font-medium text-lg">Request Declined</h2>
              <p className="text-white/50 text-sm max-w-[250px] mx-auto">
                {refusal}
              </p>
            </div>

            <button onClick={handleLeave} className="w-full bg-white/5 hover:bg-white/10 border border-white/10 text-white font-medium py-3 rounded-lg transition-all text-sm">
              Back to Home
            </button>
          </div>
        ) : (
          /* ═══ STATE: INITIAL (NAME ENTRY) ═══ */
          <div className="bg-[#1a1a1a] border border-white/10 rounded-xl overflow-hidden">
            {mediaPoster ? (
              <div className="relative h-40 overflow-hidden">
                <img src={mediaPoster} alt="" className="w-full h-full object-cover opacity-40" />
                <div className="absolute inset-0 bg-gradient-to-t from-[#1a1a1a] to-transparent" />
                <div className="absolute bottom-4 left-4">
                  <div className="flex items-center gap-2 mb-1">
                    {known?.status === 'started' && (
                      <span className="bg-[#E50914] text-white text-[10px] font-bold px-2 py-0.5 rounded-full uppercase tracking-wider">
                        Live Now
                      </span>
                    )}
                  </div>
                  <p className="text-white font-semibold text-lg leading-tight">{mediaTitle}</p>
                  <p className="text-white/40 text-xs mt-0.5">Hosted by {hostName}</p>
                </div>
              </div>
            ) : (
              <div className="p-5 border-b border-white/10">
                <div className="flex items-center gap-2 mb-2">
                  {known?.status === 'started' && (
                    <span className="bg-[#E50914] text-white text-[10px] font-bold px-2 py-0.5 rounded-full uppercase tracking-wider">
                      Live Now
                    </span>
                  )}
                </div>
                <p className="text-white font-semibold">{mediaTitle || "Watch Party"}</p>
                <p className="text-white/40 text-xs">Hosted by {hostName}</p>
              </div>
            )}

            <div className="p-5 space-y-5">
              <div className="bg-white/5 rounded-lg p-3 text-center">
                <p className="text-white/40 text-[10px] uppercase tracking-wider">Room Code</p>
                <p className="text-white text-2xl font-mono font-bold tracking-[0.2em]">{roomCode}</p>
              </div>

              <div>
                <p className="text-white/40 text-xs mb-2">{displayMembers.length} already watching</p>
                <MembersList members={displayMembers} />
              </div>

              {autoJoining ? (
                <div className="space-y-3 text-center">
                  <div className="flex items-center justify-center gap-3 py-3">
                    <Loader2 className="w-5 h-5 text-white/50 animate-spin" />
                    <p className="text-white/70 text-sm font-medium">
                      Joining as <span className="text-white font-bold">{name}</span>...
                    </p>
                  </div>
                  <button onClick={handleChangeName} className="text-white/30 hover:text-white/60 text-xs transition-colors">
                    Not you? Change name
                  </button>
                </div>
              ) : (
                <div className="space-y-3">
                  <p className="text-white/70 text-sm font-medium">Enter your name to join</p>
                  <input
                    type="text"
                    value={name}
                    onChange={(e) => setName(e.target.value.slice(0, 20))}
                    onKeyDown={(e) => e.key === "Enter" && handleJoin()}
                    placeholder="Your name"
                    autoFocus
                    className="w-full bg-zinc-900 border border-zinc-700 rounded-lg px-4 py-3 text-white text-sm focus:outline-none focus:border-white/50"
                  />
                  {error && (
                    <p className="text-[#E50914] text-xs flex items-center gap-1">
                      <AlertCircle className="w-3.5 h-3.5" /> {error}
                    </p>
                  )}
                  <button
                    onClick={handleJoin}
                    disabled={!name.trim()}
                    className="w-full bg-[#E50914] hover:bg-[#f6121d] disabled:opacity-50 text-white font-medium py-3 rounded-lg transition-colors flex items-center justify-center gap-2"
                  >
                    <Users className="w-4 h-4" /> {known?.status === 'started' ? 'Ask to Join' : 'Join Watch Party'}
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
