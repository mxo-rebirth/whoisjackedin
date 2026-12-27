// A server's worlds: each one's players are saved next to the server's total.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MINUTE, saveReadings, silent, up, useTempStore } from './support.mjs';

await useTempStore('worlds');
const { CONFIRM_CHECKS, applySample, newState } = await import('../lib/sampler.js');
const { buildStats } = await import('../lib/stats.js');
const { SERVERS } = await import('../lib/sources.js');

const mxoemu = SERVERS.find((server) => server.id === 'mxoemu');
const OTHERS = SERVERS.length - 1; // each with one player
const START = Date.UTC(2026, 11, 12, 10, 0);
const HOUR = new Date(START).getUTCHours();

/** MxOEmu's answer off its own reader. */
const said = (reality, phosphor) => ({ ok: true, ...mxoemu.read({ servers: [{ id: 1, name: 'Reality', ...reality }, { id: 2, name: 'Phosphor', ...phosphor }] }) });
const on = (numPlayers) => ({ status: 1, numPlayers });
const off = { status: 0 };

/** One reading a minute from `start`, the other servers up with one player. */
function run(answers, start = START) {
  const state = newState();
  const lines = answers.map((answer, k) => applySample(state, start + k * MINUTE, SERVERS.map((server) => (server === mxoemu ? answer : up(1)))).rawLine);
  return { state, lines };
}

/** The saved line of a reading: MxOEmu's parts as given, the other servers as they are, then the mark of a stand-in. */
const lineOf = (minute, parts, mark = '') => `${START / 1000 + minute * 60};${SERVERS.map((server) => (server === mxoemu ? parts : `${server.code}1:1`)).join(';')}${mark}\n`;
const STOOD_IN = ';Se';

/** Both worlds up, no answer, then Reality down. */
const THREE = [said(on(0), on(3)), silent, said(off, on(5))];

test("each world's players are saved next to the server's total, and a stand-in has none", () => {
  const { state, lines } = run(THREE);
  assert.deepEqual(lines, [lineOf(0, 'e1:3;Er1:0;Ep1:3'), lineOf(1, 'e1:3', STOOD_IN), lineOf(2, 'e1:5;Er0:0;Ep1:5')]);
  assert.deepEqual([state.hours.e[HOUR], state.hours.Er[HOUR], state.hours.Ep[HOUR]], [[11, 3, 3, 5, 3], [0, 2, 1, 0, 0], [8, 2, 2, 5, 3]]);
  assert.equal(state.total.recordPeak, 5 + OTHERS, 'a world is not counted a second time');
});

/** This hour's totals of the server and of each world. */
const hoursOf = ({ hours }) => [hours.e[HOUR], hours.Er[HOUR], hours.Ep[HOUR]];
const times = (length, answer) => Array.from({ length }, () => answer);

test("a world's readings are what the feed said, so they do not add up to its server's", () => {
  const short = run([said(on(2), on(3)), ...times(3, said(off, off)), said(on(2), on(3))]);
  assert.equal(short.lines[1], lineOf(1, 'e1:5;Er0:0;Ep0:0', STOOD_IN), 'the server has a stand-in while the stop is in doubt');
  assert.deepEqual(hoursOf(short.state), [[25, 5, 5, 5, 5], [4, 5, 2, 2, 0], [6, 5, 2, 3, 0]], 'a short stop is bridged for the server only');

  const stop = times(CONFIRM_CHECKS + 5, said(off, off));
  const confirmed = hoursOf(run([said(on(1), on(3)), ...stop, said(on(1), on(3))]).state);
  assert.deepEqual(confirmed, [[8, stop.length + 2, 2, 4, 0], [2, stop.length + 2, 2, 1, 0], [6, stop.length + 2, 2, 3, 0]], 'a confirmed stop: down as often as the server');
  const oneDown = run([said(on(1), on(3)), ...stop.map(() => said(off, on(3))), said(on(1), on(3))]).state.hours;
  assert.deepEqual(oneDown.Er[HOUR], confirmed[1], 'the same with the other world up');

  const noAnswer = run([said(on(2), on(3)), ...times(5, said(off, off)), ...times(CONFIRM_CHECKS, silent), said(on(2), on(3))]);
  assert.deepEqual(hoursOf(noAnswer.state), [[10, 2, 2, 5, 5], [4, 7, 2, 2, 0], [6, 7, 2, 3, 0]], 'an outage kept as "no answer" leaves the worlds their "down" answers');
});

test('the page reads the same numbers with the worlds in the lines', async (t) => {
  const { state, lines } = run(THREE);
  await saveReadings(state, lines);
  // The clock stands at the last reading, so the page does not take a live sample.
  t.mock.timers.enable({ apis: ['Date'], now: START + (THREE.length - 1) * MINUTE });
  const stats = await buildStats('1h', 0);
  const shown = stats.servers.find((server) => server.id === mxoemu.id);
  assert.deepEqual([stats.servers.length, stats.total.peak24, shown.summary.peak, shown.summary.answered], [SERVERS.length, 5 + OTHERS, 5, 3]);
});
