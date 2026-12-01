// Being assumed offline: a server whose status page says online after everyone left at once.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { down, MINUTE, roundOf, silent, up, useTempStore } from './support.mjs';

await useTempStore('assumed');
const { applySample, newState, spellOf } = await import('../lib/sampler.js');
const { STATE_KEY } = await import('../lib/keys.js');
const { buildStats } = await import('../lib/stats.js');
const { SERVERS } = await import('../lib/sources.js');
const { onlineNote, statusOf } = await import('../lib/status.js');
const { write } = await import('../lib/store.js');

const limited = { ok: false, limited: true };
const round = roundOf(SERVERS);
const first = SERVERS[0];
const at = (minute) => Date.UTC(2026, 10, 18, 10, 0) + minute * MINUTE;

/** One answer a minute. A number is that many minutes without recording. */
function run(answers, start = at(0)) {
  const state = newState();
  answers.reduce((minute, answer) => {
    if (typeof answer === 'number') return minute + answer;
    applySample(state, start + minute * MINUTE, round(answer));
    return minute + 1;
  }, 0);
  return { state, start, now: state.latest[first.id], all: state.all[first.id] };
}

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
  assert.deepEqual(spells([up(7), ...zeros(12), ...Array.from({ length: 16 }, () => down)]), span(1, 12), 'from then on it is an outage');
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
  assert.equal(mine.now.emptySince, begun + MINUTE, 'the card and the counter read this');
  assert.equal(statusOf(mine.now).text, 'ASSUMED OFFLINE');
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

const spellsOf = (answers) => (run(answers).all.assumed ?? []).map(({ from, to }) => [(from - at(0)) / MINUTE, (to - at(0)) / MINUTE]);

test('time without readings is not time empty', () => {
  assert.equal(run([up(7), up(0), 180, up(0)]).now.emptySince, null, 'a pause in recording');
  assert.equal(run([up(7), up(0), 5, ...zeros(10)]).now.emptySince, null, 'the count starts over after a pause');
  assert.equal(run([up(7), up(0), 5, ...zeros(11)]).now.emptySince, null, 'a drop not yet confirmed is lost in a pause');
  assert.equal(run([up(7), up(0), ...many(9, silent), up(0)]).now.emptySince, null, 'two readings');
  assert.equal(run([up(7), up(0), ...many(60, silent), ...zeros(30)]).all.emptied, null, 'a silent feed');
  assert.equal(run([up(7), up(0), ...many(60, limited), ...zeros(30)]).all.emptied, null, 'asked too often');
  assert.equal(run([up(7), up(0), ...many(16, down), ...zeros(30)]).now.emptySince, null, 'an announced outage ends it');
});

test('a spell is made of the stretches that readings cover', () => {
  assert.deepEqual(spellsOf([up(7), ...zeros(12), 180, ...many(11, up(7))]), [[1, 12]]);
  assert.deepEqual(spellsOf([up(7), ...zeros(12), 180, ...zeros(5), ...many(2, up(7))]), [[1, 12]], 'five readings after a pause assume nothing');
  assert.deepEqual(spellsOf([up(7), ...zeros(12), 180, ...zeros(11), ...many(2, up(7))]), [[193, 204], [1, 12]], 'eleven do');
  const { all } = run([up(7), ...zeros(12), ...many(60, silent), ...many(11, up(5))]);
  assert.deepEqual(all.assumed.map(({ from, to }) => [from, to]), [[at(1), at(12)]]);
  assert.equal(all.outages[0].from, at(13), 'the outage begins after the last reading of the spell');
  assert.equal(run([up(7), ...zeros(12), 180, up(0)]).now.emptySince, null, 'one reading after a pause says nothing yet');
  assert.equal(run([up(7), ...zeros(12), 180, ...zeros(11)]).now.emptySince, at(1), 'ten more do, and the drop stays the same');
  assert.deepEqual(spellsOf([up(7), ...zeros(12), up(1), 180, up(1), ...zeros(2), up(7)]), [[1, 13]], 'a visit after a pause ends it');
});

test('many players back end it at once, and a visit has to be read for ten minutes', () => {
  const { now, all } = run([up(7), ...zeros(30), ...many(8, up(40)), up(0)]);
  assert.equal(now.emptySince, null);
  assert.deepEqual([all.assumed[0].from, all.assumed[0].to, all.emptied.at], [at(1), at(31), at(39)]);
  assert.equal(run([up(7), ...zeros(12), up(6), up(0)]).now.emptySince, null, 'six are many');
  assert.ok(run([up(7), ...zeros(12), up(5), up(0)]).now.emptySince, 'five are a visit');
  assert.equal(run([up(7), ...zeros(12), up(1), ...many(10, silent), up(1), up(0)]).all.emptied, null, 'a visit after a break ends it');
  assert.deepEqual(spellsOf([up(7), ...zeros(12), ...ones(3), 180, up(1)]), [[1, 13]], 'and the spell ends at the first visit');
});

test('a drop the status page announced is not assumed to be anything', () => {
  assert.equal(run([up(7), ...many(3, down), ...zeros(30)]).now.emptySince, null);
  assert.equal(run([up(7), up(0), down, ...zeros(30)]).now.emptySince, null, 'announced a moment late');
  assert.equal(run([up(7), silent, down, ...zeros(30)]).now.emptySince, null, 'no answer first');
  assert.ok(run([up(7), ...zeros(12), down, up(0)]).now.emptySince, 'it had lasted before');
});

test('one odd answer does not count an assumed offline server as online', () => {
  const note = (answers) => {
    const { state } = run(answers);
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
  assert.deepEqual(await shown([up(7), ...zeros(12), ...many(60, silent)]), [[1, 12, false]], 'no signal');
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

test('readings five minutes apart connect, further apart they do not', () => {
  assert.ok(run([up(7), ...many(4, silent), up(0)]).all.emptied, 'four feed errors in between');
  assert.equal(run([up(7), ...many(5, silent), up(0)]).all.emptied, null, 'five');
  assert.equal(run([up(7), ...zeros(12), 4, up(0)]).all.emptied.from, at(1), 'the stretch goes on');
  assert.equal(run([up(7), ...zeros(12), 5, up(0)]).all.emptied.from, at(18), 'a new stretch begins');
});

test('ten minutes need ten readings, counted from the last break', () => {
  const sparse = (answer) => [answer, 1, answer, 1, answer, 1, answer, 1, answer, 1, answer];
  assert.equal(run([up(7), ...sparse(up(0))]).now.emptySince, null, 'six readings over ten minutes');
  assert.equal(run([up(7), ...zeros(9), 5, ...sparse(up(0))]).now.emptySince, null, 'nine before a pause do not count after it');
  assert.equal(run([up(7), ...zeros(12), 5, ...sparse(up(0))]).now.emptySince, null, 'after a break the readings of nobody are counted again');
  assert.ok(run([up(7), ...zeros(12), ...sparse(up(1))]).all.emptied, 'a visit is counted the same way');
});

test('a spell is not kept once it is older than the uptime squares, and no one-minute spell is kept after a break', () => {
  assert.deepEqual(spellsOf([up(7), ...zeros(12), 94 * 1440, up(0)]), []);
  assert.deepEqual(spellsOf([up(7), ...zeros(12), 180, up(0), up(9)]), [[1, 12]]);
});

test('the page counts a server as assumed offline only while its last reading connects to now', async () => {
  const begun = Math.floor((Date.now() - 20 * MINUTE) / MINUTE) * MINUTE;
  await write([{ set: [STATE_KEY, JSON.stringify(run([up(7), ...zeros(12), ...many(8, silent)], begun).state)] }]);
  const stats = await buildStats('24h', 0);
  const servers = stats.servers.map((server) => ({ now: server.now }));
  assert.equal(onlineNote(servers), `${SERVERS.length} of ${SERVERS.length} servers online`, 'checked again like any odd answer, not assumed offline');
  assert.equal(stats.servers.find((server) => server.id === first.id).now.emptySince, null);
});

test('a spell that goes on after a break says so, saved and on the page', async () => {
  const resumed = (answers) => (run(answers).all.assumed ?? []).map((spell) => Boolean(spell.resumed));
  assert.deepEqual(resumed([up(7), ...zeros(12), up(7)]), [false]);
  assert.deepEqual(resumed([up(7), ...zeros(12), 20, ...zeros(12), up(7)]), [true, false]);
  assert.deepEqual(resumed([up(7), ...zeros(12), up(7), ...zeros(12), up(7)]), [false, false], 'a second drop is a drop');
  const begun = Math.floor((Date.now() - 44 * MINUTE) / MINUTE) * MINUTE;
  await write([{ set: [STATE_KEY, JSON.stringify(run([up(7), ...zeros(12), 20, ...zeros(12)], begun).state)] }]);
  const { servers } = await buildStats('24h', 0);
  assert.deepEqual(servers.find((server) => server.id === first.id).allTime.assumed.map((spell) => [Boolean(spell.resumed), spell.ongoing]), [[true, true], [false, false]]);
});

test('an announced stop is forgotten with the next online reading', () => {
  assert.ok(run([up(7), down, ...many(20, up(7)), ...zeros(11)]).now.emptySince);
});

test('ten readings, not nine, and only while the server says it is online', () => {
  const nine = [...zeros(8), 2, up(0)];
  assert.equal(run([up(7), ...nine]).now.emptySince, null, 'nine readings over ten minutes');
  assert.equal(run([up(7), ...nine, up(0)]).now.emptySince, at(1), 'the tenth');
  const closed = run([up(7), ...zeros(12), ...many(40, down)]);
  assert.equal(closed.all.emptied, null, 'a server that is down is not also assumed to be');
  assert.equal(statusOf(closed.now).text, 'OFFLINE');
  // Quick checks, so the last empty reading is still close.
  const quick = run([up(7), ...zeros(12)]);
  many(15, down).forEach((answer, k) => applySample(quick.state, at(12) + (k + 1) * 10_000, round(answer)));
  assert.equal(statusOf(quick.state.latest[first.id]).text, 'OFFLINE');
});

/** mulberry32: the same numbers every time, and they do not soon repeat. */
function randomFrom(start) {
  let seed = start;
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let mixed = Math.imul(seed ^ (seed >>> 15), seed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** Built in stretches, as single random answers almost never stay at zero for long. */
function madeUp(random) {
  const upTo = (n) => 1 + Math.floor(random() * n);
  const stretch = () => {
    const kind = random();
    if (kind < 0.34) return zeros(upTo(16));
    if (kind < 0.5) return many(upTo(13), up(upTo(5)));
    if (kind < 0.7) return many(upTo(4), up(5 + upTo(30)));
    if (kind < 0.8) return many(upTo(20), silent);
    if (kind < 0.86) return many(upTo(8), limited);
    if (kind < 0.92) return many(upTo(18), down);
    return [upTo(kind < 0.96 ? 5 : 40)];
  };
  return Array.from({ length: 3 + upTo(10) }, stretch).flat();
}

const word = (answer) => {
  if (typeof answer === 'number') return `pause ${answer}`;
  if (answer.ok) return `${answer.online ? '' : 'down '}${answer.players}`;
  return answer.limited ? 'limited' : 'silent';
};

function readIn(history) {
  const readings = [];
  const stops = [];
  history.reduce((minute, answer) => {
    if (typeof answer === 'number') return minute + answer;
    if (answer.ok && answer.online) readings.push({ t: at(minute), players: answer.players });
    if (answer.ok && !answer.online) stops.push(at(minute));
    return minute + 1;
  }, 0);
  return { readings, stops };
}

/** The falls that lasted, worked out from the readings without the sampler's rule. */
function fallsThatLasted({ readings, stops }) {
  const joined = (a, b) => b.t - a.t <= 5 * MINUTE && !stops.some((stop) => stop > a.t && stop < b.t);
  return readings.flatMap((reading, i) => {
    const before = readings[i - 1];
    if (!before || before.players < 6 || reading.players !== 0 || !joined(before, reading)) return [];
    const rest = readings.slice(i);
    const broken = rest.findIndex((next, k) => k > 0 && (next.players > 0 || !joined(rest[k - 1], next)));
    const stayed = broken < 0 ? rest : rest.slice(0, broken);
    return stayed.length >= 10 && stayed.at(-1).t - reading.t >= 10 * MINUTE ? [reading.t] : [];
  });
}

test('random histories: nothing is assumed beyond the readings, and no fall that lasted is missed', () => {
  const random = randomFrom(2026);
  const seen = { stories: new Set(), spells: 0, falls: 0, later: 0, visited: 0, open: 0 };
  const check = (history) => {
    const { now, all } = run(history);
    const read = readIn(history);
    const { readings, stops } = read;
    const story = history.map(word).join(', ');
    const open = all.emptied?.lasted ? spellOf(all.emptied, all.emptied.backAt ?? all.emptied.seen) : [];
    const spells = [...open, ...(all.assumed ?? [])];
    const falls = fallsThatLasted(read);
    spells.forEach((spell, k) => {
      const within = readings.filter((reading) => reading.t >= spell.from && reading.t <= spell.to);
      assert.ok(spell.to > spell.from && within[0]?.t === spell.from && within.at(-1).t === spell.to, `begins and ends at a reading: ${story}`);
      assert.ok(within[0].players === 0 && within.slice(0, -1).every((reading) => reading.players < 6), `only nobody or a visitor inside: ${story}`);
      assert.ok(within.every((reading, i) => !i || reading.t - within[i - 1].t <= 5 * MINUTE), `connected readings only: ${story}`);
      assert.ok(spell.to - spell.from >= 10 * MINUTE && within.length >= 10, `long enough: ${story}`);
      assert.equal(Boolean(spell.resumed), !falls.includes(spell.from), `only a spell that goes on after a break is resumed: ${story}`);
      assert.ok(falls.some((fall) => fall <= spell.from), `traces back to a fall: ${story}`);
      assert.ok(!spells[k + 1] || spells[k + 1].to <= spell.from, `in order, not overlapping: ${story}`);
      assert.ok(all.outages.every((outage) => outage.to <= spell.from || outage.from >= spell.to), `no overlap with an outage: ${story}`);
      seen.visited += within.some((reading) => reading.players > 0 && reading.t < spell.to) ? 1 : 0;
    });
    falls.forEach((fall) => assert.ok(spells.some((spell) => spell.from <= fall && spell.to >= fall), `a fall that lasted is kept: ${story}`));
    if (now?.emptySince) {
      assert.ok(all.emptied.lasted && now.online && now.players === 0, `shown only while it holds: ${story}`);
      assert.ok(falls.includes(now.emptySince), `shown since a fall: ${story}`);
      assert.ok(!stops.some((stop) => stop > readings.findLast((reading) => reading.t < now.emptySince).t && stop < now.emptySince), `nothing announced it: ${story}`);
    }
    seen.stories.add(story);
    seen.spells += spells.length;
    seen.falls += falls.length;
    seen.later += spells.filter((spell) => !falls.includes(spell.from)).length;
    seen.open += now?.emptySince ? 1 : 0;
  };
  Array.from({ length: 4000 }, () => madeUp(random)).forEach(check);
  // Without spells in them, the histories would prove nothing.
  assert.ok(seen.stories.size > 3900, `different histories: ${seen.stories.size}`);
  assert.ok(seen.spells > 500 && seen.falls > 500 && seen.open > 50 && seen.visited > 20 && seen.later > 20, JSON.stringify({ ...seen, stories: seen.stories.size }));
  if (process.env.SHOW_SEEN) console.log('SEEN', JSON.stringify({ ...seen, stories: seen.stories.size }));
});
