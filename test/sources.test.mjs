// Each server's status feed is read into the same shape: online, players, checkedAt, details.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SERVERS } from '../lib/sources.js';

const server = (id) => SERVERS.find((s) => s.id === id);
const fails = (id, feed) => assert.throws(() => server(id).read(feed));

test('every server has a unique id and one-letter code', () => {
  assert.equal(new Set(SERVERS.map((s) => s.id)).size, SERVERS.length);
  assert.equal(new Set(SERVERS.map((s) => s.code)).size, SERVERS.length);
  for (const s of SERVERS) assert.match(s.code, /^[a-z]$/);
});

test('Rejacked', () => {
  const r = server('rejacked').read({ status: { online: true, playersOnline: 5, checkedAt: '2026-11-18T10:00:00Z' }, launcher: { latestVersion: '0.5.0' } }, Date.parse('2026-11-18T10:01:00Z'));
  assert.deepEqual([r.online, r.players, r.checkedAt], [true, 5, '2026-11-18T10:00:00Z']);
  assert.deepEqual(r.details, [{ label: 'World', value: 'Recursion' }], 'its launcher version is left out');
  fails('rejacked', {});
  fails('rejacked', { status: { online: true, playersOnline: -1 } });
  // When the server is down the count is null.
  const down = server('rejacked').read({ status: { online: false, playersOnline: null, checkedAt: '2026-11-18T16:53:58Z' } }, Date.parse('2026-11-18T16:54:30Z'));
  assert.deepEqual([down.online, down.players], [false, 0]);
});

test('MxO Revived: anything but "live" is maintenance, with nobody on', () => {
  assert.deepEqual(server('revived').read({ status: 'live', onlinePlayers: 4 }).players, 4);
  const down = server('revived').read({ status: 'maintenance' });
  assert.deepEqual([down.online, down.players, down.details[0]], [false, 0, { label: 'Status', value: 'maintenance' }]);
  fails('revived', { status: 'live' });
  fails('revived', {});
});

test('MxOEmu: worlds and districts are added up', () => {
  const r = server('mxoemu').read({ servers: [{ name: 'Reality', status: 1, numPlayers: 3, districts: { Richland: 2, Downtown: 1 } }] });
  assert.deepEqual([r.online, r.players], [true, 3]);
  assert.deepEqual(r.details, [{ label: 'World', value: 'Reality' }, { label: 'Districts', value: 'Richland 2, Downtown 1' }]);
  const off = server('mxoemu').read({ servers: [{ name: 'Reality', status: 0, numPlayers: 7 }] });
  assert.deepEqual([off.online, off.players], [false, 0]);
  fails('mxoemu', { servers: [] });
  const two = server('mxoemu').read({ servers: [{ name: 'Reality', status: 1, numPlayers: 0 }, { name: 'Phosphor', status: 1, numPlayers: 3 }] });
  assert.deepEqual([two.online, two.players], [true, 3]);
  const reality = { name: 'Reality', players: 0 };
  assert.deepEqual(two.details, [{ label: 'Worlds', value: 'Reality 0, Phosphor 3', worlds: [reality, { name: 'Phosphor', players: 3 }] }]);
  const one = server('mxoemu').read({ servers: [{ name: 'Reality', status: 0, numPlayers: 9 }, { name: 'Phosphor', status: 1, numPlayers: 2 }] });
  assert.deepEqual([one.online, one.players], [true, 2]);
  assert.deepEqual(one.details[0].value, 'Reality down, Phosphor 2');
  assert.deepEqual(one.details[0].worlds[0], { name: 'Reality', players: null });
  assert.deepEqual([two.partlyDown, one.partlyDown, off.partlyDown], [undefined, true, undefined], 'only while another world is up');
});

test('MxOEmu: the worlds keep their order whatever order the feed lists them in', () => {
  const value = (...servers) => server('mxoemu').read({ servers }).details[0].value;
  const [reality, phosphor, neon] = ['Reality', 'Phosphor', 'Neon'].map((name) => ({ name, status: 1, numPlayers: name.length }));
  assert.equal(value(phosphor, reality), 'Reality 7, Phosphor 8');
  assert.equal(value(neon, phosphor, reality), 'Reality 7, Phosphor 8, Neon 4', 'a world it does not know yet comes last');
});

test('MxOEmu: a world that is up without a count is refused, as a missing count is not zero', () => {
  fails('mxoemu', { servers: [{ name: 'Reality', status: 1 }] });
  fails('mxoemu', { servers: [{ name: 'Reality', status: 1, numPlayers: 2 }, { name: 'Phosphor', status: 1, numPlayers: '3' }] });
  assert.equal(server('mxoemu').read({ servers: [{ name: 'Reality', status: 1, numPlayers: 2 }, { name: 'Phosphor', status: 0 }] }).players, 2);
});

test('openMXO: only the state and the length of the list are read', () => {
  const r = server('openmxo').read({ state: 'live', ageMs: 2000, updatedUnixMs: Date.now(), players: [{ name: 'someone', x: 1 }, {}] });
  assert.deepEqual([r.online, r.players], [true, 2]);
  assert.ok(!JSON.stringify(r).includes('someone'));
  assert.deepEqual(server('openmxo').read({ state: 'stopped', players: [] }).online, false);
  fails('openmxo', { state: 'live', ageMs: 40_000, players: [] }); // stale
  fails('openmxo', { state: 'unavailable', players: [] });
  fails('openmxo', { state: 'live' });
});

test('an online reading from a status page whose own time stopped moving counts as no answer', () => {
  const at = Date.parse('2026-11-21T22:00:00Z');
  const minutes = (n) => at + n * 60_000;
  const rejacked = { status: { online: true, playersOnline: 12, checkedAt: '2026-11-21T22:00:00Z' } };
  const revived = { status: 'live', onlinePlayers: 20, checkedAt: '2026-11-21T22:00:00Z' };
  // Five minutes off, either way, is still live.
  assert.equal(server('rejacked').read(rejacked, minutes(5)).players, 12);
  assert.equal(server('revived').read(revived, minutes(-5)).players, 20);
  // Older is refused, with the time it stopped.
  assert.throws(() => server('rejacked').read(rejacked, minutes(6)), (err) => err.message === 'the status page stopped updating' && err.since === at);
  assert.throws(() => server('revived').read(revived, minutes(30)), /the status page stopped updating/);
  // A clock far ahead is refused too.
  assert.throws(() => server('revived').read(revived, minutes(-10)), /the status page's clock is ahead/);
});

test('what a stale status page cannot distort is kept', () => {
  const later = Date.parse('2026-11-21T23:00:00Z');
  // Offline counts nobody, so it stays offline.
  assert.equal(server('revived').read({ status: 'maintenance', checkedAt: '2026-11-21T22:00:00Z' }, later).online, false);
  assert.equal(server('rejacked').read({ status: { online: false, playersOnline: null, checkedAt: '2026-11-21T22:00:00Z' } }, later).online, false);
  // Without a zone or a time there is nothing to judge.
  assert.equal(server('revived').read({ status: 'live', onlinePlayers: 3, checkedAt: '2026-11-21T22:00:00' }, later).players, 3);
  assert.equal(server('revived').read({ status: 'live', onlinePlayers: 3 }, later).players, 3);
});
