// The most seen at once on all servers together: kept for each hour, and sent to the chart for each step.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MINUTE, roundOf, saveReadings, silent, up, useTempStore } from './support.mjs';

await useTempStore('together');
const { SERVERS } = await import('../lib/sources.js');
const { hoursKey } = await import('../lib/keys.js');
const { write } = await import('../lib/store.js');
const { TOGETHER_CODE, applySample, newState } = await import('../lib/sampler.js');
const { buildStats } = await import('../lib/stats.js');

const round = roundOf(SERVERS);
const OTHERS = SERVERS.length - 2; // each with one player
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = Date.UTC(2026, 11, 12, 10, 0);

/** The first server's 10 stands in while the second really rises to 20. */
const STAND_IN_AT_THE_TOP = [round(up(10), up(1)), round(silent, up(20)), round(up(2), up(3))];
const REALLY_SEEN = 20 + OTHERS;

/** One reading a minute from START. Returns the state and the saved lines. */
function run(rounds) {
  const state = newState();
  return { state, lines: rounds.map((answers, k) => applySample(state, START + k * MINUTE, answers).rawLine) };
}

test('each hour keeps the most seen at once on all servers together, from real readings only', () => {
  const { state, lines } = run(STAND_IN_AT_THE_TOP);
  assert.equal(state.hours[TOGETHER_CODE][10], REALLY_SEEN);
  assert.deepEqual(lines.map((line) => /;S\w+$/.exec(line.trim())?.[0] ?? null), [null, `;S${SERVERS[0].code}`, null], 'only the line with the stand-in names it');
});

test('every range and both peak cards count the same readings', async (t) => {
  const { state, lines } = run(STAND_IN_AT_THE_TOP);
  await saveReadings(state, lines);
  // The clock stands at the last reading, so the page takes no live sample.
  t.mock.timers.enable({ apis: ['Date'], now: START + (lines.length - 1) * MINUTE });
  for (const range of ['1h', '24h', '7d', '30d', 'all']) {
    const { history, total } = await buildStats(range, 0);
    assert.deepEqual([Math.max(...history.together), total.peak24, total.recordPeak], [REALLY_SEEN, REALLY_SEEN, REALLY_SEEN], range);
  }
});

test('an hour that began before this was kept gets no entry, so it is not taken for a whole hour', async (t) => {
  const began = Date.UTC(2027, 5, 3, 10, 5);
  const state = newState();
  applySample(state, began, round(up(50), up(1)));
  // As the code before saved it: readings and no entry.
  state.hours = Object.fromEntries(Object.entries(state.hours).filter(([code]) => code !== TOGETHER_CODE));
  applySample(state, began + 35 * MINUTE, round(up(30), up(1)));
  applySample(state, began + 55 * MINUTE, round(up(5), up(1)));
  assert.deepEqual(state.hours[TOGETHER_CODE], { 11: 5 + 1 + OTHERS });

  await saveReadings(state, []);
  t.mock.timers.enable({ apis: ['Date'], now: began + 55 * MINUTE });
  const { history } = await buildStats('30d', 0);
  assert.deepEqual(history.together, [null, 5 + 1 + OTHERS]);
  assert.equal(history.togetherSince, Date.UTC(2027, 5, 3, 11));
});

test('an hour with stand-ins only still has its entry', () => {
  const state = newState();
  applySample(state, START + 59 * MINUTE, SERVERS.map(() => up(2)));
  applySample(state, START + HOUR, SERVERS.map(() => silent));
  assert.deepEqual(state.hours[SERVERS[0].code][11].slice(0, 2), [2, 1], 'the stand-in is counted for its server');
  assert.equal(state.hours[TOGETHER_CODE][11], 0);
});

test('the chart gets the most of all servers at one moment, not the sum of their own peaks', async (t) => {
  // Each of the two is at its highest while the other is not.
  const { state, lines } = run([round(up(9), up(1)), round(up(1), up(9))]);
  await saveReadings(state, lines);
  // The clock stands at the last reading, so the page takes no live sample.
  t.mock.timers.enable({ apis: ['Date'], now: START + MINUTE });

  const { history } = await buildStats('1h', 0);
  assert.deepEqual(history.points.map((row) => row.slice(1, 3)), [[9, 9]]);
  assert.deepEqual(history.together, [10 + OTHERS]);
  assert.equal(history.togetherSince, history.from);
});

test('over long ranges it comes from the hours, and is known from the first hour that kept it', async (t) => {
  // One reading an hour over two days and three hours. The first server has as many players as hours have passed.
  const first = Date.UTC(2027, 0, 10);
  const state = newState();
  const finished = [];
  for (let k = 0; k < 51; k++) finished.push(applySample(state, first + k * HOUR, round(up(k), up(1))).finished);
  const [old, kept] = finished.filter(Boolean);
  // The first day was saved before this was kept.
  const before = Object.fromEntries(Object.entries(old.hours).filter(([code]) => code !== TOGETHER_CODE));
  await write([{ set: [hoursKey(old.day), JSON.stringify(before)] }, { set: [hoursKey(kept.day), JSON.stringify(kept.hours)] }]);
  await saveReadings(state, []);
  t.mock.timers.enable({ apis: ['Date'], now: first + 50 * HOUR });

  const { history } = await buildStats('30d', 0);
  const most = (k) => k + 1 + OTHERS;
  assert.equal(history.togetherSince, first + DAY);
  assert.deepEqual(history.together, [...Array.from({ length: 24 }, () => null), ...Array.from({ length: 27 }, (_, k) => most(24 + k))]);
  assert.equal(history.together.length, history.points.length);
});
