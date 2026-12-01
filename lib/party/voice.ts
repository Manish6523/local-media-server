// Passes voice chat signals between members of one party. The sound itself goes from browser to browser.
import type { Server, Socket } from 'socket.io';

/** Where a connection sits. `others` are the connections of everyone else there. */
export interface VoiceSeat { code: string; name: string; others: string[] }

export interface VoiceParty {
  seatOf(socketId: string): VoiceSeat | null;
  socketsOf(code: string): string[];
}

type Payload = Record<string, unknown>;

const SDP_MAX = 64 * 1024;
const CANDIDATE_MAX = 2048;
/** Of the short fields beside a candidate. */
const FIELD_MAX = 256;

export function attachVoice(io: Server, party: VoiceParty): void {
  /** Who is in voice, and where, by socket id. */
  const joined = new Map<string, { code: string; name: string }>();

  function tell(to: string[], event: string, data: object): void {
    if (to.length) io.to(to).emit(event, data); // to nobody would be to everybody
  }

  /** Also when the seat is gone by now. */
  function left(socketId: string): void {
    const was = joined.get(socketId);
    if (!was) return;
    joined.delete(socketId);
    tell(party.socketsOf(was.code).filter((id) => id !== socketId), 'voice-peer-left', { socketId, name: was.name });
  }

  io.on('connection', (socket: Socket) => {
    /** Something a seated member says. */
    const hear = (event: string, run: (seat: VoiceSeat, p: Payload) => void) => {
      socket.on(event, (p: unknown) => {
        const seat = party.seatOf(socket.id);
        if (seat) run(seat, isPayload(p) ? p : {});
      });
    };

    const relay = (event: string, build: (seat: VoiceSeat, p: Payload) => Payload | null) => {
      hear(event, (seat, p) => {
        const to = p.targetSocketId;
        if (typeof to !== 'string' || !seat.others.includes(to)) return;
        const data = build(seat, p);
        if (data) tell([to], event, { fromSocketId: socket.id, ...data });
      });
    };

    relay('webrtc-offer', ({ name }, p) => {
      const offer = description(p.offer, 'offer');
      return offer && { fromName: name, offer };
    });
    relay('webrtc-answer', (_seat, p) => {
      const answer = description(p.answer, 'answer');
      return answer && { answer };
    });
    relay('webrtc-ice-candidate', (_seat, p) => {
      const c = candidate(p.candidate);
      return c && { candidate: c };
    });

    hear('voice-joined', ({ code, name, others }) => {
      if (joined.get(socket.id)?.code !== code) left(socket.id);
      joined.set(socket.id, { code, name });
      tell(others, 'voice-peer-joined', { socketId: socket.id, name });
    });
    hear('voice-mute-changed', ({ name, others }, p) => {
      tell(others, 'voice-mute-changed', { socketId: socket.id, name, isMuted: p.isMuted === true });
    });
    hear('voice-speaking', ({ others }, p) => {
      tell(others, 'voice-speaking', { socketId: socket.id, isSpeaking: p.isSpeaking === true });
    });
    socket.on('voice-left', () => left(socket.id));
    socket.on('disconnect', () => left(socket.id));
  });
}

function isPayload(v: unknown): v is Payload {
  return typeof v === 'object' && v !== null;
}

function description(v: unknown, type: 'offer' | 'answer'): Payload | null {
  if (!isPayload(v) || v.type !== type || typeof v.sdp !== 'string' || v.sdp.length > SDP_MAX) return null;
  return { type, sdp: v.sdp };
}

function candidate(v: unknown): Payload | null {
  if (!isPayload(v) || typeof v.candidate !== 'string' || v.candidate.length > CANDIDATE_MAX) return null;
  return {
    candidate: v.candidate, sdpMid: field(v.sdpMid), sdpMLineIndex: Number.isSafeInteger(v.sdpMLineIndex) ? v.sdpMLineIndex : null,
    usernameFragment: field(v.usernameFragment),
  };
}

function field(v: unknown): string | null {
  return typeof v === 'string' && v.length <= FIELD_MAX ? v : null;
}
