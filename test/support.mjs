// What the tests share: a throwaway data folder and made-up answers from the servers.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after } from 'node:test';

export const MINUTE = 60_000;

/**
 * A fresh data folder for this test file, gone when it ends. Call it before importing the code under test.
 * Every request fails from then on, so a page built from old readings cannot reach a feed.
 */
export async function useTempStore(name) {
  const dir = await mkdtemp(path.join(tmpdir(), `mxo-${name}-`));
  process.env.MXO_DATA_DIR = dir;
  delete process.env.KV_REST_API_URL;
  globalThis.fetch = async () => {
    throw new Error('offline in tests');
  };
  after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A server that says it is down for maintenance, and one whose status page gave no answer. */
export const down = { ok: true, online: false, players: 0, checkedAt: null, details: [{ label: 'Status', value: 'maintenance' }] };
export const silent = { ok: false, error: 'timeout' };

/** A server that is up with this many players. */
export const up = (players) => ({ ok: true, online: true, players, checkedAt: null, details: [] });

/** One round of answers: the first server gets `first`, the second `second`, the rest are up with one player. */
export const roundOf = (servers) => (first, second = up(1)) => servers.map((_, i) => [first, second][i] ?? up(1));

/** Saves a state and its lines where the page looks for them. Call it after `useTempStore`. */
export async function saveReadings(state, lines) {
  const [{ STATE_KEY, rawKey }, { dayOf }, { write }] = await Promise.all([import('../lib/keys.js'), import('../lib/time.js'), import('../lib/store.js')]);
  const byDay = new Map();
  lines.forEach((line) => {
    const day = dayOf(Number(line.split(';')[0]) * 1000);
    byDay.set(day, (byDay.get(day) ?? '') + line);
  });
  await write([...[...byDay].map(([day, text]) => ({ set: [rawKey(day), text] })), { set: [STATE_KEY, JSON.stringify(state)] }]);
}

