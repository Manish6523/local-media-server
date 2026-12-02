"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import MediaPlayer from "@/components/Player/MediaPlayer";
import ChatPanel from "@/components/WatchParty/ChatPanel";
import SyncOverlay from "@/components/WatchParty/SyncOverlay";
import JoinRequestToast from "@/components/WatchParty/JoinRequestToast";
import { useWatchParty } from "@/hooks/useWatchParty";
import { usePartyCommands, usePartyController } from "@/hooks/usePartyPlayer";
import { useVoiceChat } from "@/hooks/useVoiceChat";
import { getSession } from "@/lib/party/session";
import { VideoAdapter } from "@/lib/party/videoAdapter";

import type { MediaEntry } from "@/lib/db";

const MEDIA_RETRY = 2000;

function Notice({ text, action }: { text: string; action?: { label: string; run(): void } }) {
  return (
    <div className="fixed inset-0 bg-black flex items-center justify-center">
      <div className="text-center">
        <p className="text-white/60 text-lg mb-4">{text}</p>
        {action && (
          <button onClick={action.run} className="block mx-auto mb-3 text-[#E50914] hover:text-[#f6121d] transition-colors">
            {action.label}
          </button>
        )}
        <Link href="/" className="text-[#E50914] hover:text-[#f6121d] transition-colors">
          ← Go back home
        </Link>
      </div>
    </div>
  );
}

/** The title of that id. Asked for again while the server cannot be reached. */
function useMedia(id: number | null): { media: (MediaEntry & { exactDuration?: number }) | null; error: string | null } {
  const [media, setMedia] = useState<(MediaEntry & { exactDuration?: number }) | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (id === null) return;
    let isOver = false;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const response = await fetch(`/api/media?id=${id}`);
        if (isOver) return;
        if (response.status === 404) {
          setError("Media not found");
          return;
        }
        if (!response.ok) throw new Error(String(response.status));
        const data = await response.json();
        if (isOver) return;
        setMedia(data);
        setError(null);
      } catch {
        if (!isOver) timer = setTimeout(load, MEDIA_RETRY);
      }
    };
    load();
    return () => {
      isOver = true;
      clearTimeout(timer);
    };
  }, [id]);

  return { media, error };
}

export default function WatchPartyPage() {
  const params = useParams();
  const router = useRouter();
  const roomCode = (params.roomCode as string).toUpperCase();

  const { connection, room, members, messages, requests, notice, ended, timeline } = useWatchParty();
  const here = room?.code === roomCode ? room : null;
  const isHost = here?.isHost ?? false;

  const [adapter] = useState(() => new VideoAdapter({ canChangeRate: true }));
  const { blocked, cannotPlay, missing, unblock, delayMs, setDelay } = usePartyController(adapter);
  const { playing, onCommand } = usePartyCommands(timeline);
  const { media, error } = useMedia(here && here.mediaId > 0 ? here.mediaId : null);

  // Closed at first on small screens. Nothing of it is in the server's page.
  const [isChatOpen, setIsChatOpen] = useState(() => typeof window === "undefined" || window.innerWidth >= 768);
  const [unreadCount, setUnreadCount] = useState(0);
  const prevMsgCount = useRef(0);

  // Track unread messages when sidebar is closed
  useEffect(() => {
    if (!isChatOpen && messages.length > prevMsgCount.current) {
      setUnreadCount((c) => c + (messages.length - prevMsgCount.current));
    }
    prevMsgCount.current = messages.length;
  }, [messages.length, isChatOpen]);

  const toggleChat = useCallback(() => {
    setIsChatOpen((prev) => {
      if (!prev) setUnreadCount(0);
      return !prev;
    });
  }, []);

  // ── The seat ───────────────────────────────────────────────────
  const resume = useCallback(() => { getSession().resume(roomCode); }, [roomCode]);

  useEffect(() => {
    let isOver = false;
    getSession().resume(roomCode).then((ack) => {
      if (!isOver && ack.error === "noSeat") router.replace(`/join/${roomCode}`);
    });
    return () => { isOver = true; };
  }, [roomCode, router]);

  // Lost while watching, or not started yet: the join page knows what to do.
  const belongsInLobby = ended === "noSeat" || here?.status === "waiting";
  useEffect(() => {
    if (belongsInLobby) router.replace(`/join/${roomCode}`);
  }, [belongsInLobby, roomCode, router]);

  const leave = useCallback(() => {
    getSession().leave();
    if (window.history.length > 1) router.back();
    else router.push("/");
  }, [router]);

  // ── Voice ──────────────────────────────────────────────────────
  const {
    isVoiceEnabled,
    isMuted: voiceMuted,
    isSpeaking,
    micPermission,
    voicePeers,
    joinVoice,
    leaveVoice,
    toggleMute: toggleVoiceMute,
  } = useVoiceChat(here !== null, connection === "online");

  // V key to toggle voice mute (M is used for video mute)
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.tagName === "INPUT" || (e.target as HTMLElement)?.tagName === "TEXTAREA") return;
      if (e.key === "v" || e.key === "V") {
        if (isVoiceEnabled) {
          e.preventDefault();
          toggleVoiceMute();
        }
      }
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [isVoiceEnabled, toggleVoiceMute]);

  const memberCount = members.length;
  /** The same object until something it holds changes: the player is rendered anew only then. */
  const watchPartyMode = useMemo(() => ({
    isHost,
    adapter,
    playing,
    onCommand,
    onLeave: leave,
    memberCount,
    unreadCount,
    isChatOpen,
    onToggleChat: toggleChat,
    delayMs,
    onDelay: setDelay,
  }), [isHost, adapter, playing, onCommand, leave, memberCount, unreadCount, isChatOpen, toggleChat, delayMs, setDelay]);

  const continueNow = useCallback(() => onCommand({ type: "continue" }), [onCommand]);
  const waitForEveryone = useCallback(() => onCommand({ type: "waitForAll" }), [onCommand]);
  const makeHost = useCallback((memberId: string) => getSession().handOver(memberId), []);

  if (ended === "ended") return <Notice text="This watch party has ended." />;
  if (ended === "replaced") {
    return <Notice text="This watch party is open in another tab." action={{ label: "Use this tab", run: resume }} />;
  }
  if (ended === "update") {
    return <Notice text="VidLock was updated." action={{ label: "Reload", run: () => window.location.reload() }} />;
  }
  if (error) return <Notice text={error} />;

  if (!here || here.status === "waiting" || !media) {
    return (
      <div className="fixed inset-0 bg-black flex items-center justify-center">
        <div className="w-14 h-14 border-[3px] border-white/30 border-t-white rounded-full animate-spin" />
      </div>
    );
  }

  return (
    <div data-fullscreen-root="true" className="fixed inset-0 w-full h-full bg-black flex overflow-hidden">
      {/* Video Cinema Container: Resizes smoothly when Watch Party sidebar is toggled */}
      <div className="flex-1 relative h-full min-w-0 transition-all duration-300">
        <MediaPlayer
          key={media.id}
          mediaId={String(media.id)}
          title={media.title}
          type={media.type}
          season={media.season}
          episodeStart={media.episode_start}
          episodeEnd={media.episode_end}
          filename={media.filename}
          exactDuration={media.exactDuration || 0}
          watchPartyMode={watchPartyMode}
        />

        {(cannotPlay || missing) && (
          <div className="absolute inset-0 z-30 flex items-center justify-center bg-black pointer-events-none">
            <p className="text-white/60 text-lg px-6 text-center">
              {cannotPlay ? "This device can't play this file yet" : "This file is not available right now"}
            </p>
          </div>
        )}

        {/* Sync Overlay */}
        <SyncOverlay
          visible={timeline?.gathering ?? false}
          waitingMembers={members.filter((m) => m.waitingFor).map((m) => m.name)}
          onContinue={isHost ? continueNow : undefined}
        />

        {blocked && (
          <div className="absolute inset-0 z-50 flex items-center justify-center bg-black/60">
            <button
              onClick={unblock}
              className="bg-white hover:bg-white/90 text-black font-bold px-8 py-3.5 rounded-full transition-all"
            >
              Tap to join playback
            </button>
          </div>
        )}

        {/* Knock-to-join Host Toast */}
        <JoinRequestToast
          requests={requests}
          notice={notice}
          onApprove={(requestId) => getSession().approve(requestId)}
          onDecline={(requestId) => getSession().decline(requestId)}
        />
      </div>

      {/* Docked Watch Party Cinema Sidebar (Desktop: Side-by-side dock; Mobile: Slide-over drawer) */}
      <ChatPanel
        isOpen={isChatOpen}
        onClose={() => setIsChatOpen(false)}
        members={members}
        messages={messages}
        onSendMessage={(text) => getSession().chat(text)}
        isConnected={connection === "online"}
        roomCode={roomCode}
        isHost={isHost}
        isVoiceEnabled={isVoiceEnabled}
        isMuted={voiceMuted}
        isSpeaking={isSpeaking}
        micPermission={micPermission}
        voicePeers={voicePeers}
        onJoinVoice={joinVoice}
        onLeaveVoice={leaveVoice}
        onToggleMute={toggleVoiceMute}
        myName={members.find((m) => m.id === here.memberId)?.name}
        onMakeHost={makeHost}
        onWaitForEveryone={waitForEveryone}
      />
    </div>
  );
}
