// Fills the built page with the current numbers before it is sent. People see numbers at once,
// and search engines and link previews, which may not run scripts, get them too.
import { escapeHtml as text } from './html.js';
import { assumedOffline, counted, onlineNote } from './status.js';

// The project links in the title bar: the macOS guide and this site's code.
const MAC_LINK =
  '<a class="mac" href="https://github.com/mxo-rebirth/mxo-apple-silicon" target="_blank" rel="noopener noreferrer" data-own>' +
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="10" height="7" rx="1"/><path d="M1.5 12.5h13l-1 1h-11z"/></svg>Play on a Mac</a>';
const CODE_LINK =
  '<a href="https://github.com/mxo-rebirth/whoisjackedin" target="_blank" rel="noopener noreferrer" data-own title="This site\'s code on GitHub" aria-label="This site\'s code on GitHub">' +
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 4 2 8l3.5 4M10.5 4 14 8l-3.5 4M9 2.5 7 13.5"/></svg>Code</a>';
const OWN_LINKS = `<nav class="own-links" id="own-links" aria-label="This project">${MAC_LINK}${CODE_LINK}</nav>`;

/**
 * `stats` is what the stats endpoint returns. `analytics` adds the host's visitor script, which keeps only a month,
 * so the site's own counter stays the long-term record.
 */
export function renderPage(template, stats, { analytics = false } = {}) {
  const live = stats.servers.filter((server) => counted(server.now));
  const total = live.reduce((sum, server) => sum + server.now.players, 0);
  const peaks = stats.total ?? {};
  const said = (now) => {
    if (assumedOffline(now)) return 'assumed offline';
    return counted(now) ? now.players : 'offline';
  };
  const each = stats.servers.map((server) => `${server.name} ${said(server.now)}`).join(', ');
  const noun = total === 1 ? 'player' : 'players';
  const summary = live.length
    // Plain words and under ~155 characters, so search results show all of it.
    ? `${total} ${noun} online now: ${each}. Live player counts, peaks and uptime for The Matrix Online private servers.`
    : null;
  // Each swap is a function, so a "$" in the data is never read as a pattern.
  const put = (page, marker, value) => page.replace(marker, () => value);
  let page = template.replace('<span id="own-links"></span>', () => OWN_LINKS);
  if (analytics) page = page.replace('</body>', () => '<script defer src="/_vercel/insights/script.js"></script>\n</body>');
  if (live.length) {
    page = put(page, 'id="total-now">–<', `id="total-now">${total}<`);
    page = put(page, 'id="total-peak24">–<', `id="total-peak24">${Math.max(peaks.peak24 ?? 0, total)}<`);
    page = put(page, 'id="total-record">–<', `id="total-record">${Math.max(peaks.recordPeak ?? 0, total)}<`);
  }
  page = put(page, 'id="total-note">&nbsp;<', `id="total-note">${onlineNote(stats.servers)}<`);
  if (summary) {
    page = page.replace(/(<meta name="description" content=")[^"]*(")/, (_, a, b) => a + text(summary) + b);
    page = page.replace(/(<meta property="og:description" content=")[^"]*(")/, (_, a, b) => a + text(summary) + b);
  }
  // The same numbers, handed to the page's script so it can draw everything without waiting.
  return put(page, '<script type="application/json" id="boot">null</script>', `<script type="application/json" id="boot">${JSON.stringify(stats).replaceAll('<', '\\u003c')}</script>`);
}
