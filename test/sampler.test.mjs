// The sampler's rules: when a streak of bad answers becomes an outage, what is counted, and the records.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MINUTE, roundOf, up, useTempStore } from './support.mjs';

await useTempStore('sampler');
const { applySample, newState } = await import('../lib/sampler.js');
const { STATE_KEY, rawKey } = await import('../lib/keys.js');
const { buildStats } = await import('../lib/stats.js');
const { dayOf } = await import('../lib/time.js');
const { SERVERS } = await import('../lib/sources.js');
const { onlineNote, statusOf } = await import('../lib/status.js');
const { write } = await import('../lib/store.js');

const down = { ok: true, online: false, players: 0, checkedAt: null, details: [{ label: 'Status', value: 'maintenance' }] };
const silent = { ok: false, error: 'timeout' };
const round = roundOf(SERVERS);
const first = SERVERS[0];

/** Runs answers for the first server, one a minute, from `start`. Returns the state and the saved lines. */
function run(answers, start = Date.UTC(2026, 10, 18, 10, 0)) {
  const state = newState();
  const lines = [];
  answers.forEach((answer, k) => lines.push(applySample(state, start + k * MINUTE, round(answer)).rawLine));
  return { state, lines, start };
}

test('a short streak of bad answers is a gap, not an outage, and the last count stands in', () => {
  const { state, lines } = run([up(5), ...Array.from({ length: 5 }, () => silent), up(6)]);
  const all = state.all[first.id];
  assert.equal(all.outages.length, 0);
  assert.equal(all.gaps.length, 1);
  assert.equal(all.gaps[0].checks, 5);
  // The five silent minutes were saved with the count from before them.
  assert.equal(lines.filter((line) => line.includes(`;${first.code}1:5`)).length, 6);
});

test('fifteen bad answers in a row make an outage, and the stand-in counts are taken back out', () => {
  const { state } = run([up(5), ...Array.from({ length: 15 }, () => silent), up(6)]);
  const all = state.all[first.id];
  assert.equal(all.outages.length, 1);
  assert.equal(all.outages[0].kind, 'unknown');
  assert.equal(all.outages[0].checks, 15);
  const slot = state.hours[first.code][10];
  // Counted: the first reading and the last. The fourteen stand-ins were removed, and the 15th was never saved.
  assert.deepEqual([slot[0], slot[1], slot[2]], [11, 2, 2]);
});

test('a server that says it is down makes an "offline" outage', () => {
  const { state } = run([up(2), ...Array.from({ length: 16 }, () => down), up(2)]);
  assert.equal(state.all[first.id].outages[0].kind, 'offline');
});

test('records: the most on one server, and on all servers together', () => {
  const { state } = run([up(3), up(9), up(4)]);
  assert.equal(state.all[first.id].recordPeak, 9);
  assert.equal(state.total.recordPeak, 9 + (SERVERS.length - 1));
});

test('the chart breaks inside a confirmed outage instead of showing the stand-in count', async () => {
  // Ends now, so the page does not go and take a live sample.
  const start = Math.floor((Date.now() - 59 * MINUTE) / MINUTE) * MINUTE; // all inside the last hour
  const answers = [...Array.from({ length: 20 }, () => up(4)), ...Array.from({ length: 20 }, () => silent), ...Array.from({ length: 20 }, () => up(4))];
  const { state, lines } = run(answers, start);
  const byDay = new Map();
  lines.forEach((line) => {
    const day = dayOf(Number(line.split(';')[0]) * 1000);
    byDay.set(day, (byDay.get(day) ?? '') + line);
  });
  await write([...[...byDay].map(([day, text]) => ({ set: [rawKey(day), text] })), { set: [STATE_KEY, JSON.stringify(state)] }]);

  const stats = await buildStats('1h', 0);
  const mine = stats.servers.findIndex((s) => s.id === first.id);
  const outage = stats.servers[mine].allTime.outages[0];
  assert.ok(outage, 'the outage is listed');
  const inside = stats.history.means.filter((_, k) => {
    const t = stats.history.points[k][0];
    return t >= outage.from && t + stats.history.bucketMs <= outage.to;
  });
  assert.ok(inside.length >= 5);
  for (const row of inside) assert.equal(row[mine], null);
  // The stand-ins are not counted as readings either.
  assert.equal(stats.servers[mine].summary.answered, 40);
});

test('an outage from a page that stopped updating starts when it stopped', () => {
  const state = newState();
  const start = Date.UTC(2026, 10, 21, 22, 0);
  applySample(state, start, round(up(5)));
  // Refused as stale six minutes later, stopped at 22:01.
  applySample(state, start + 6 * MINUTE, round({ ok: false, error: 'the status page stopped updating', since: start + MINUTE }));
  assert.equal(state.all[first.id].run.from, start + MINUTE);
  assert.equal(state.latest[first.id].unsureSince, start + MINUTE);
});

test('a stand-in never sets the record of all servers together', () => {
  const state = newState();
  const start = Date.UTC(2026, 10, 21, 20, 0);
  applySample(state, start, round(up(10), up(1)));
  // The first server's 10 stands in while the second really rises to 20.
  applySample(state, start + MINUTE, round(silent, up(20)));
  const others = SERVERS.length - 2;
  assert.equal(state.total.recordPeak, 20 + others, 'counted from real readings only');
});

const zeros = (count) => Array.from({ length: count }, () => up(0));
const latestAfter = (answers) => run(answers).state.latest[first.id];

test('an online server that loses everyone at once is assumed offline after ten minutes, and still counts as up', () => {
  const { state, start } = run([up(7), ...zeros(11)]);
  const now = state.latest[first.id];
  assert.equal(now.emptySince, start + MINUTE);
  assert.deepEqual(statusOf(now), { led: 'assumed', text: 'ASSUMED OFFLINE', counted: true });
  const slot = state.hours[first.code][10];
  assert.deepEqual([slot[1], slot[2]], [12, 12]);
  const servers = SERVERS.map((server) => ({ now: state.latest[server.id] }));
  assert.equal(onlineNote(servers), `${SERVERS.length - 1} of ${SERVERS.length} servers online, 1 assumed offline`);
  assert.equal(onlineNote(servers.slice(1)), `${SERVERS.length - 1} of ${SERVERS.length - 1} servers online`);
  assert.equal(state.all[first.id].outages.length, 0);
});

test('a short restart, a quiet server and a slow fall are not assumed offline', () => {
  assert.equal(latestAfter([up(7), ...zeros(10)]).emptySince, null, 'nine minutes');
  assert.equal(latestAfter([up(5), ...zeros(30)]).emptySince, null, 'five players');
  assert.ok(latestAfter([up(6), ...zeros(30)]).emptySince, 'six players');
  assert.equal(latestAfter([up(7), up(5), ...zeros(30)]).emptySince, null, 'two steps');
});

test('a feed error in between does not hide that everyone left', () => {
  assert.ok(latestAfter([up(7), silent, silent, ...zeros(11)]).emptySince);
  const { state, start } = run([up(7), ...zeros(11), silent, up(0)]);
  assert.equal(state.latest[first.id].emptySince, start + MINUTE);
  assert.equal(latestAfter([up(7), ...Array.from({ length: 20 }, () => silent), ...zeros(11)]).emptySince, null, 'the last count was too old');
});

const ones = (count) => Array.from({ length: count }, () => up(1));

test('a short visit shows as online, and does not undo that everyone left', () => {
  assert.equal(statusOf(latestAfter([up(7), ...zeros(12), up(1)])).text, 'ONLINE');
  const { state, start } = run([up(7), ...zeros(12), ...ones(3), up(0)]);
  assert.equal(state.latest[first.id].emptySince, start + MINUTE);
  assert.equal(latestAfter([up(7), ...zeros(12), ...ones(10), up(0)]).emptySince, start + MINUTE, 'nine minutes');
  assert.equal(latestAfter([up(7), ...zeros(12), ...ones(6), up(0), ...ones(6), up(0)]).emptySince, start + MINUTE, 'two visits are not added up');
  assert.equal(latestAfter([up(7), ...zeros(5), up(1), ...zeros(12)]).emptySince, null, 'it had not lasted yet');
});

test('a spell of being assumed offline is kept, from the drop until someone came back to stay', () => {
  const spells = (answers) => run(answers).state.all[first.id].assumed ?? [];
  const start = Date.UTC(2026, 10, 18, 10, 0);
  const span = (a, b) => [{ from: start + a * MINUTE, to: start + b * MINUTE }];
  assert.deepEqual(spells([up(7), ...zeros(12), ...ones(11)]), span(1, 13));
  assert.deepEqual(spells([up(7), ...zeros(12), ...ones(2), ...zeros(3), ...ones(11)]), span(1, 18), 'the short visit is part of it');
  assert.deepEqual(spells([up(7), ...zeros(12), ...Array.from({ length: 16 }, () => down)]), span(1, 13), 'from then on it is an outage');
  assert.deepEqual(spells([up(7), ...zeros(9), ...ones(11)]), [], 'a restart');
});

test('the page gets the spells, also one that is still going, and the uptime stays as measured', async () => {
  const begun = Math.floor((Date.now() - 29 * MINUTE) / MINUTE) * MINUTE;
  const { state } = run([up(7), ...zeros(29)], begun);
  await write([{ set: [STATE_KEY, JSON.stringify(state)] }]);
  const stats = await buildStats('24h', 0);
  const mine = stats.servers.find((server) => server.id === first.id);
  assert.equal(mine.allTime.assumed.length, 1);
  assert.equal(mine.allTime.assumed[0].from, begun + MINUTE);
  assert.equal(mine.allTime.assumed[0].ongoing, true);
  assert.deepEqual(mine.allTime.outages, []);
  const [answered, online] = mine.allTime.days.reduce(([x, y], day) => [x + day[1], y + day[2]], [0, 0]);
  assert.equal(answered, online);
});

test('a spell on the page: not before it has lasted, and up to the visit while someone is on', async () => {
  const begun = Math.floor((Date.now() - 29 * MINUTE) / MINUTE) * MINUTE;
  const assumedAfter = async (answers) => {
    await write([{ set: [STATE_KEY, JSON.stringify(run(answers, begun).state)] }]);
    const stats = await buildStats('24h', 0);
    return stats.servers.find((server) => server.id === first.id).allTime.assumed;
  };
  assert.deepEqual(await assumedAfter([...Array.from({ length: 24 }, () => up(7)), ...zeros(6)]), []);
  assert.deepEqual(await assumedAfter([up(7), ...zeros(26), ...ones(3)]), [{ from: begun + MINUTE, to: begun + 27 * MINUTE, ongoing: false }]);
});

const many = (count, answer) => Array.from({ length: count }, () => answer);
const at = (minute) => Date.UTC(2026, 10, 18, 10, 0) + minute * MINUTE;

/** Like run, with pauses: a number among the answers is that many minutes without recording. */
function runWithPauses(answers) {
  const state = newState();
  answers.reduce((minute, answer) => {
    if (typeof answer === 'number') return minute + answer;
    applySample(state, at(minute), round(answer));
    return minute + 1;
  }, 0);
  return { now: state.latest[first.id], all: state.all[first.id], state };
}
const spellsOf = (answers) => (runWithPauses(answers).all.assumed ?? []).map(({ from, to }) => [(from - at(0)) / MINUTE, (to - at(0)) / MINUTE]);

test('time without readings is not time empty', () => {
  assert.equal(runWithPauses([up(7), up(0), 180, up(0)]).now.emptySince, null, 'a pause in recording');
  assert.equal(runWithPauses([up(7), up(0), 5, ...zeros(10)]).now.emptySince, null, 'the count starts over after a pause');
  assert.ok(runWithPauses([up(7), up(0), 5, ...zeros(11)]).now.emptySince);
  assert.equal(runWithPauses([up(7), ...zeros(9), 5, up(0), ...many(9, silent), up(0)]).now.emptySince, null, 'nine readings before a pause and two after');
  assert.equal(runWithPauses([up(7), up(0), ...many(9, silent), up(0)]).now.emptySince, null, 'two readings');
  assert.equal(runWithPauses([up(7), up(0), ...many(60, silent), ...zeros(30)]).now.emptySince, null, 'a confirmed outage');
  assert.equal(runWithPauses([up(7), up(0), ...many(60, { ok: false, limited: true }), ...zeros(30)]).now.emptySince, null, 'asked too often');
});

test('a spell is made of the stretches that readings cover', () => {
  assert.deepEqual(spellsOf([up(7), ...zeros(12), 180, ...many(11, up(7))]), [[1, 12]]);
  assert.deepEqual(spellsOf([up(7), ...zeros(12), 180, ...zeros(5), ...many(2, up(7))]), [[193, 198], [1, 12]]);
  const { all } = runWithPauses([up(7), ...zeros(12), ...many(60, silent), ...many(11, up(5))]);
  assert.deepEqual(all.assumed.map(({ from, to }) => [from, to]), [[at(1), at(13)]]);
  assert.equal(all.outages[0].from, at(13), 'the outage takes over where the spell ends');
  const still = runWithPauses([up(7), ...zeros(12), 180, up(0)]).now;
  assert.equal(still.emptySince, at(1), 'still nobody after a pause');
  assert.deepEqual(spellsOf([up(7), ...zeros(12), up(1), 180, up(1), ...zeros(2), up(7)]), [[194, 197], [1, 13]], 'a visit on both sides of a pause');
});

test('many players back end it at once, and a visit has to be read for ten minutes', () => {
  const { now, all } = runWithPauses([up(7), ...zeros(30), ...many(8, up(40)), up(0)]);
  assert.equal(now.emptySince, null);
  assert.deepEqual([all.assumed[0].from, all.assumed[0].to, all.emptied.at], [at(1), at(31), at(39)]);
  assert.equal(runWithPauses([up(7), ...zeros(12), up(6), up(0)]).now.emptySince, null, 'six are many');
  assert.ok(runWithPauses([up(7), ...zeros(12), up(5), up(0)]).now.emptySince, 'five are a visit');
  assert.ok(runWithPauses([up(7), ...zeros(12), up(1), ...many(10, silent), up(1), up(0)]).now.emptySince, 'two readings');
  assert.ok(runWithPauses([up(7), ...zeros(12), up(1), 180, up(1), up(0)]).now.emptySince, 'over a pause');
  assert.ok(runWithPauses([up(7), ...zeros(12), up(1), 180, ...many(10, up(1)), up(0)]).now.emptySince, 'nine minutes after a pause');
  assert.ok(runWithPauses([up(7), ...zeros(12), ...many(9, up(1)), 5, up(1), ...many(9, silent), up(1), up(0)]).now.emptySince, 'two readings after a pause');
});

test('a drop the status page announced is not assumed to be anything', () => {
  assert.equal(runWithPauses([up(7), ...many(3, down), ...zeros(30)]).now.emptySince, null);
  assert.equal(runWithPauses([up(7), up(0), down, ...zeros(30)]).now.emptySince, null, 'announced a moment late');
  assert.equal(runWithPauses([up(7), silent, down, ...zeros(30)]).now.emptySince, null, 'no answer first');
  assert.ok(runWithPauses([up(7), ...zeros(12), down, up(0)]).now.emptySince, 'it had lasted before');
});

test('one odd answer does not count an assumed offline server as online', () => {
  const note = (answers) => {
    const { state } = runWithPauses(answers);
    return onlineNote(SERVERS.map((server) => ({ now: state.latest[server.id] })));
  };
  const some = `${SERVERS.length - 1} of ${SERVERS.length} servers online`;
  assert.equal(note([up(7), ...zeros(12), silent]), `${some}, 1 assumed offline`);
  assert.equal(note([up(7), ...zeros(12), ...many(15, silent)]), some, 'no signal at all');
  assert.equal(note([up(7), silent]), `${SERVERS.length} of ${SERVERS.length} servers online`);
});

test('spells are kept as long as the uptime squares show them', () => {
  const spell = [up(7), ...zeros(12), up(7)];
  const oneAfterAnother = many(25, spell).flat();
  assert.equal(spellsOf(oneAfterAnother).length, 25);
  assert.deepEqual(spellsOf([...spell, 93 * 1440, ...spell]).map(([from]) => from), [14 + 93 * 1440 + 1]);
  assert.equal(spellsOf([...spell, 90 * 1440, ...spell]).length, 2);
});

test('an open spell on the page ends where the readings end', async () => {
  const shown = async (answers) => {
    const begun = Math.floor((Date.now() - (answers.length - 1) * MINUTE) / MINUTE) * MINUTE;
    await write([{ set: [STATE_KEY, JSON.stringify(run(answers, begun).state)] }]);
    const stats = await buildStats('24h', 0);
    return stats.servers.find((server) => server.id === first.id).allTime.assumed.map(({ from, to, ongoing }) => [(from - begun) / MINUTE, (to - begun) / MINUTE, ongoing]);
  };
  assert.deepEqual(await shown([up(7), ...zeros(12), ...many(60, silent)]), [[1, 13, false]], 'no signal');
  assert.deepEqual(await shown([up(7), ...zeros(12), ...many(40, { ok: false, limited: true })]), [[1, 12, false]], 'asked too often');
  assert.deepEqual(await shown([up(7), ...zeros(12), ...many(20, { ok: false, limited: true }), up(1)]), [[1, 12, false]], 'a visitor is the first thing read after it');
  const [open] = await shown([up(7), ...zeros(12), ...many(3, silent)]);
  assert.deepEqual([open[0], open[2]], [1, true], 'a short gap');
});

test('the mark goes when someone stays or the server says it is down', () => {
  assert.equal(latestAfter([up(7), ...zeros(12), ...ones(11), up(0)]).emptySince, null);
  const stopped = [up(7), ...zeros(12), ...Array.from({ length: 16 }, () => down)];
  assert.equal(statusOf(latestAfter(stopped)).text, 'OFFLINE');
  assert.equal(statusOf(latestAfter([...stopped, ...zeros(12)])).text, 'ONLINE', 'nobody has come back yet after being down');
});
