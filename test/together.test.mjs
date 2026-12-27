// The most and the fewest seen at once on all servers together: kept for each hour, and sent to the chart for each step.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MINUTE, roundOf, saveReadings, silent, up, useTempStore } from './support.mjs';

await useTempStore('together');
const { SERVERS } = await import('../lib/sources.js');
const { hoursKey } = await import('../lib/keys.js');
const { write } = await import('../lib/store.js');
const { TOGETHER_CODE, TOGETHER_MIN_CODE, applySample, newState } = await import('../lib/sampler.js');
const { buildStats } = await import('../lib/stats.js');

const round = roundOf(SERVERS);
const OTHERS = SERVERS.length - 2; // each with one player
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = Date.UTC(2026, 11, 12, 10, 0);

/** The first server's 10 stands in while the second really rises to 20. */
const STAND_IN_AT_THE_TOP = [round(up(10), up(1)), round(silent, up(20)), round(up(2), up(3))];
const REALLY_SEEN = 20 + OTHERS;

/** The second server is empty while the first one's 10 stands in. That round would be the fewest, with the stand-in as nobody or as 10. */
const EMPTY_BESIDE_A_STAND_IN = [round(up(10), up(5)), round(silent, up(0)), round(up(9), up(6))];
const FEWEST_SEEN = 9 + 6 + OTHERS;

/** One reading a minute from START. Returns the state and the saved lines. */
function run(rounds) {
  const state = newState();
  return { state, lines: rounds.map((answers, k) => applySample(state, START + k * MINUTE, answers).rawLine) };
}

/** What every range gets of these rounds. The clock stands at the last reading, so the page takes no live sample. */
async function inEveryRange(t, rounds, check) {
  const { state, lines } = run(rounds);
  await saveReadings(state, lines);
  t.mock.timers.enable({ apis: ['Date'], now: START + (lines.length - 1) * MINUTE });
  for (const range of ['1h', '24h', '7d', '30d', 'all']) check(await buildStats(range, 0), range);
}

/** A day's totals as the first code saved them: sums and the highest count, and nothing of all servers together. */
function asBefore(hours) {
  const servers = Object.entries(hours).filter(([code]) => code !== TOGETHER_CODE && code !== TOGETHER_MIN_CODE);
  return Object.fromEntries(servers.map(([code, byHour]) => [code, Object.fromEntries(Object.entries(byHour).map(([hour, slot]) => [hour, slot.slice(0, 4)]))]));
}

const lowest = (values) => Math.min(...values.filter((value) => value !== null));

test('each hour keeps the most seen at once on all servers together, from real readings only', () => {
  const { state, lines } = run(STAND_IN_AT_THE_TOP);
  assert.equal(state.hours[TOGETHER_CODE][10], REALLY_SEEN);
  assert.deepEqual(lines.map((line) => /;S\w+$/.exec(line.trim())?.[0] ?? null), [null, `;S${SERVERS[0].code}`, null], 'only the line with the stand-in names it');
});

test('each hour keeps the fewest seen at once, from the rounds that really read every server', () => {
  assert.equal(run(EMPTY_BESIDE_A_STAND_IN).state.hours[TOGETHER_MIN_CODE][10], FEWEST_SEEN);
});

test('every range and both peak cards count the same readings', async (t) => {
  await inEveryRange(t, STAND_IN_AT_THE_TOP, ({ history, total }, range) => {
    assert.deepEqual([Math.max(...history.together), total.peak24, total.recordPeak], [REALLY_SEEN, REALLY_SEEN, REALLY_SEEN], range);
  });
});

test('every range gets the same lowest counts, each server\'s and the fewest together', async (t) => {
  await inEveryRange(t, EMPTY_BESIDE_A_STAND_IN, ({ history }, range) => {
    const [first, second] = [0, 1].map((i) => lowest(history.mins.map((row) => row[i])));
    assert.deepEqual([first, second, lowest(history.togetherMin), history.togetherMinSince], [9, 0, FEWEST_SEEN, history.from], range);
    assert.deepEqual([history.mins.length, history.togetherMin.length], [history.points.length, history.points.length], range);
  });
});

test('an hour that began before these were kept gets no entry, so it is not taken for a whole hour', async (t) => {
  const began = Date.UTC(2027, 5, 3, 10, 5);
  const state = newState();
  applySample(state, began, round(up(50), up(1)));
  state.hours = asBefore(state.hours);
  applySample(state, began + 35 * MINUTE, round(up(30), up(1)));
  applySample(state, began + 55 * MINUTE, round(up(5), up(1)));
  applySample(state, began + 56 * MINUTE, round(up(8), up(3)));
  assert.deepEqual(state.hours[TOGETHER_CODE], { 11: 8 + 3 + OTHERS });
  assert.deepEqual(state.hours[TOGETHER_MIN_CODE], { 11: 5 + 1 + OTHERS });
  assert.deepEqual(state.hours[SERVERS[0].code], { 10: [80, 2, 2, 50], 11: [13, 2, 2, 8, 5] }, 'the same goes for a server\'s lowest count');

  await saveReadings(state, []);
  t.mock.timers.enable({ apis: ['Date'], now: began + 56 * MINUTE });
  const { history } = await buildStats('30d', 0);
  const nextHour = Date.UTC(2027, 5, 3, 11);
  assert.deepEqual([history.together, history.togetherMin], [[null, 8 + 3 + OTHERS], [null, 5 + 1 + OTHERS]]);
  assert.deepEqual(history.mins.map((row) => row.slice(0, 2)), [[null, null], [5, 1]]);
  assert.deepEqual([history.togetherSince, history.togetherMinSince], [nextHour, nextHour]);
});

test('an hour with stand-ins only still has its entries', async (t) => {
  const state = newState();
  applySample(state, START + 59 * MINUTE, SERVERS.map(() => up(2)));
  applySample(state, START + HOUR, SERVERS.map(() => silent));
  assert.deepEqual(state.hours[SERVERS[0].code][11].slice(0, 2), [2, 1], 'the stand-in is counted for its server');
  assert.equal(state.hours[TOGETHER_CODE][11], 0);
  assert.equal(state.hours[TOGETHER_MIN_CODE][11], null, 'no round read every server, so the fewest is not known');

  await saveReadings(state, []);
  t.mock.timers.enable({ apis: ['Date'], now: START + HOUR });
  const { history } = await buildStats('30d', 0);
  assert.deepEqual(history.togetherMin, [2 * SERVERS.length, null]);
  assert.equal(history.togetherMinSince, history.from, 'unknown in that hour, yet kept from the start');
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

test('over long ranges they come from the hours, and are known from the first hour that kept them', async (t) => {
  // One reading an hour over two days and three hours. The first server has as many players as hours have passed.
  const first = Date.UTC(2027, 0, 10);
  const state = newState();
  const finished = [];
  for (let k = 0; k < 51; k++) finished.push(applySample(state, first + k * HOUR, round(up(k), up(1))).finished);
  const [old, kept] = finished.filter(Boolean);
  // The first day was saved before these were kept.
  await write([{ set: [hoursKey(old.day), JSON.stringify(asBefore(old.hours))] }, { set: [hoursKey(kept.day), JSON.stringify(kept.hours)] }]);
  await saveReadings(state, []);
  t.mock.timers.enable({ apis: ['Date'], now: first + 50 * HOUR });

  const { history } = await buildStats('30d', 0);
  const unknown = Array.from({ length: 24 }, () => null);
  const hours = Array.from({ length: 27 }, (_, k) => 24 + k);
  // With one reading an hour, the most and the fewest of an hour are the same.
  const together = [...unknown, ...hours.map((k) => k + 1 + OTHERS)];
  assert.deepEqual([history.togetherSince, history.togetherMinSince], [first + DAY, first + DAY]);
  assert.deepEqual([history.together, history.togetherMin], [together, together]);
  assert.deepEqual(history.mins.map((row) => row[0]), [...unknown, ...hours]);
  assert.equal(history.together.length, history.points.length);
});
