// Voice signals pass between members of one party and nobody else.
import assert from 'node:assert/strict';
import { on, party, sleep, type Client, type S } from './sockets';

const offer = { type: 'offer', sdp: 'v=0 offer' };
const answer = { type: 'answer', sdp: 'v=0 answer' };
const candidate = { candidate: 'candidate:1 1 udp 1 192.168.1.2 5000 typ host', sdpMid: '0', sdpMLineIndex: 0, usernameFragment: 'abcd' };
const id = (c: Client) => c.socket.id as string;
const QUIET = 120;

async function twoParties(s: S) {
  const a = await party(s);
  const b = await party(s);
  const outsider = await s.client();
  return { host: a.host, guest: a.guest, code: a.code, other: b.host, otherCode: b.code, outsider };
}

on('offers, answers and candidates reach the member they are for, with the name the room knows', async (s) => {
  const { host, guest } = await twoParties(s);
  guest.socket.emit('webrtc-offer', { targetSocketId: id(host), offer, fromName: 'Somebody else' });
  assert.deepEqual(await host.receive('webrtc-offer'), { fromSocketId: id(guest), fromName: 'Guest 0', offer });
  host.socket.emit('webrtc-answer', { targetSocketId: id(guest), answer });
  assert.deepEqual(await guest.receive('webrtc-answer'), { fromSocketId: id(host), answer });
  host.socket.emit('webrtc-ice-candidate', { targetSocketId: id(guest), candidate });
  assert.deepEqual(await guest.receive('webrtc-ice-candidate'), { fromSocketId: id(host), candidate });
});

on('not to another party, not from outside, not to oneself, not to a whole room', async (s) => {
  const { host, guest, code, other, otherCode, outsider } = await twoParties(s);
  for (const targetSocketId of [id(other), id(outsider), id(host), code, otherCode, undefined, 7, null]) {
    host.socket.emit('webrtc-offer', { targetSocketId, offer });
    host.socket.emit('webrtc-answer', { targetSocketId, answer });
    host.socket.emit('webrtc-ice-candidate', { targetSocketId, candidate });
  }
  for (const c of [other, outsider]) {
    c.socket.emit('webrtc-offer', { targetSocketId: id(guest), roomCode: code, offer });
    c.socket.emit('voice-joined', { roomCode: code });
    c.socket.emit('voice-mute-changed', { roomCode: code, isMuted: true });
    c.socket.emit('voice-speaking', { roomCode: code, isSpeaking: true });
    c.socket.emit('voice-left', { roomCode: code });
  }
  await sleep(QUIET);
  for (const c of [host, guest, other, outsider]) {
    assert.deepEqual(c.events.filter((e) => /^(webrtc|voice)/.test(e.event)), []);
  }
});

on('joined, muted, speaking and left reach the others of the room', async (s) => {
  const { host, guest, other } = await twoParties(s);
  host.socket.emit('voice-joined', {});
  guest.socket.emit('voice-joined', {});
  assert.deepEqual(await host.receive('voice-peer-joined'), { socketId: id(guest), name: 'Guest 0' });
  assert.deepEqual(await guest.receive('voice-peer-joined'), { socketId: id(host), name: 'Host' }, 'who comes hears who is there');
  guest.socket.emit('voice-mute-changed', { isMuted: true });
  assert.deepEqual(await host.receive('voice-mute-changed'), { socketId: id(guest), name: 'Guest 0', isMuted: true });
  guest.socket.emit('voice-speaking', { isSpeaking: 'yes' });
  assert.deepEqual(await host.receive('voice-speaking'), { socketId: id(guest), isSpeaking: false });
  guest.socket.emit('voice-left', {});
  assert.deepEqual(await host.receive('voice-peer-left'), { socketId: id(guest), name: 'Guest 0' });
  await sleep(QUIET);
  assert.deepEqual(guest.events.filter((e) => e.event.startsWith('voice')).map((e) => e.event), ['voice-peer-joined']);
  assert.deepEqual(other.events.filter((e) => e.event.startsWith('voice')), []);
});

on('who was in voice and is gone has left it: by a drop, by leaving the party, by taking another seat', async (s) => {
  const { host, code } = await party(s, { guests: 0 });
  const left = () => host.got<{ socketId: string }>('voice-peer-left').map((x) => x.socketId);
  const [drops, leaves, moves, silent] = [await s.client(), await s.client(), await s.client(), await s.client()];
  for (const c of [drops, leaves, moves, silent]) await c.join(code);
  for (const c of [host, drops, leaves, moves]) c.socket.emit('voice-joined', {});
  await host.until(() => host.got('voice-peer-joined').length === 3);
  const dropId = id(drops);
  drops.socket.disconnect();
  await host.until(() => left().includes(dropId));
  await leaves.ask('party:leave');
  leaves.socket.emit('voice-left', {}); // as the page does when it goes
  await host.until(() => left().includes(id(leaves)));
  await moves.create();
  moves.socket.emit('voice-joined', {});
  await host.until(() => left().includes(id(moves)));
  silent.socket.disconnect();
  await sleep(QUIET);
  assert.equal(left().length, 3, 'once each, and only who was in voice');
});

on('whatever is too large or not what it should be is dropped, and harms nobody', async (s) => {
  const { host, guest } = await twoParties(s);
  const to = { targetSocketId: id(guest) };
  const send = (event: string, ...args: unknown[]) => host.socket.emit(event, ...args);
  send('webrtc-offer', { ...to, offer: { type: 'offer', sdp: 'x'.repeat(64 * 1024 + 1) } });
  send('webrtc-offer', { ...to, offer: { type: 'rollback', sdp: '' } });
  send('webrtc-offer', { ...to, offer: answer });
  send('webrtc-offer', { ...to, offer: { type: 'offer', sdp: 5 } });
  send('webrtc-offer', { ...to });
  send('webrtc-offer', null);
  send('webrtc-offer');
  send('webrtc-offer', 'x', () => {});
  send('webrtc-answer', { ...to, answer: offer });
  send('webrtc-ice-candidate', { ...to, candidate: { candidate: 'x'.repeat(2049) } });
  send('webrtc-ice-candidate', { ...to, candidate: 'x' });
  for (const event of ['voice-joined', 'voice-left', 'voice-mute-changed', 'voice-speaking']) { send(event); send(event, null); }
  await sleep(QUIET);
  assert.deepEqual(guest.got('webrtc-offer').concat(guest.got('webrtc-answer'), guest.got('webrtc-ice-candidate')), []);
  send('webrtc-offer', { ...to, offer: { ...offer, sdp: 'x'.repeat(64 * 1024), extra: 'y'.repeat(1000) } });
  assert.deepEqual(Object.keys((await guest.receive<{ offer: object }>('webrtc-offer')).offer).sort(), ['sdp', 'type']);
  send('webrtc-ice-candidate', { ...to, candidate: { candidate: 'c', sdpMid: 'x'.repeat(300), sdpMLineIndex: 'x' } });
  assert.deepEqual(await guest.receive('webrtc-ice-candidate'), { fromSocketId: id(host), candidate: { candidate: 'c', sdpMid: null, sdpMLineIndex: null, usernameFragment: null } });
});


on('each two in voice hear of each other once, however they come, and those who are not in voice hear nothing', async (s) => {
  const { host, guests } = await party(s, { guests: 3 });
  const [a, b, quiet] = guests;
  const heard = (c: Client) => c.got<{ socketId: string }>('voice-peer-joined').map((x) => x.socketId).sort();
  for (const c of [host, a, b]) c.socket.emit('voice-joined', {});
  await sleep(QUIET);
  for (const c of [host, a, b]) assert.deepEqual(heard(c), [host, a, b].filter((x) => x !== c).map(id).sort());
  assert.deepEqual(heard(quiet), []);
  a.socket.emit('voice-joined', {}); // anew, on the same connection
  await sleep(QUIET);
  assert.deepEqual([heard(a).length, heard(host).length, heard(b).length], [4, 3, 3]);
});

on('who sends without end is not heard for a while; a full room setting up is', async (s) => {
  const { host, guest, other } = await twoParties(s);
  const got = () => host.got('webrtc-ice-candidate').length;
  for (let i = 0; i < 800; i++) guest.socket.emit('webrtc-ice-candidate', { targetSocketId: id(host), candidate });
  await host.until(() => got() === 800);
  for (let i = 0; i < 1000; i++) guest.socket.emit('webrtc-ice-candidate', { targetSocketId: id(host), candidate });
  await guest.ask('party:ping');
  await sleep(QUIET);
  assert.ok(got() >= 900 && got() <= 1100, `${got()}`);
  assert.ok(guest.socket.connected);
  const before = got();
  guest.socket.emit('voice-speaking', { isSpeaking: true });
  host.socket.emit('voice-speaking', { isSpeaking: true });
  await guest.receive('voice-speaking');
  await sleep(QUIET);
  assert.deepEqual([host.got('voice-speaking').length, got(), other.got('webrtc-ice-candidate').length], [0, before, 0], 'one limit for all, each has its own');
}, { timeout: 20_000 });
