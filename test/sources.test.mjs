// Each server's status feed is read into the same shape: online, players, checkedAt, details.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SERVERS, readAll } from '../lib/sources.js';

const server = (id) => SERVERS.find((s) => s.id === id);
const fails = (id, feed) => assert.throws(() => server(id).read(feed));

const unique = (values) => new Set(values).size === values.length;

test('every server has a unique id and one-letter code', () => {
  assert.ok(unique(SERVERS.map((s) => s.id)));
  assert.ok(unique(SERVERS.map((s) => s.code)));
  for (const s of SERVERS) assert.match(s.code, /^[a-z]$/);
});

test("every world's code is its own, as two worlds under one code would be saved as one", () => {
  const worlds = SERVERS.flatMap((s) => (s.worlds ?? []).map((world) => ({ ...world, server: s.code })));
  assert.ok(worlds.length > 1);
  // A reader of the saved lines tells a world from a server by the upper-case letter.
  for (const { code, server: letter } of worlds) assert.match(code, new RegExp(`^${letter.toUpperCase()}[a-z]$`));
  assert.ok(unique(worlds.map((world) => world.code)));
  for (const s of SERVERS) assert.ok(unique((s.worlds ?? []).flatMap((world) => [world.name, world.id])), 'a feed entry is one world at most');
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

test('MxOEmu: worlds are added up, and where players are inside a world is not read', () => {
  const r = server('mxoemu').read({ servers: [{ name: 'Reality', status: 1, numPlayers: 3, districts: { Richland: 2, Downtown: 1 } }] });
  assert.deepEqual([r.online, r.players], [true, 3]);
  assert.deepEqual(r.details, [{ label: 'World', value: 'Reality' }]);
  assert.doesNotMatch(JSON.stringify(r), /Richland|Downtown|district/i, 'nothing of the districts is in the answer');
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

const mxoemuRead = (...servers) => server('mxoemu').read({ servers });
const REALITY = { code: 'Er', online: true, players: 4 };
const PHOSPHOR = { code: 'Ep', online: true, players: 3 };
/** Both worlds up, Reality with 4 players and Phosphor with 3, named and numbered as given. */
const twoUp = (reality, phosphor) => mxoemuRead({ ...reality, status: 1, numPlayers: 4 }, { ...phosphor, status: 1, numPlayers: 3 });

test('MxOEmu: each world it knows comes with the code its players are saved under', () => {
  const both = twoUp({ id: 1, name: 'Reality' }, { id: 2, name: 'Phosphor' });
  assert.deepEqual([both.worlds, both.unclear], [[REALITY, PHOSPHOR], undefined]);
  const oneDown = mxoemuRead({ id: 1, name: 'Reality', status: 0, numPlayers: 9 }, { id: 2, name: 'Phosphor', status: 1, numPlayers: 2 });
  assert.deepEqual(oneDown.worlds, [{ code: 'Er', online: false, players: 0 }, { code: 'Ep', online: true, players: 2 }]);
  const third = mxoemuRead({ id: 2, name: 'Phosphor', status: 1, numPlayers: 2 }, { id: 3, name: 'Neon', status: 1, numPlayers: 4 });
  assert.deepEqual([third.players, third.worlds, third.unclear], [6, [{ code: 'Ep', online: true, players: 2 }], undefined], 'a new world is in the total only');
  assert.deepEqual(twoUp({ id: '1', name: 'Reality' }, { id: '2', name: 'Phosphor' }).worlds, both.worlds, 'numbers sent as text');
  assert.deepEqual(twoUp({ name: 'Reality' }, { name: 'Phosphor' }).worlds, both.worlds, 'by name when the feed gives no numbers');
  assert.deepEqual(twoUp({ id: 1 }, { id: 2 }).worlds, both.worlds, 'by number when the feed gives no names');
});

test('MxOEmu: a world is not saved when its name and number no longer agree, and is named for the log', () => {
  const saved = (answer) => [answer.players, answer.worlds, answer.unclear];
  assert.deepEqual(saved(twoUp({ id: 2, name: 'Reality' }, { id: 1, name: 'Phosphor' })), [7, [], ['Reality', 'Phosphor']], 'renumbered');
  assert.deepEqual(saved(twoUp({ id: 1, name: 'Reality EU' }, { id: 2, name: 'Phosphor' })), [7, [PHOSPHOR], ['Reality']], 'renamed');
  assert.deepEqual(saved(twoUp({ id: true }, { id: [2] })), [7, [], undefined], 'a number that is not one names no world');
  assert.deepEqual(saved(twoUp({ id: true, name: 'Reality' }, { id: 2.5, name: 'Phosphor' })), [7, [REALITY, PHOSPHOR], undefined], 'and the name still does');
  const twice = mxoemuRead({ id: 1, name: 'Reality', status: 1, numPlayers: 4 }, { id: 1, status: 1, numPlayers: 3 }, { id: 2, name: 'Phosphor', status: 1, numPlayers: 3 });
  assert.deepEqual(saved(twice), [10, [PHOSPHOR], ['Reality']], 'listed twice');
});

test('MxOEmu: worlds that are not saved are named in the log, so their numbers do not end without a sign', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const renumbered = { servers: [{ id: 2, name: 'Reality', status: 1, numPlayers: 4 }, { id: 1, name: 'Phosphor', status: 1, numPlayers: 3 }] };
  // Every feed gets this answer, which only MxOEmu's reader takes. No address is reached.
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(renumbered)));
  const answers = await readAll();
  assert.deepEqual(answers.filter((answer) => answer.ok).map((answer) => answer.players), [7]);
  assert.deepEqual(warn.mock.calls.map((call) => call.arguments), [["MxOEmu: Reality, Phosphor not saved, as the feed's names and numbers no longer match"]]);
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
