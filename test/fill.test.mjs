// The one-off fill: hours saved before the lowest counts were kept get them from their minute lines.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MINUTE, roundOf, silent, up, useTempStore } from './support.mjs';

await useTempStore('fill');
const { default: minuteJob } = await import('../api/collect.js');
const { fillMins, lacksMins, withMins } = await import('../lib/fill.js');
const { REQUEST_MS } = await import('../lib/helpers/bucket.js');
const { STATE_KEY, hoursKey, rawKey } = await import('../lib/keys.js');
const { TOGETHER_CODE, TOGETHER_MIN_CODE, applySample, keepsMin, minOf, newState } = await import('../lib/sampler.js');
const { FEED_TIMEOUT_MS, SERVERS } = await import('../lib/sources.js');
const { buildStats } = await import('../lib/stats.js');
const { mget, write } = await import('../lib/store.js');
const { dayOf } = await import('../lib/time.js');

const round = roundOf(SERVERS);
const FIRST = SERVERS[0].code;
const OTHERS = SERVERS.length - 2; // each with one player
const HOUR = 60 * MINUTE;
const STEP = 20 * MINUTE;
// Readings come a few seconds after the minute, so no line is stamped exactly on the hour.
const START = Date.UTC(2026, 11, 10, 0, 0, 9);
const END = Date.UTC(2026, 11, 12, 10, 40, 9);
const [OLDER, NEWER] = ['2026-12-10', '2026-12-11'];
const cfg = { origin: 'https://bucket.test', bucket: 'backup', keyId: 'id', secret: 'secret', region: 'auto' };

const slotsOf = (byHour, change) => Object.fromEntries(Object.entries(byHour).map(([hour, slot]) => [hour, change(slot)]));
/** A day's totals as they were saved before the lowest counts were kept. */
function before(hours) {
  const counted = Object.entries(hours).filter(([code]) => code !== TOGETHER_MIN_CODE);
  return Object.fromEntries(counted.map(([code, byHour]) => [code, code === TOGETHER_CODE ? byHour : slotsOf(byHour, (slot) => slot.slice(0, -1))]));
}
const savedHours = async (day) => JSON.parse((await mget([hoursKey(day)]))[0]);

/** The state and the lines the sampler saves for these readings, each a time and the servers' answers. */
function sampledAt(readings) {
  const state = newState();
  return { state, text: readings.map(([now, answers]) => applySample(state, now, answers).rawLine).join('') };
}

/** The same for rounds of answers that come one a minute from START. */
const sampled = (rounds) => sampledAt(rounds.map((answers, k) => [START + k * MINUTE, answers]));

/** Lines as they were saved before they named their stand-ins. */
const unnamed = (text) => text.replaceAll(/;S[a-z]+$/gm, '');

/** A round in which each world of a server that has worlds is up with as many players as its place in the list. */
const withWorlds = (answers) => answers.map((answer, i) => (SERVERS[i].worlds ? { ...answer, worlds: SERVERS[i].worlds.map(({ code }, k) => ({ code, online: true, players: k })) } : answer));

/** Two finished days and part of a third, a reading every 20 minutes: what the sampler keeps of each day now, and its lines. */
function kept() {
  const state = newState();
  const hours = {};
  const lines = {};
  Array.from({ length: (END - START) / STEP + 1 }, (_, k) => START + k * STEP).forEach((now, k) => {
    const { rawLine, finished } = applySample(state, now, round(up(k % 7), up((k * 3) % 5)));
    if (finished) hours[finished.day] = structuredClone(finished.hours);
    lines[dayOf(now)] = (lines[dayOf(now)] ?? '') + rawLine;
  });
  return { state, hours, lines };
}

/**
 * Saves that record as it was before the counts were kept, with the clock standing at its last reading, so the
 * page takes no live sample. The older day is archived: its lines are in the bucket only. Returns the state, what
 * the sampler keeps now, and the bucket's files.
 */
async function saveOldRecord(t) {
  const { state, hours, lines } = kept();
  const old = { ...state, archived: OLDER };
  await write([
    { set: [hoursKey(OLDER), JSON.stringify(before(hours[OLDER]))] },
    { set: [hoursKey(NEWER), JSON.stringify(before(hours[NEWER]))] },
    { set: [rawKey(NEWER), lines[NEWER]] },
    { set: [STATE_KEY, JSON.stringify(old)] },
  ]);
  t.mock.timers.enable({ apis: ['Date'], now: END });
  return { state: old, hours, files: { [`raw/${OLDER}.txt`]: lines[OLDER] } };
}

/**
 * A bucket that holds `files` and takes uploads, but not the ones `failing` names. Keeps the requests made to it.
 * A request to anywhere else fails, after `elsewhere` has run.
 */
function bucketWith(t, files, { failing = () => false, elsewhere = () => {} } = {}) {
  const asked = [];
  t.mock.method(globalThis, 'fetch', async (url, { method, body } = {}) => {
    if (new URL(url).origin !== cfg.origin) {
      elsewhere();
      throw new Error('offline in tests');
    }
    const name = new URL(url).pathname.replace(`/${cfg.bucket}/`, '');
    asked.push(`${method} ${name}`);
    if (method === 'PUT' && failing(name)) return new Response('', { status: 500 });
    if (method === 'PUT') files[name] = body;
    return Object.hasOwn(files, name) ? new Response(files[name]) : new Response('', { status: 404 });
  });
  return asked;
}

test('the lowest counts are taken from the lines as the sampler would have kept them', () => {
  // The first server gives no answer in the second round, so its last count stands in there.
  const { state, text } = sampled([withWorlds(round(up(7), up(3))), round(silent, up(1)), withWorlds(round(up(4), up(5)))]);
  const old = before(state.hours);
  assert.ok(lacksMins(old));
  assert.deepEqual(withMins(old, text, OLDER, state), state.hours);
  assert.ok(!lacksMins(state.hours));
  assert.ok(Object.keys(state.hours).length > SERVERS.length + 2, 'the worlds are among them');
});

test('lines a reading apart from the totals still tell the lowest count, lines that hold fewer do not', () => {
  const { state, text } = sampled([up(7), up(3), up(9), up(5)].map((answer) => round(answer)));
  const old = before(state.hours);
  const without = (...dropped) => text.split('\n').filter((_, k) => !dropped.includes(k)).join('\n');
  // Without the line of the 3, the lowest count in the lines is 5.
  const apart = withMins(old, without(1), OLDER, state);
  assert.equal(minOf(apart[FIRST][0]), 5);
  assert.equal(apart[TOGETHER_MIN_CODE][0], 5 + SERVERS.length - 1);

  const fewer = withMins(old, without(1, 2), OLDER, state);
  assert.deepEqual(fewer[FIRST][0], [...old[FIRST][0], null]);
  assert.equal(fewer[TOGETHER_MIN_CODE][0], null);
});

test('a day whose lines are gone is marked as not known, and what is already kept stays', () => {
  const { state, text } = sampled([round(up(7)), round(up(3))]);
  const marked = withMins(before(state.hours), null, OLDER, state);
  assert.ok(!lacksMins(marked), 'not asked for again');
  assert.ok(SERVERS.every((server) => keepsMin(marked[server.code][0]) && minOf(marked[server.code][0]) === null));
  assert.equal(marked[TOGETHER_MIN_CODE][0], null);

  assert.deepEqual(withMins(state.hours, null, OLDER, state), state.hours);
  const half = { ...before(state.hours), [FIRST]: { 0: [10, 2, 2, 7, 1] }, [TOGETHER_MIN_CODE]: { 0: 99 } };
  assert.deepEqual(withMins(half, text, OLDER, state), { ...state.hours, [FIRST]: half[FIRST], [TOGETHER_MIN_CODE]: { 0: 99 } });
});

test('a round with a stand-in does not count for the fewest together, whether its line names it or its gap is remembered', () => {
  // The first server gives no answer in the second round. Its 10 stands in while the second server is at 0.
  const rounds = [round(up(10), up(5)), round(silent, up(0)), round(up(9), up(6))];
  const { state, text } = sampled(rounds);
  const old = before(state.hours);
  assert.equal(state.hours[TOGETHER_MIN_CODE][0], 15 + OTHERS);
  assert.deepEqual(withMins(old, text, OLDER, newState()), state.hours, 'named in the line');
  assert.deepEqual(withMins(old, unnamed(text), OLDER, state), state.hours, 'the gap is remembered');
  assert.equal(withMins(old, unnamed(text), OLDER, newState())[TOGETHER_MIN_CODE][0], 10 + OTHERS, 'a gap no longer remembered cannot be told');

  // Before the server answers again there is no gap yet, only the streak.
  const going = sampled(rounds.slice(0, 2));
  assert.deepEqual(withMins(before(going.state.hours), unnamed(going.text), OLDER, going.state), going.state.hours, 'the streak is still going');
});

test('the reading after "asked too often" counts, even when it comes a little early', () => {
  const limited = { ok: false, limited: true, error: 'asked too often' };
  // The gap is kept as ending a whole sample after the limited answer. The next reading comes two seconds sooner.
  const { state, text } = sampledAt([
    [START, round(up(10), up(1))],
    [START + MINUTE, round(limited, up(5))],
    [START + 2 * MINUTE - 2000, round(up(3), up(0))],
  ]);
  assert.equal(state.hours[TOGETHER_MIN_CODE][0], 3 + OTHERS);
  assert.deepEqual(withMins(before(state.hours), unnamed(text), OLDER, state), state.hours);
});

test("a reading in an hour's last half second leaves it and the next hour as not known, and at the day's end it counts for the last hour", () => {
  const at = (hour, minute, second) => Date.parse(OLDER) + hour * HOUR + minute * MINUTE + second * 1000;
  const { state, text } = sampledAt([
    [at(12, 30, 9), round(up(4))],
    [at(13, 10, 9), round(up(8))],
    [at(13, 59, 59.7), round(up(2))], // stamped 14:00:00
    [at(14, 30, 9), round(up(7))],
    [at(23, 59, 59.7), round(up(1))], // stamped as the next midnight
  ]);
  assert.deepEqual([13, 14].map((hour) => minOf(state.hours[FIRST][hour])), [2, 7]);
  const filled = withMins(before(state.hours), text, OLDER, state);
  // Stamped exactly on the hour, a line may belong to either hour.
  assert.deepEqual([13, 14].flatMap((hour) => [minOf(filled[FIRST][hour]), filled[TOGETHER_MIN_CODE][hour]]), [null, null, null, null]);
  assert.deepEqual([12, 23].map((hour) => filled[FIRST][hour]), [12, 23].map((hour) => state.hours[FIRST][hour]));
  assert.deepEqual(Object.keys(filled[FIRST]), Object.keys(state.hours[FIRST]), "nothing lands in the day's first hour");
});

test('every saved day ends up as the sampler would have kept it, in the database and in the archive', async (t) => {
  const { state, hours, files } = await saveOldRecord(t);
  assert.ok((await buildStats('30d', 0)).history.mins.flat().includes(null), 'not known before');
  const asked = bucketWith(t, files);

  await fillMins(state, { cfg });
  assert.deepEqual(await savedHours(OLDER), hours[OLDER]);
  assert.deepEqual(await savedHours(NEWER), hours[NEWER]);
  // The newer day is not archived yet and its lines are still in the database, so the bucket is left alone for it.
  assert.deepEqual(asked, [`GET raw/${OLDER}.txt`, `PUT hours/${OLDER}.json`]);
  assert.deepEqual(JSON.parse(files[`hours/${OLDER}.json`]), hours[OLDER]);

  for (const range of ['30d', 'all']) {
    const { history } = await buildStats(range, 0);
    assert.ok(history.mins.length && ![...history.mins.flat(), ...history.togetherMin].includes(null), `known on ${range}`);
  }

  await fillMins(state, { cfg });
  assert.equal(asked.length, 2, 'a second run finds nothing to do');
});

/** A first run that cannot finish the older day warns once and leaves it as it was. A later run that can fills it. */
async function leftForLater(t, firstRun, warning) {
  const { state, hours, files } = await saveOldRecord(t);
  const warn = t.mock.method(console, 'warn', () => {});
  await firstRun(state, files);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], warning);
  assert.ok(lacksMins(await savedHours(OLDER)), 'not marked as not known');
  assert.deepEqual(await savedHours(NEWER), hours[NEWER]);

  bucketWith(t, files);
  await fillMins(state, { cfg });
  assert.deepEqual(await savedHours(OLDER), hours[OLDER]);
}

test('a day whose copy in the archive cannot be replaced is left for the next run', async (t) => {
  const failingCopy = (state, files) => {
    bucketWith(t, files, { failing: (name) => name.startsWith('hours/') });
    return fillMins(state, { cfg });
  };
  await leftForLater(t, failingCopy, new RegExp(`could not fill .* ${OLDER}`));
});

test('without the archive settings an archived day waits for a run that can reach the bucket', async (t) => {
  await leftForLater(t, (state) => fillMins(state, { cfg: null }), /still waiting .*: 1$/);
});

test('a day waits only when the requests it needs to the archive no longer fit, and that is logged', async (t) => {
  const { state, hours, files } = await saveOldRecord(t);
  const asked = bucketWith(t, files);
  const warn = t.mock.method(console, 'warn', () => {});
  // Time for one request. The older day needs two: its lines, and its copy replaced.
  await fillMins(state, { cfg, until: END + REQUEST_MS });
  assert.deepEqual(asked, []);
  assert.ok(lacksMins(await savedHours(OLDER)));
  assert.deepEqual(await savedHours(NEWER), hours[NEWER], 'a day that needs no request is filled');
  assert.match(warn.mock.calls[0].arguments[0], /still waiting .*: 1$/);

  await fillMins(state, { cfg, until: END + 2 * REQUEST_MS });
  assert.deepEqual(await savedHours(OLDER), hours[OLDER]);
});

test('the minute job fills a day from the archive even while a feed hangs', async (t) => {
  const { hours, files } = await saveOldRecord(t);
  const started = END + MINUTE;
  t.mock.timers.setTime(started);
  const settings = { CRON_SECRET: 'the-job-key', ARCHIVE_ENDPOINT: cfg.origin, ARCHIVE_BUCKET: cfg.bucket, ARCHIVE_KEY_ID: cfg.keyId, ARCHIVE_SECRET: cfg.secret };
  Object.assign(process.env, settings);
  t.after(() => Object.keys(settings).forEach((name) => delete process.env[name]));
  // Every feed takes as long as it may, then gives no answer.
  bucketWith(t, files, { elsewhere: () => t.mock.timers.setTime(started + FEED_TIMEOUT_MS) });

  const res = { setHeader: () => {}, status: () => res, json: () => res };
  await minuteJob({ method: 'GET', headers: { authorization: 'Bearer the-job-key' }, query: {} }, res);
  assert.deepEqual(await savedHours(OLDER), hours[OLDER]);
  assert.deepEqual(await savedHours(NEWER), hours[NEWER]);
});
