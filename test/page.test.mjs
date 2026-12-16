// The page is sent with the current numbers already written in.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { renderPage } from '../lib/page.js';
import { SERVERS } from '../lib/sources.js';

const template = '<meta name="description" content="x"><meta property="og:description" content="y"><b id="total-now">–</b><b id="total-peak24">–</b><b id="total-record">–</b><i id="total-note">&nbsp;</i><script type="application/json" id="boot">null</script>';
const server = (name, now) => ({ name, now });
const stats = {
  total: { peak24: 3, recordPeak: 20 },
  servers: [server('A', { ok: true, online: true, players: 4 }), server('B</script>', { ok: true, online: true, players: 1 }), server('C', { ok: false })],
};

test('the totals count only servers with a trusted answer', () => {
  const page = renderPage(template, stats);
  assert.match(page, /id="total-now">5</);
  assert.match(page, /id="total-peak24">5</); // never below the count right now
  assert.match(page, /id="total-record">20</);
  assert.match(page, /id="total-note">2 of 3 servers online</);
});

test('the search description carries no numbers, as a search engine shows its copy for days', () => {
  const page = renderPage(template, stats);
  assert.match(page, /<meta name="description" content="x">/);
  assert.match(page, /<meta property="og:description" content="5 players online now: A 4, /, 'the link preview does, as it is made when shared');
});

test('the descriptions written by hand name every server', async () => {
  const source = await readFile(new URL('../src/index.html', import.meta.url), 'utf8');
  const texts = {
    'the search description': source.match(/<meta name="description" content="([^"]*)"/)?.[1],
    'the link preview without numbers': source.match(/<meta property="og:description" content="([^"]*)"/)?.[1],
    'the site data for search engines': JSON.parse(source.match(/<script type="application\/ld\+json">(.*?)<\/script>/)?.[1] ?? '{}').description,
  };
  for (const [where, text] of Object.entries(texts)) {
    for (const { name } of SERVERS) assert.ok(text?.includes(name), `${name} is missing in ${where}`);
  }
});

test('a server assumed offline is named as that, not as online with nobody on', () => {
  const page = renderPage(template, { ...stats, servers: [stats.servers[0], server('B', { ok: true, online: true, players: 0, emptySince: 5 })] });
  assert.match(page, /og:description" content="4 players online now: A 4, B assumed offline\./);
  assert.match(page, /id="total-note">1 of 2 servers online, 1 assumed offline</);
});

test('the analytics script is added only when asked for', () => {
  assert.ok(!renderPage(`${template}</body>`, stats).includes('insights'));
  assert.match(renderPage(`${template}</body>`, stats, { analytics: true }), /<script defer src="\/_vercel\/insights\/script\.js"><\/script>\n<\/body>/);
});

test('nothing in the data can close the script tag it is handed over in', () => {
  const page = renderPage(template, stats);
  assert.ok(!page.includes('B</script>'));
  assert.match(page, /B\\u003c\/script>/);
  assert.match(page, /og:description" content="5 players online now: A 4, B&lt;\/script&gt; 1, C offline\./);
});
