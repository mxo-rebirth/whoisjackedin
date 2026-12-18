// The one-off fill: hours saved before the most of all servers together was kept get it from their minute lines.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MINUTE, roundOf, silent, up, useTempStore } from './support.mjs';

await useTempStore('fill');
const { default: minuteJob } = await import('../api/collect.js');
const { fillTogether, lacksTogether, withTogether, withUnknown } = await import('../lib/fill.js');
const { REQUEST_MS } = await import('../lib/helpers/bucket.js');
const { STATE_KEY, hoursKey, rawKey } = await import('../lib/keys.js');
const { TOGETHER_CODE, applySample, newState } = await import('../lib/sampler.js');
const { FEED_TIMEOUT_MS, SERVERS } = await import('../lib/sources.js');
const { buildStats } = await import('../lib/stats.js');
const { mget, write } = await import('../lib/store.js');
const { dayOf } = await import('../lib/time.js');

const round = roundOf(SERVERS);
const OTHERS = SERVERS.length - 2; // each with one player
const HOUR = 60 * MINUTE;
const STEP = 20 * MINUTE;
// Readings come a few seconds after the minute, so no line is stamped exactly on the hour.
const START = Date.UTC(2026, 11, 10, 0, 0, 9);
const END = Date.UTC(2026, 11, 12, 10, 40, 9);
const [OLDER, NEWER, TODAY] = ['2026-12-10', '2026-12-11', '2026-12-12'];
const THIS_HOUR = new Date(END).getUTCHours();
// The first server gives no answer here, a minute after a reading, and is back a minute later.
const GAP_AT = START + 101 * MINUTE;
const RECORD_AT = START + 3 * HOUR;
const cfg = { origin: 'https://bucket.test', bucket: 'backup', keyId: 'id', secret: 'secret', region: 'auto' };

const withoutTogether = (hours) => Object.fromEntries(Object.entries(hours).filter(([code]) => code !== TOGETHER_CODE));
/** Lines as they were saved before they named their stand-ins. */
const unnamed = (text) => text.replaceAll(/;S[a-z]+$/gm, '');
const savedHours = async (day) => JSON.parse((await mget([hoursKey(day)]))[0]);
const savedState = async () => JSON.parse((await mget([STATE_KEY]))[0]);

/** The state and the lines the sampler saves for these readings, each a time and the servers' answers. */
function sampled(readings) {
  const state = newState();
  return { state, text: readings.map(([now, answers]) => applySample(state, now, answers).rawLine).join('') };
}

/** What the servers answer at each reading of the record. */
function answersAt(now) {
  // The first server's 4 stands in while the second is at 40. Counted, it would be the hour's most.
  if (now === GAP_AT) return round(silent, up(40));
  // The all-time peak, well above that.
  if (now === RECORD_AT) return round(up(50), up(10));
  if (Math.abs(now - GAP_AT) === MINUTE) return round(up(4), up(2));
  const k = (now - START) / STEP;
  return round(up(k % 7), up((k * 3) % 5));
}

/** Two finished days and part of a third as the sampler keeps them now: the hours of each day and its lines. */
function kept() {
  const state = newState();
  const hours = {};
  const lines = {};
  const grid = Array.from({ length: (END - START) / STEP + 1 }, (_, k) => START + k * STEP);
  [...grid, GAP_AT - MINUTE, GAP_AT, GAP_AT + MINUTE].toSorted().forEach((now) => {
    const { rawLine, finished } = applySample(state, now, answersAt(now));
    if (finished) hours[finished.day] = structuredClone(finished.hours);
    lines[dayOf(now)] = (lines[dayOf(now)] ?? '') + rawLine;
  });
  return { state, hours: { ...hours, [TODAY]: structuredClone(state.hours) }, lines };
}

/**
 * Saves that record as it was before the number was kept: no entry in a finished day, no stand-in named in its
 * lines, and today only from the hour that is running. The older day is archived, so its lines are in the bucket
 * only. Returns the state, what the sampler would have kept, and the bucket's files.
 */
async function saveOldRecord() {
  const { state, hours, lines } = kept();
  const old = { ...state, archived: OLDER, hours: { ...state.hours, [TOGETHER_CODE]: { [THIS_HOUR]: state.hours[TOGETHER_CODE][THIS_HOUR] } } };
  await write([
    { set: [hoursKey(OLDER), JSON.stringify(withoutTogether(hours[OLDER]))] },
    { set: [hoursKey(NEWER), JSON.stringify(withoutTogether(hours[NEWER]))] },
    { set: [rawKey(NEWER), unnamed(lines[NEWER])] },
    { set: [rawKey(TODAY), lines[TODAY]] },
    { set: [STATE_KEY, JSON.stringify(old)] },
  ]);
  return { state: old, hours, files: { [`raw/${OLDER}.txt`]: unnamed(lines[OLDER]) } };
}

/** Saves the old record with the clock standing at its last reading, so the page takes no live sample. */
async function oldRecordAtItsEnd(t) {
  const record = await saveOldRecord();
  t.mock.timers.enable({ apis: ['Date'], now: END });
  return record;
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

test('a stand-in does not count, whether its line names it or only the gap is remembered', () => {
  const day = dayOf(START);
  const readings = [round(up(10), up(1)), round(silent, up(20)), round(up(2), up(3))].map((answers, k) => [START + k * MINUTE, answers]);
  const { state, text } = sampled(readings);
  const old = withoutTogether(state.hours);
  assert.ok(lacksTogether(old));
  assert.deepEqual(withTogether(old, text, day, newState()), state.hours, 'named in the line');

  assert.equal(withTogether(old, unnamed(text), day, newState())[TOGETHER_CODE][0], 10 + 20 + OTHERS, 'unnamed and unknown, it is added up');
  assert.deepEqual(withTogether(old, unnamed(text), day, { ...state, total: null }), state.hours, 'the gap is remembered');
  assert.deepEqual(withTogether(old, unnamed(text), day, { ...state, all: {} }), state.hours, 'the gap is forgotten: the all-time peak at most');

  assert.ok(!lacksTogether(withTogether(old, text, day, state)));
  assert.equal(withTogether({ ...old, [TOGETHER_CODE]: { 0: 99 } }, text, day, state)[TOGETHER_CODE][0], 99, 'a number already kept stays');

  // Before the server answers again there is no gap yet, only the streak.
  const going = sampled(readings.slice(0, 2));
  assert.deepEqual(withTogether(withoutTogether(going.state.hours), unnamed(going.text), day, { ...going.state, total: null }), going.state.hours, 'the streak is still going');
});

test('the reading after "asked too often" counts, even when it comes a little early', () => {
  const limited = { ok: false, limited: true, error: 'asked too often' };
  // The gap is kept as ending a whole sample after the limited answer. The next reading comes two seconds sooner.
  const { state, text } = sampled([
    [START, round(up(10), up(1))],
    [START + MINUTE, round(limited, up(5))],
    [START + 2 * MINUTE - 2000, round(up(30), up(5))],
  ]);
  assert.equal(state.hours[TOGETHER_CODE][0], 30 + 5 + OTHERS);
  assert.deepEqual(withTogether(withoutTogether(state.hours), unnamed(text), dayOf(START), { ...state, total: null }), state.hours);
});

test('a reading in the last half second of an hour or of the day is filled into its own hour', () => {
  const day = Date.UTC(2026, 11, 10);
  const at = (hour, minute, second) => day + hour * HOUR + minute * MINUTE + second * 1000;
  const { state, text } = sampled([
    [at(0, 10, 0.2), round(up(1), up(1))],
    [at(10, 59, 59.7), round(up(30), up(7))], // stamped 11:00:00
    [at(11, 30, 0.2), round(up(1), up(3))],
    [at(23, 59, 59.7), round(up(9), up(9))], // stamped as the next midnight
  ]);
  const keptByHour = state.hours[TOGETHER_CODE];
  assert.deepEqual(Object.keys(keptByHour), ['0', '10', '11', '23']);
  // Stamped exactly on the hour, a line may belong to either hour and counts for both.
  assert.deepEqual(withTogether(withoutTogether(state.hours), text, dayOf(day), state)[TOGETHER_CODE], { ...keptByHour, 11: keptByHour[10] });
});

test('every saved hour ends up as the sampler would have kept it, in the database and in the archive', async (t) => {
  const { state, hours, files } = await oldRecordAtItsEnd(t);
  assert.ok((await buildStats('30d', 0)).history.together.includes(null), 'not known before');
  const asked = bucketWith(t, files);

  await fillTogether(state, { cfg });
  assert.deepEqual(await savedHours(OLDER), hours[OLDER]);
  assert.deepEqual(await savedHours(NEWER), hours[NEWER]);
  assert.deepEqual((await savedState()).hours, hours[TODAY]);
  // The newer day is not archived yet and its lines are still in the database, so the bucket is left alone for it.
  assert.deepEqual(asked, [`GET raw/${OLDER}.txt`, `PUT hours/${OLDER}.json`]);
  assert.deepEqual(JSON.parse(files[`hours/${OLDER}.json`]), hours[OLDER]);

  for (const range of ['30d', 'all']) {
    const { history } = await buildStats(range, 0);
    assert.ok(history.together.length && !history.together.includes(null), `known on ${range}`);
  }

  await fillTogether(await savedState(), { cfg });
  assert.equal(asked.length, 2, 'a second run finds nothing to do');
});

test('a day whose lines are gone is marked as not known, and not asked for again', async (t) => {
  const { state } = await oldRecordAtItsEnd(t);
  const asked = bucketWith(t, {});
  await fillTogether(state, { cfg });
  const marked = await savedHours(OLDER);
  assert.deepEqual(marked, withUnknown(withoutTogether(marked)));
  assert.ok(Object.values(marked[TOGETHER_CODE]).length && Object.values(marked[TOGETHER_CODE]).every((most) => most === null));
  assert.ok((await buildStats('30d', 0)).history.together.includes(null), 'still not known to the chart');

  const before = asked.length;
  await fillTogether(await savedState(), { cfg });
  assert.equal(asked.length, before);
});

test('a day whose copy in the archive cannot be replaced is left for the next run', async (t) => {
  const { state, hours, files } = await saveOldRecord();
  const warn = t.mock.method(console, 'warn', () => {});
  bucketWith(t, files, { failing: (name) => name.startsWith('hours/') });
  await fillTogether(state, { cfg });
  assert.equal(warn.mock.callCount(), 1);
  assert.ok(lacksTogether(await savedHours(OLDER)));
  assert.deepEqual(await savedHours(NEWER), hours[NEWER]);

  bucketWith(t, files);
  await fillTogether(state, { cfg });
  assert.deepEqual(await savedHours(OLDER), hours[OLDER]);
});

test('a day waits only when the requests it needs to the archive no longer fit, and that is logged', async (t) => {
  const { state, hours, files } = await oldRecordAtItsEnd(t);
  const warn = t.mock.method(console, 'warn', () => {});
  const asked = bucketWith(t, files);
  // Time for one request. The older day needs two: its lines, and its copy replaced.
  await fillTogether(state, { cfg, until: END + REQUEST_MS });
  assert.deepEqual(asked, []);
  assert.ok(lacksTogether(await savedHours(OLDER)));
  assert.deepEqual(await savedHours(NEWER), hours[NEWER], 'a day that needs no request is filled');
  assert.deepEqual((await savedState()).hours, hours[TODAY]);
  assert.match(warn.mock.calls[0].arguments[0], /still waiting .*: 1$/);

  await fillTogether(state, { cfg, until: END + 2 * REQUEST_MS });
  assert.deepEqual(await savedHours(OLDER), hours[OLDER]);
});

test('the minute job fills a day from the archive even while a feed hangs', async (t) => {
  const { hours, files } = await saveOldRecord();
  const started = END + MINUTE;
  t.mock.timers.enable({ apis: ['Date'], now: started });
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
