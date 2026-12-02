import test from 'node:test';
import assert from 'node:assert/strict';
import type os from 'node:os';
import { inviteOrigin, pickLanAddress } from '../../lib/party/lan';

const v4 = (address: string, internal = false): os.NetworkInterfaceInfo => ({
  address, netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal, cidr: `${address}/24`,
});
const v6 = (address: string): os.NetworkInterfaceInfo => ({
  address, netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', mac: '00:00:00:00:00:00', internal: false, cidr: `${address}/64`, scopeid: 0,
});

test('the Wi-Fi address, not the ones of docker and its bridges', () => {
  assert.equal(pickLanAddress({ docker0: [v4('172.17.0.1')], 'br-x': [v4('172.20.0.1')], wlp0: [v4('192.168.1.97')] }), '192.168.1.97');
});

test('none: null, never localhost', () => {
  assert.equal(pickLanAddress({}), null);
  assert.equal(pickLanAddress({ lo: [v4('127.0.0.1', true)], docker0: [v4('172.17.0.1')] }), null);
  assert.equal(pickLanAddress({ wlp0: [v6('fe80::1')] }), null);
});

test('every virtual kind is skipped, whatever its case or position in the list', () => {
  const skipped = ['docker0', 'br-1a2b', 'veth12', 'virbr0', 'vmnet8', 'vEthernet (WSL)', 'tun0', 'tap0', 'tailscale0'];
  assert.equal(pickLanAddress(Object.fromEntries(skipped.map((n, i) => [n, [v4(`10.0.${i}.1`)]]))), null);
  assert.equal(pickLanAddress({ ...Object.fromEntries(skipped.map((n, i) => [n, [v4(`10.0.${i}.1`)]])), eth0: [v4('10.1.1.5')] }), '10.1.1.5');
  assert.equal(pickLanAddress({ 'VETH9': [v4('10.9.9.9')], 'Wi-Fi': [v4('192.168.0.4')] }), '192.168.0.4');
});

test('a private address goes before a public or link-local one', () => {
  assert.equal(pickLanAddress({ eth0: [v4('169.254.3.3')], wlan0: [v4('192.168.1.20')] }), '192.168.1.20');
  assert.equal(pickLanAddress({ eth0: [v4('84.12.1.2')], wlan0: [v4('10.0.0.7')] }), '10.0.0.7');
  assert.equal(pickLanAddress({ eth0: [v4('84.12.1.2')] }), '84.12.1.2');
  assert.equal(pickLanAddress({ eth0: [undefined as never, v4('172.16.4.4')] }), '172.16.4.4');
});

test('the invite origin: the LAN address with the port the page reached the server on, also when opened on localhost', () => {
  assert.equal(inviteOrigin({ lan: '192.168.1.97', port: '2886', page: 'http://localhost:2886' }), 'http://192.168.1.97:2886');
  assert.equal(inviteOrigin({ lan: '192.168.1.97', port: '2890', page: 'http://127.0.0.1:2890' }), 'http://192.168.1.97:2890');
  assert.equal(inviteOrigin({ lan: '192.168.1.97', port: '80', page: 'http://localhost' }), 'http://192.168.1.97');
  // Opened on an address others can reach already: that one.
  assert.equal(inviteOrigin({ lan: '192.168.1.97', port: '2886', page: 'http://192.168.1.50:2886' }), 'http://192.168.1.50:2886');
  // No LAN address: on localhost there is nothing to give, elsewhere the page's own.
  assert.equal(inviteOrigin({ lan: null, port: '2886', page: 'http://localhost:2886' }), null);
  assert.equal(inviteOrigin({ lan: null, port: '2886', page: 'http://[::1]:2886' }), null);
  assert.equal(inviteOrigin({ lan: null, port: '2886', page: 'http://media.home:2886' }), 'http://media.home:2886');
});

test('a page opened on 0.0.0.0 or [::] is like localhost: the LAN address', () => {
  assert.equal(inviteOrigin({ lan: '192.168.1.97', port: '2886', page: 'http://0.0.0.0:2886' }), 'http://192.168.1.97:2886');
  assert.equal(inviteOrigin({ lan: '192.168.1.97', port: '2886', page: 'http://[::]:2886' }), 'http://192.168.1.97:2886');
  assert.equal(inviteOrigin({ lan: null, port: '2886', page: 'http://0.0.0.0:2886' }), null);
});
