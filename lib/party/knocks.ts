// Who waits at the door of a started party. One knock per socket.
import type { Claim } from './claims';
import type { JoinRequest } from './room';

export interface Knock extends JoinRequest { code: string; socketId: string; expiresAt: number; claim: Claim | null }

export class Knocks {
  private readonly bySocket = new Map<string, Knock>();

  add(k: Knock): void {
    this.bySocket.set(k.socketId, k);
  }

  remove(k: Knock): void {
    if (this.bySocket.get(k.socketId) === k) this.bySocket.delete(k.socketId);
  }

  move(k: Knock, socketId: string): void {
    this.remove(k);
    k.socketId = socketId;
    this.add(k);
  }

  ofSocket(socketId: string): Knock | undefined {
    return this.bySocket.get(socketId);
  }

  /** In the order they came. */
  ofRoom(code: string): Knock[] {
    return [...this.bySocket.values()].filter((k) => k.code === code).sort((a, b) => a.expiresAt - b.expiresAt);
  }

  clear(): void {
    this.bySocket.clear();
  }
}
