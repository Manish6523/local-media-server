"use client";

import { useState, useRef, useEffect, useCallback } from "react";
import { getSession } from "@/lib/party/session";

export interface VoicePeer {
  socketId: string;
  name: string;
  isMuted: boolean;
  isSpeaking: boolean;
  stream: MediaStream | null;
}

/** Over the party's own connection, whose seat says which party. Not kept for later: the next connection joins anew. */
function signal(event: string, data: object = {}): void {
  const socket = getSession().socket();
  if (socket.connected) socket.emit(event, data);
}

/** A browser refuses the whole list for one entry that it cannot use. */
function usable(servers: unknown): RTCIceServer[] {
  if (!Array.isArray(servers)) return [];
  return (servers as (RTCIceServer | null)[]).filter((s): s is RTCIceServer => {
    const urls = [s?.urls ?? []].flat();
    return urls.length > 0 && (!urls.some((u) => /^turns?:/.test(u)) || Boolean(s!.username && s!.credential));
  });
}

/** `isOnline`: the seat is there and the server knows it. */
export function useVoiceChat(isInRoom: boolean, isOnline: boolean) {
  const [isVoiceEnabled, setIsVoiceEnabled] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [voicePeers, setVoicePeers] = useState<VoicePeer[]>([]);
  const [micPermission, setMicPermission] = useState<
    "unknown" | "granted" | "denied"
  >("unknown");

  const localStreamRef = useRef<MediaStream | null>(null);
  const peerConnectionsRef = useRef<Map<string, RTCPeerConnection>>(new Map());
  const iceConfigRef = useRef<RTCConfiguration | null>(null);
  const audioElementsRef = useRef<Map<string, HTMLAudioElement>>(new Map());
  const analyserRef = useRef<AnalyserNode | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const speakingIntervalRef = useRef<ReturnType<typeof setInterval> | null>(
    null
  );
  const prevSpeakingRef = useRef(false);
  /** The request for the microphone that is under way. */
  const asking = useRef<object | null>(null);

  // For values used inside callbacks
  const isVoiceEnabledRef = useRef(false);

  useEffect(() => {
    isVoiceEnabledRef.current = isVoiceEnabled;
  }, [isVoiceEnabled]);

  // ── Fetch TURN config once ──────────────────────────────────
  useEffect(() => {
    fetch("/api/turn-config")
      .then((r) => r.json())
      .then((config) => {
        iceConfigRef.current = { iceServers: usable(config?.iceServers) };
        console.log("[Voice] TURN config loaded");
      })
      .catch((err) => console.error("[Voice] Failed to load TURN config:", err));
  }, []);

  // ── Create a peer connection for a specific peer ────────────
  const createPeerConnection = useCallback(
    (peerId: string, peerName: string): RTCPeerConnection => {
      peerConnectionsRef.current.get(peerId)?.close();
      const pc = new RTCPeerConnection(iceConfigRef.current || {});

      // Add local audio tracks to the connection
      if (localStreamRef.current) {
        localStreamRef.current.getAudioTracks().forEach((track) => {
          pc.addTrack(track, localStreamRef.current!);
        });
      }

      // When we receive remote audio
      pc.ontrack = (event) => {
        const [remoteStream] = event.streams;
        // Play remote audio via a hidden Audio element
        let audioEl = audioElementsRef.current.get(peerId);
        if (!audioEl) {
          audioEl = new Audio();
          audioEl.autoplay = true;
          audioElementsRef.current.set(peerId, audioEl);
        }
        audioEl.srcObject = remoteStream;

        // Update peer stream ref
        setVoicePeers((prev) =>
          prev.map((p) =>
            p.socketId === peerId ? { ...p, stream: remoteStream } : p
          )
        );
      };

      // ICE candidate found — send to peer via Socket.io
      pc.onicecandidate = (event) => {
        if (event.candidate) {
          signal("webrtc-ice-candidate", {
            targetSocketId: peerId,
            candidate: event.candidate,
          });
        }
      };

      // Log connection state changes
      pc.onconnectionstatechange = () => {
        console.log(
          `[Voice] Peer ${peerName} connection: ${pc.connectionState}`
        );
        if (pc.connectionState === "failed") {
          pc.close();
          peerConnectionsRef.current.delete(peerId);
        }
      };

      peerConnectionsRef.current.set(peerId, pc);
      return pc;
    },
    []
  );

  // ── Speaking detection setup ────────────────────────────────
  const startSpeakingDetection = useCallback(
    (stream: MediaStream) => {
      try {
        const audioContext = new AudioContext();
        const analyser = audioContext.createAnalyser();
        const source = audioContext.createMediaStreamSource(stream);
        source.connect(analyser);
        analyser.fftSize = 512;

        audioContextRef.current = audioContext;
        analyserRef.current = analyser;

        const dataArray = new Uint8Array(analyser.frequencyBinCount);

        speakingIntervalRef.current = setInterval(() => {
          analyser.getByteFrequencyData(dataArray);
          const average =
            dataArray.reduce((a, b) => a + b, 0) / dataArray.length;
          const speaking = average > 15;

          setIsSpeaking(speaking);

          if (speaking !== prevSpeakingRef.current) {
            prevSpeakingRef.current = speaking;
            signal("voice-speaking", { isSpeaking: speaking });
          }
        }, 100);
      } catch (err) {
        console.error("[Voice] Speaking detection failed:", err);
      }
    },
    []
  );

  const stopSpeakingDetection = useCallback(() => {
    if (speakingIntervalRef.current) {
      clearInterval(speakingIntervalRef.current);
      speakingIntervalRef.current = null;
    }
    if (audioContextRef.current) {
      audioContextRef.current.close().catch(() => {});
      audioContextRef.current = null;
    }
    analyserRef.current = null;
    setIsSpeaking(false);
    prevSpeakingRef.current = false;
  }, []);

  // ── Join voice chat ─────────────────────────────────────────
  const joinVoice = useCallback(async () => {
    if (asking.current || isVoiceEnabledRef.current) return;
    const own = (asking.current = {});
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          sampleRate: 48000,
        },
        video: false,
      });
      if (asking.current !== own) { // left meanwhile
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      asking.current = null;

      localStreamRef.current = stream;
      setMicPermission("granted");
      setIsVoiceEnabled(true);
      isVoiceEnabledRef.current = true;

      // Start speaking detection
      startSpeakingDetection(stream);

      // Tell other members we joined voice
      signal("voice-joined");

      console.log("[Voice] Joined voice chat, mic active");
    } catch (err) {
      if (asking.current !== own) return;
      asking.current = null;
      console.error("[Voice] Mic permission denied:", err);
      setMicPermission("denied");
    }
  }, [startSpeakingDetection]);

  /** From nobody any more. */
  const closePeers = useCallback(() => {
    peerConnectionsRef.current.forEach((pc) => pc.close());
    peerConnectionsRef.current.clear();
    audioElementsRef.current.forEach((el) => {
      el.srcObject = null;
    });
    audioElementsRef.current.clear();
    setVoicePeers([]);
  }, []);

  // ── Leave voice chat ────────────────────────────────────────
  const leaveVoice = useCallback(() => {
    // Stop local stream
    localStreamRef.current?.getTracks().forEach((t) => t.stop());
    localStreamRef.current = null;

    closePeers();

    // Stop speaking detection
    stopSpeakingDetection();

    setIsVoiceEnabled(false);
    isVoiceEnabledRef.current = false;
    setIsMuted(false);
    signal("voice-left");

    console.log("[Voice] Left voice chat");
  }, [closePeers, stopSpeakingDetection]);

  // ── Toggle mute ─────────────────────────────────────────────
  const toggleMute = useCallback(() => {
    if (!localStreamRef.current) return;
    const newMuted = !isMuted;
    localStreamRef.current.getAudioTracks().forEach((track) => {
      track.enabled = !newMuted;
    });
    setIsMuted(newMuted);
    signal("voice-mute-changed", { isMuted: newMuted });
  }, [isMuted]);

  // ── Handle incoming WebRTC signals via socket ───────────────
  useEffect(() => {
    if (!isInRoom) return;
    const socket = getSession().socket();

    const addPeer = (socketId: string, name: string) => {
      setVoicePeers((prev) => [
        ...prev.filter((p) => p.socketId !== socketId),
        { socketId, name, isMuted: false, isSpeaking: false, stream: null },
      ]);
    };

    // Both sides hear of it, so both know who calls: the lower id. If both called, neither would get through.
    const onPeerJoined = async ({
      socketId,
      name,
    }: {
      socketId: string;
      name: string;
    }) => {
      if (!isVoiceEnabledRef.current) return;
      addPeer(socketId, name);
      if (socketId < (socket.id ?? "")) return;
      console.log(`[Voice] ${name} joined voice — creating offer`);

      const pc = createPeerConnection(socketId, name);
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        if (peerConnectionsRef.current.get(socketId) === pc) signal("webrtc-offer", { targetSocketId: socketId, offer });
      } catch (err) {
        console.warn("[Voice] Offer failed:", err); // replaced or left meanwhile
      }
    };

    // We received an offer — send answer
    const onOffer = async ({
      fromSocketId,
      fromName,
      offer,
    }: {
      fromSocketId: string;
      fromName: string;
      offer: RTCSessionDescriptionInit;
    }) => {
      if (!isVoiceEnabledRef.current) return;
      console.log(`[Voice] Received offer from ${fromName}`);

      const pc = createPeerConnection(fromSocketId, fromName);
      addPeer(fromSocketId, fromName);
      try {
        await pc.setRemoteDescription(new RTCSessionDescription(offer));
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        if (peerConnectionsRef.current.get(fromSocketId) === pc) signal("webrtc-answer", { targetSocketId: fromSocketId, answer });
      } catch (err) {
        console.warn("[Voice] Answer failed:", err);
      }
    };

    // We received an answer
    const onAnswer = async ({
      fromSocketId,
      answer,
    }: {
      fromSocketId: string;
      answer: RTCSessionDescriptionInit;
    }) => {
      const pc = peerConnectionsRef.current.get(fromSocketId);
      try {
        await pc?.setRemoteDescription(new RTCSessionDescription(answer));
      } catch (err) {
        console.warn("[Voice] Answer not used:", err); // to an offer before this connection
      }
    };

    // ICE candidate received
    const onIceCandidate = async ({
      fromSocketId,
      candidate,
    }: {
      fromSocketId: string;
      candidate: RTCIceCandidateInit;
    }) => {
      const pc = peerConnectionsRef.current.get(fromSocketId);
      if (pc && candidate) {
        try {
          await pc.addIceCandidate(new RTCIceCandidate(candidate));
        } catch (err) {
          console.warn("[Voice] Failed to add ICE candidate:", err);
        }
      }
    };

    // Peer mute status changed
    const onMuteChanged = ({
      socketId,
      isMuted: peerMuted,
    }: {
      socketId: string;
      name: string;
      isMuted: boolean;
    }) => {
      setVoicePeers((prev) =>
        prev.map((p) =>
          p.socketId === socketId ? { ...p, isMuted: peerMuted } : p
        )
      );
    };

    // Peer speaking state changed
    const onSpeaking = ({
      socketId,
      isSpeaking: peerSpeaking,
    }: {
      socketId: string;
      isSpeaking: boolean;
    }) => {
      setVoicePeers((prev) =>
        prev.map((p) =>
          p.socketId === socketId ? { ...p, isSpeaking: peerSpeaking } : p
        )
      );
    };

    // Peer left voice
    const onPeerLeft = ({
      socketId,
      name,
    }: {
      socketId: string;
      name: string;
    }) => {
      console.log(`[Voice] ${name} left voice`);
      const pc = peerConnectionsRef.current.get(socketId);
      if (pc) {
        pc.close();
        peerConnectionsRef.current.delete(socketId);
      }
      const audioEl = audioElementsRef.current.get(socketId);
      if (audioEl) {
        audioEl.srcObject = null;
        audioElementsRef.current.delete(socketId);
      }
      setVoicePeers((prev) => prev.filter((p) => p.socketId !== socketId));
    };

    socket.on("voice-peer-joined", onPeerJoined);
    socket.on("webrtc-offer", onOffer);
    socket.on("webrtc-answer", onAnswer);
    socket.on("webrtc-ice-candidate", onIceCandidate);
    socket.on("voice-mute-changed", onMuteChanged);
    socket.on("voice-speaking", onSpeaking);
    socket.on("voice-peer-left", onPeerLeft);

    return () => {
      socket.off("voice-peer-joined", onPeerJoined);
      socket.off("webrtc-offer", onOffer);
      socket.off("webrtc-answer", onAnswer);
      socket.off("webrtc-ice-candidate", onIceCandidate);
      socket.off("voice-mute-changed", onMuteChanged);
      socket.off("voice-speaking", onSpeaking);
      socket.off("voice-peer-left", onPeerLeft);
    };
  }, [isInRoom, createPeerConnection]);

  // ── A new connection is somebody new to the others ──────────
  useEffect(() => {
    if (!isOnline || !isInRoom || !isVoiceEnabledRef.current) return;
    closePeers();
    signal("voice-joined");
  }, [isOnline, isInRoom, closePeers]);

  // ── Voice ends with the party, or with the page ─────────────
  useEffect(() => {
    if (!isInRoom) return;
    return () => {
      asking.current = null;
      if (isVoiceEnabledRef.current) leaveVoice();
    };
  }, [isInRoom, leaveVoice]);

  return {
    isVoiceEnabled,
    isMuted,
    isSpeaking,
    micPermission,
    voicePeers,
    joinVoice,
    leaveVoice,
    toggleMute,
  };
}
