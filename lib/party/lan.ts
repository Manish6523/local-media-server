// The address other devices at home reach this server on.
import type os from 'os';

/** Interfaces of containers, virtual machines and VPNs: nobody at home reaches the server there. */
const VIRTUAL = /^(docker|br-|veth|virbr|vmnet|vEthernet|tun|tap|tailscale)/i;

const isPrivate = (a: string) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a);
const isLinkLocal = (a: string) => a.startsWith('169.254.');

/** An IPv4 address of a real interface, a private one first. Null when there is none. */
export function pickLanAddress(interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]>): string | null {
  const found: string[] = [];
  for (const [name, list] of Object.entries(interfaces)) {
    if (VIRTUAL.test(name) || !list) continue;
    for (const i of list) if (i && i.family === 'IPv4' && !i.internal) found.push(i.address);
  }
  return found.find(isPrivate) ?? found.find((a) => !isLinkLocal(a)) ?? found[0] ?? null;
}

const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|::1|0\.0\.0\.0|\[::\]|::)$/i;

/**
 * Where an invite points. A page opened on this computer's own name (localhost) gets the LAN address with the port the
 * server answered on; a page opened on an address others reach already keeps it. Null: there is nothing others can open.
 */
export function inviteOrigin({ lan, port, page }: { lan: string | null; port: string; page: string }): string | null {
  const url = new URL(page);
  if (!LOOPBACK.test(url.hostname)) return url.origin;
  if (lan === null) return null;
  const isDefault = (url.protocol === 'http:' && port === '80') || (url.protocol === 'https:' && port === '443') || port === '';
  return `${url.protocol}//${lan}${isDefault ? '' : `:${port}`}`;
}
