// Without a database the page shows the live answers only.
import assert from 'node:assert/strict';
import { test } from 'node:test';

delete process.env.MXO_DATA_DIR;
delete process.env.KV_REST_API_URL;
delete process.env.KV_REST_API_TOKEN;
const { buildStats } = await import('../lib/stats.js');

const FEED = { servers: [{ id: 1, name: 'Reality', status: 0 }, { id: 2, name: 'Phosphor', status: 1, numPlayers: 3 }] };

test("a live answer is shown without what only the sampler uses, such as the worlds' codes", async (t) => {
  // Every feed gets MxOEmu's answer, which only its own reader takes. No address is reached.
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(FEED)));
  const stats = await buildStats('24h', 0);
  const { now } = stats.servers.find((server) => server.id === 'mxoemu');
  assert.equal(stats.storage, false);
  assert.deepEqual(Object.keys(now), ['ok', 'online', 'players', 'checkedAt', 'details', 'at']);
  const worlds = [{ name: 'Reality', players: null }, { name: 'Phosphor', players: 3 }];
  assert.deepEqual([now.online, now.players, now.details], [true, 3, [{ label: 'Worlds', value: 'Reality down, Phosphor 3', worlds }]]);
});
