// The local server runs the same functions as the live site, with the same rewrites and headers. This starts it
// on made-up data and asks it what a browser would. It needs a build (npm run build) and is skipped without one.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');
const built = existsSync(path.join(ROOT, 'public', 'page.html'));
const PORT = 5297;
const base = `http://127.0.0.1:${PORT}`;
let dir;
let child;

before(async () => {
  if (!built) return;
  dir = await mkdtemp(path.join(tmpdir(), 'mxo-server-'));
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'seed.mjs'), dir, '2'], { stdio: 'ignore' });
  const env = { ...process.env, MXO_DATA_DIR: dir, MXO_NO_TIMER: '1', PORT: String(PORT) };
  for (const name of ['CRON_SECRET', 'VERCEL', 'KV_REST_API_URL', 'KV_REST_API_TOKEN']) delete env[name];
  child = spawn(process.execPath, [path.join(ROOT, 'server.js')], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve) => child.stdout.on('data', (chunk) => String(chunk).includes('Who is jacked in') && resolve()));
});
after(async () => {
  child?.kill();
  if (dir) await rm(dir, { recursive: true, force: true });
});

const get = (address, headers = {}) => fetch(base + address, { headers, redirect: 'manual' });
const only = built ? test : test.skip;

only('the page comes with its numbers and the security headers from the settings', async () => {
  const res = await get('/');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  const page = await res.text();
  assert.match(page, /id="boot">\{"now":/);
  assert.ok(!page.includes('api/model'), 'the public page has no trace of the private part');
  assert.match(page, /github\.com\/mxo-rebirth\/whoisjackedin"/, 'the code link is there');
  assert.match(page, /github\.com\/mxo-rebirth\/mxo-apple-silicon"/, 'the macOS guide link is there');
});

only('a search engine gets no live numbers to quote, and a link preview gets them', async () => {
  const page = await (await get('/')).text();
  const tag = (mark) => page.match(new RegExp(`<[a-z]+ [^>]*${mark}[^>]*>`))?.[0] ?? '';
  assert.match(tag('name="description"'), /content="[^"0-9]+"/, 'the search description is the fixed text');
  assert.match(tag('property="og:description"'), /content="\d+ players? online now: /);
  for (const block of ['id="updated"', 'id="banner"', 'class="card hero"', 'id="server-cards"', 'id="history-off"', 'id="recorded"']) {
    assert.match(tag(block), / data-nosnippet/, `${block} is marked as not to be quoted`);
  }
});

only('the private link, its cookie, and switching it off', async () => {
  const linked = await get('/HL-0000-0000-0000-0000-0000');
  assert.match(await linked.text(), /api\/model\?f=cast\.js&k=HL-0000-0000-0000-0000-0000/);
  assert.match(linked.headers.get('set-cookie'), /^hardline=HL-0000-0000-0000-0000-0000;.*HttpOnly/);
  assert.doesNotMatch(linked.headers.get('set-cookie'), /Secure/, 'plain http on your own computer');
  assert.equal(linked.headers.get('cache-control'), 'private, no-store');
  // The cookie alone reaches the page through the rewrite.
  assert.match(await (await get('/', { cookie: 'hardline=HL-0000-0000-0000-0000-0000' })).text(), /api\/model\?f=cast\.js/);
  const off = await get('/HL-0', { cookie: 'hardline=HL-0000-0000-0000-0000-0000' });
  assert.ok(!(await off.text()).includes('api/model'));
  assert.match(off.headers.get('set-cookie'), /^hardline=; Max-Age=0/);
});

only('the app manifest starts at the code only for a good code', async () => {
  const good = await get('/api/manifest?code=HL-0000-0000-0000-0000-0000');
  assert.equal((await good.json()).start_url, '/HL-0000-0000-0000-0000-0000');
  assert.equal(good.headers.get('cache-control'), 'private, no-store');
  assert.equal((await (await get('/api/manifest?code=HL-0')).json()).start_url, '/');
  assert.equal((await (await get('/manifest.webmanifest')).json()).start_url, '/');
});

only('the numbers, and the parameters they refuse', async () => {
  const res = await get('/api/stats?range=7d&tz=2');
  assert.equal(res.status, 200);
  const stats = await res.json();
  assert.equal(stats.history.range, '7d');
  assert.ok(!('page' in stats), 'visit totals are not public');
  assert.equal((await get('/api/stats?range=7d&nope=1')).status, 400);
  assert.equal((await get('/api/stats?range=2y')).status, 400);
  assert.equal((await get('/api/stats?tz=99')).status, 400);
});

only('the private files need the key', async () => {
  // A copy without the built characters answers "not found" here too.
  if (existsSync(path.join(ROOT, 'art', 'models', 'flood.bin'))) assert.equal((await get('/api/model?f=flood.bin&k=HL-0000-0000-0000-0000-0000')).status, 200);
  assert.equal((await get('/api/model?f=flood.bin')).status, 404);
  const script = await get('/api/model?f=cast.js&k=HL-0000-0000-0000-0000-0000');
  if (script.status === 200) assert.equal(script.headers.get('cache-control'), 'private, no-cache', 'the script is checked for a newer one every time');
  assert.equal((await get('/api/model?f=../.env.local&k=HL-0000-0000-0000-0000-0000')).status, 404);
});

only('built files are served, nothing outside public/ is', async () => {
  const script = (await readdir(path.join(ROOT, 'public', 'assets'))).find((name) => /^app-.+\.js$/.test(name));
  assert.equal((await get(`/assets/${script}`)).status, 200);
  assert.equal((await get('/robots.txt')).status, 200);
  // The app: its manifest, icons and service worker, and a security policy that lets the manifest load.
  const manifest = await get('/manifest.webmanifest');
  assert.equal(manifest.status, 200);
  assert.match(manifest.headers.get('content-security-policy'), /manifest-src 'self'/);
  const app = await manifest.json();
  for (const icon of app.icons) assert.equal((await get(icon.src)).status, 200, icon.src);
  assert.equal((await get('/sw.js')).status, 200);
  for (const address of ['/../package.json', '/%2e%2e/package.json', '/api/nothing', '/server.js']) assert.equal((await get(address)).status, 404, address);
  assert.equal((await fetch(`${base}/api/hit`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 204);
  assert.equal((await get('/api/collect')).status, 401, 'the sampler needs the secret, as on the site');
});
