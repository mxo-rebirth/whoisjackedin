// A server's lowest count: kept for each hour beside its highest, and sent to the chart for each step.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MINUTE, down, roundOf, saveReadings, silent, up, useTempStore } from './support.mjs';

await useTempStore('mins');
const { SERVERS } = await import('../lib/sources.js');
const { CONFIRM_CHECKS, applySample, minOf, newState } = await import('../lib/sampler.js');
const { buildStats } = await import('../lib/stats.js');

const round = roundOf(SERVERS);
const FIRST = SERVERS[0].code;
const START = Date.UTC(2026, 11, 12, 10, 0);

/** The state after one reading a minute from `start`, the first server answering as given. */
function after(answers, start = START) {
  const state = newState();
  answers.forEach((answer, k) => applySample(state, start + k * MINUTE, round(answer)));
  return state;
}

test('an hour keeps the lowest count of a server, a stand-in counted like a reading', () => {
  assert.equal(minOf(after([up(7), up(3), silent, up(9)]).hours[FIRST][10]), 3);
  assert.equal(minOf(after([up(7), down, up(9)]).hours[FIRST][10]), 7, 'a stop in doubt is bridged by the last count');
});

test('a stand-in taken back leaves nobody on where the server was down, and the old count where it gave no answer', () => {
  // The stand-ins fall in the hour before the outage is confirmed, so nothing but taking them back changes it.
  const outage = (answer) => after([up(4), ...Array.from({ length: CONFIRM_CHECKS }, () => answer)], START + 50 * MINUTE).hours[FIRST][10];
  assert.deepEqual(outage(down), [4, 10, 1, 4, 0]);
  assert.deepEqual(outage(silent), [4, 1, 1, 4, 4]);
});

test('an hour that began in the doubt before an outage keeps no highest or lowest count of a stand-in', () => {
  // The last reading comes two minutes before the hour, so stand-ins open the next one.
  const hour = (answer, back) => after([up(4), ...Array.from({ length: CONFIRM_CHECKS }, () => answer), ...back], START + 58 * MINUTE).hours[FIRST][11];
  assert.equal(hour(silent, []), undefined, 'no reading is left in it');
  assert.deepEqual(hour(silent, [up(9), up(12)]), [21, 2, 2, 12, 9]);
  assert.deepEqual(hour(down, [up(2)]), [2, 15, 1, 2, 0]);
});

test('a short hole in the readings shows the lowest count from before it', async (t) => {
  // Three readings with a break of some minutes, which is a few of the hour view's steps.
  const state = newState();
  const at = [0, 1, 8].map((minute) => START + minute * MINUTE);
  const lines = [up(7), up(3), up(9)].map((answer, k) => applySample(state, at[k], round(answer)).rawLine);
  await saveReadings(state, lines);
  t.mock.timers.enable({ apis: ['Date'], now: at.at(-1) });
  const { history } = await buildStats('1h', 0);
  assert.deepEqual(history.mins.map((row) => row[0]), [3, 3, 3, 3, 9]);
  assert.equal(history.togetherMin.filter((fewest) => fewest === null).length, 3, 'the fewest together is not carried over the hole');
});
