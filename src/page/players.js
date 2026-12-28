// The main chart: operatives jacked in over the chosen range, with its legend, zoom and table view.
import { assumedIn, assumedThrough, hiddenServers, inViewOrder, RANGE_LABEL, serversInView, stats } from './state.js';
import { amount, DAY, dayLabel, dayTimeFmt, MINUTE, monthDayFmt, niceStep, timeFmt } from './format.js';
import { $, headCell, html } from './dom.js';
import { pref, setPref } from './prefs.js';
import { arrowKeys, AXIS_LINE, AXIS_TEXT, chartIn, charts, colorOf, fade, INK, key, mix, MONO, serverHead, serverRow, serversTip, showTipAt, SPLIT_LINE, stillPage, TIP, tipBox } from './look.js';
import { statusOf } from './cards.js';

export let zoom = { start: 0, end: 100 }; // the part of the loaded period on show, in percent

// What the chart draws: a line per server, the servers as layers on each other, or one line for all of them.
let style = 'lines';
const lined = () => style === 'lines';
const stacked = () => style === 'stacked';
const summed = () => style === 'together';

export const legendValues = new Map(); // server id -> the number shown next to its name

/** The legend is both a switch (click to hide or show a server) and the readout for the chart. */
export function renderLegend() {
  legendValues.clear();
  $('players-legend').replaceChildren(
    ...serversInView().map((server) => {
      const item = html('button');
      item.type = 'button';
      item.setAttribute('aria-pressed', String(!hiddenServers.has(server.id)));
      const value = html('strong');
      legendValues.set(server.id, value);
      item.append(key(server.id), server.name, value);
      item.addEventListener('click', () => {
        if (hiddenServers.has(server.id)) hiddenServers.delete(server.id);
        else hiddenServers.add(server.id);
        if (hiddenServers.size === stats.servers.length) hiddenServers.clear();
        renderPlayers();
      });
      return item;
    }),
  );
}

export const PLAYERS_GRID = { left: 40, right: 16, top: 14, bottom: 84 };
// The most round steps the scale takes to reach its top. With fewer, more of the chart stays empty.
const SCALE_STEPS = 5;
// Pixels kept above a peak's dot for its number.
const PEAK_LABEL_PX = 18;
// Pixels from the line up to the middle of the heart. On the line it would be lost in it, as both have one color.
const HEART_LIFT_PX = 12;

export const sliderLook = () => ({
  type: 'slider',
  left: PLAYERS_GRID.left,
  right: PLAYERS_GRID.right,
  bottom: 10,
  height: 38,
  backgroundColor: fade(INK.grid, 0.5),
  borderColor: 'transparent',
  fillerColor: fade(INK.accent, 0.1),
  dataBackground: { lineStyle: { color: INK.accentDim, opacity: 0.5, width: 1 }, areaStyle: { color: INK.accentDim, opacity: 0.22 } },
  selectedDataBackground: { lineStyle: { color: INK.accent, opacity: 0.9, width: 1 }, areaStyle: { color: INK.accent, opacity: 0.3 } },
  handleSize: '70%',
  handleStyle: { color: INK.accent, borderColor: INK.accent },
  moveHandleSize: 5,
  moveHandleStyle: { color: INK.accentDim, opacity: 0.7 },
  brushStyle: { color: fade(INK.accent, 0.2) },
  emphasis: { handleStyle: { color: INK.text, borderColor: INK.text }, moveHandleStyle: { color: INK.accent, opacity: 1 } },
  textStyle: { color: INK.soft, fontFamily: MONO, fontSize: 11 },
  labelFormatter: (value) => dayTimeFmt.format(value),
});

// How wide one point of the chart may be. All of them line up with the clock and the calendar.
export const STEP_WIDTHS = [2, 4, 6, 10, 20, 30, 60, 120, 180, 360, 1440, 2 * 1440, 7 * 1440, 14 * 1440, 28 * 1440].map((minutes) => minutes * MINUTE);

export let shownRange = null; // the range the chart was last drawn for

export let settle = null; // timer: the chart is redrawn once zooming stops

export let steps = []; // what the chart is drawing, see joinSteps

export let stepMs = 0;

export const isZoomed = () => zoom.start > 0.01 || zoom.end < 99.99;

/** The stretch of time the chart covers: the loaded range, starting where the data starts. */
export function chartSpan() {
  const { from, to, points } = stats.history;
  return { from: points.length ? Math.max(from, points[0][0]) : from, to };
}

/** The period the chart is zoomed to. */
export function shownWindow() {
  const { from, to } = chartSpan();
  return { from: from + ((to - from) * zoom.start) / 100, to: from + ((to - from) * zoom.end) / 100 };
}

/** The lower of the lowest count so far and the next. Where one of them was not kept (null), the lowest is not known. */
const lowerKept = (soFar, next) => (soFar === null || next === null ? null : Math.min(soFar ?? next, next));

/**
 * Adds a saved step's most and fewest seen at once on all servers together to a joined step. Before `togetherSince`
 * the most was not kept, and before `togetherMinSince` the fewest, so a step that reaches back there is unsure of it.
 */
function joinTogether(step, k, end) {
  const { together = [], togetherSince = Infinity, togetherMin = [], togetherMinSince = Infinity } = stats.history;
  if (end <= togetherSince) step.unsure = true;
  else if (together[k] != null) step.together = Math.max(step.together ?? 0, together[k]);
  if (end <= togetherMinSince) step.minUnsure = true;
  else if (togetherMin[k] != null) step.togetherMin = Math.min(step.togetherMin ?? togetherMin[k], togetherMin[k]);
}

/**
 * Joins the saved steps into about ninety points. Zoomed in, a step holds from 45 to 180 points, so the shape stays.
 * Each step is { start, end, mean, min, max }, with one entry per server, null where nothing is known. `together`
 * and `togetherMin` are the most and the fewest seen at once on all servers together, which are not known where the
 * step is `unsure` or `minUnsure`.
 */
export function joinSteps() {
  const { bucketMs, points, means, mins, to } = stats.history;
  const view = shownWindow();
  // The finest choice is the saved step itself.
  const fits = [bucketMs, ...STEP_WIDTHS.filter((size) => size > bucketMs && size % bucketMs === 0)];
  const span = view.to - view.from;
  const keep = isZoomed() && fits.includes(stepMs) && span / stepMs >= 45 && span / stepMs <= 180;
  const width = keep ? stepMs : (fits.find((size) => span / size <= 90) ?? fits.at(-1));
  // Joined steps start on local clock times, so a day-wide step is a local day.
  const shift = -new Date().getTimezoneOffset() * MINUTE;
  const joined = [];
  points.forEach((row, k) => {
    const start = Math.floor((row[0] + shift) / width) * width - shift;
    let step = joined.at(-1);
    if (!step || step.start !== start) {
      const blank = (fill) => row.slice(1).map(() => fill);
      // A server's `min` is undefined until one of its saved steps is read.
      step = { start, end: Math.min(start + width, to), sum: blank(0), count: blank(0), max: blank(null), min: Array.from({ length: row.length - 1 }), together: null, unsure: false, togetherMin: null, minUnsure: false };
      joined.push(step);
    }
    joinTogether(step, k, row[0] + bucketMs);
    row.slice(1).forEach((max, i) => {
      if (max === null) return;
      // Data saved by an older version of the page has no averages and no lowest counts. The highest stands in for the average.
      step.sum[i] += means?.[k]?.[i] ?? max;
      step.count[i] += 1;
      step.max[i] = Math.max(step.max[i] ?? 0, max);
      step.min[i] = lowerKept(step.min[i], mins?.[k]?.[i] ?? null);
    });
  });
  joined.forEach((step) => {
    step.mean = step.sum.map((sum, i) => (step.count[i] ? sum / step.count[i] : null));
    step.min = step.min.map((min) => min ?? null);
  });
  return { joined, width };
}

export function resetZoom() {
  charts.get($('players-chart'))?.dispatchAction({ type: 'dataZoom', dataZoomIndex: 0, start: 0, end: 100 });
}

/** A length of time in words, for "averaged over ...". */
export function lengthWords(ms) {
  const minutes = Math.round(ms / 60000);
  if (minutes < 60) return `${minutes} minutes`;
  if (minutes < 1440) return minutes === 60 ? 'an hour' : `${amount(minutes / 60)} hours`;
  return minutes === 1440 ? 'a day' : `${amount(minutes / 1440)} days`;
}

/** The line above the chart: which period is on show, and how fine the steps are. */
export function renderPlayersHead() {
  const { range: name, bucketMs, from } = stats.history;
  const view = shownWindow();
  // Say so when the saved history is shorter than the selected range.
  const partial = !isZoomed() && name !== 'all' && stats.since && stats.since - from > 2 * bucketMs;
  $('players-sub').textContent =
    (isZoomed() ? `${dayTimeFmt.format(view.from)} to ${dayTimeFmt.format(view.to)}` : RANGE_LABEL[name]) +
    (stepMs ? `, averaged over ${lengthWords(stepMs)}` : '') +
    (stepMs && shaded() ? ', min to max shaded' : '') +
    (partial ? `, counting since ${dayTimeFmt.format(stats.since)}` : '');
  $('zoom-reset').hidden = !isZoomed();
}

export function timeLabel(value) {
  const date = new Date(value);
  if (date.getHours() || date.getMinutes()) return timeFmt.format(date);
  const view = shownWindow();
  return view.to - view.from > 14 * DAY ? monthDayFmt.format(date) : dayLabel(date);
}

/** A step in words: its date when it is a whole day, its first and last date when it is several, else its times. */
function stepLabel(step) {
  const atMidnight = (t) => new Date(t).getHours() === 0 && new Date(t).getMinutes() === 0;
  if (!atMidnight(step.start) || !atMidnight(step.end)) return `${dayTimeFmt.format(step.start)} to ${timeFmt.format(step.end)}`;
  const [first, last] = [step.start, step.end - 1].map((t) => monthDayFmt.format(t));
  return first === last ? first : `${first} to ${last}`;
}

/** The numbers beside the names in the legend: the count on each server right now. */
export function renderReadout() {
  const values = stats.servers.map((server) => (statusOf(server.now).counted ? server.now.players : null));
  stats.servers.forEach((server, i) => legendValues.get(server.id)?.replaceChildren(values[i] === null ? '–' : String(values[i])));
  const counted = values.filter((value, i) => value !== null && !hiddenServers.has(stats.servers[i].id));
  const sum = counted.reduce((total, value) => total + value, 0);
  const known = counted.length;
  $('players-readout').textContent = `right now: ${known ? `${sum} together` : 'no data'}`;
}

export function playersTip(t) {
  const step = steps.find((item) => t >= item.start && t < item.end);
  if (!step) return tipBox(dayTimeFmt.format(t), 'not recorded', []);
  const onShow = serversInView().filter((server) => !hiddenServers.has(server.id));
  const down = onShow.filter((server) => server.allTime.outages.some((o) => o.from < step.end && o.to > step.start));
  const assumed = onShow.filter((server) => assumedIn(server, step.start, step.end).length);
  // A server with an outage at this moment gets a line of its own: "MxO Revived down".
  return serversTip(
    stepLabel(step),
    'avg',
    stats.servers.map((server, i) => (hiddenServers.has(server.id) ? undefined : step.mean[i])),
    {
      together: true,
      notes: [...down.map((server) => ({ text: `${server.name} down` })), ...assumed.map((server) => ({ text: `${server.name} assumed offline`, tone: 'assumed' }))],
      spread: { mins: step.min, maxes: step.max, togetherMin: fewestAt(step, onShow), togetherMax: mostAt(step, onShow) },
    },
  );
}

/** A new step reshapes the lines, so the old picture fades out over them. Animating the lines pairs wrong points. */
function renderZoomed() {
  const node = $('players-chart');
  // The peaks and live dots sit on a layer of their own.
  const layers = [...node.querySelectorAll('canvas')];
  if (stillPage || !layers.length) {
    renderPlayers();
    return;
  }
  const copy = document.createElement('canvas');
  copy.width = layers[0].width;
  copy.height = layers[0].height;
  layers.forEach((layer) => copy.getContext('2d').drawImage(layer, 0, 0));
  Object.assign(copy.style, { position: 'absolute', pointerEvents: 'none', left: `${node.offsetLeft}px`, top: `${node.offsetTop}px`, width: `${node.clientWidth}px`, height: `${node.clientHeight}px` });
  node.after(copy);
  try {
    renderPlayers();
  } finally {
    copy.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 400, easing: 'ease-out' }).finished.finally(() => copy.remove());
  }
}

/** A redraw mid-gesture would reshape the lines under the pointer. A pinch ends when its last finger lifts. */
function redrawWhenZoomStops(chart, node) {
  const down = new Set();
  let owed = false;
  const redraw = () => {
    owed = false;
    renderZoomed();
  };
  chart.on('datazoom', (event) => {
    const { start, end } = event.batch?.[0] ?? event;
    if (typeof start !== 'number' || typeof end !== 'number') return;
    zoom = { start, end };
    renderPlayersHead();
    clearTimeout(settle);
    owed = true;
    if (!down.size) settle = setTimeout(redraw, 300);
  });
  node.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    down.add(event.pointerId);
    clearTimeout(settle);
  }, true);
  const letGo = (event) => {
    down.delete(event.pointerId);
    if (!down.size && owed) redraw();
  };
  addEventListener('pointerup', letGo);
  addEventListener('pointercancel', letGo);
  // A context menu or leaving the window can swallow the pointerup.
  const forget = () => {
    down.clear();
    if (owed) redraw();
  };
  node.addEventListener('contextmenu', forget);
  addEventListener('blur', forget);
}

/** Zoom by dragging across the chart. Touch is left alone so the page can still scroll. */
export function wirePlayers(chart, node) {
  redrawWhenZoomStops(chart, node);

  const box = $('zoom-box');
  let drag = null;
  const xOf = (event) => event.clientX - node.getBoundingClientRect().left;
  node.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'touch' || event.button !== 0 || !stats) return;
    const y = event.clientY - node.getBoundingClientRect().top;
    if (!chart.containPixel({ gridIndex: 0 }, [xOf(event), y])) return;
    drag = { x: xOf(event), to: null, id: event.pointerId };
  });
  node.addEventListener('pointermove', (event) => {
    if (!drag) return;
    const x = Math.min(node.clientWidth - PLAYERS_GRID.right, Math.max(PLAYERS_GRID.left, xOf(event)));
    if (drag.to === null && Math.abs(x - drag.x) < 6) return;
    if (drag.to === null) node.setPointerCapture(drag.id);
    drag.to = x;
    box.hidden = false;
    box.style.left = `${Math.min(drag.x, x)}px`;
    box.style.width = `${Math.abs(x - drag.x)}px`;
    box.style.top = `${PLAYERS_GRID.top}px`;
    box.style.height = `${chart.getHeight() - PLAYERS_GRID.top - PLAYERS_GRID.bottom}px`;
  });
  const finish = (apply) => {
    const done = drag;
    drag = null;
    box.hidden = true;
    if (!apply || !done || done.to === null) return;
    const { from, to } = chartSpan();
    const { bucketMs } = stats.history;
    let a = chart.convertFromPixel({ xAxisIndex: 0 }, Math.min(done.x, done.to));
    let b = chart.convertFromPixel({ xAxisIndex: 0 }, Math.max(done.x, done.to));
    // Never closer than two steps.
    if (b - a < 2 * bucketMs) {
      const middle = (a + b) / 2;
      a = middle - bucketMs;
      b = middle + bucketMs;
    }
    const share = (t) => Math.min(100, Math.max(0, ((t - from) / (to - from)) * 100));
    chart.dispatchAction({ type: 'dataZoom', dataZoomIndex: 0, start: share(a), end: share(b) });
  };
  // Heard on the window, as a release outside the chart does not always reach it. In the capture phase, so the
  // zoom lands while the pointer still counts as down and the chart redraws at once.
  const ours = (event) => drag?.id === event.pointerId;
  addEventListener('pointerup', (event) => ours(event) && finish(true), true);
  // Capture lost with the button still held is no choice made.
  node.addEventListener('lostpointercapture', (event) => ours(event) && finish(false));
  addEventListener('pointercancel', (event) => ours(event) && finish(false));
  addEventListener('blur', () => finish(false));
  node.addEventListener('dblclick', resetZoom);

  const inView = () => {
    const view = shownWindow();
    return steps.filter((step) => step.end > view.from && step.start < view.to);
  };
  arrowKeys(
    node,
    () => inView().length,
    (index) => {
      const view = shownWindow();
      const step = inView()[index];
      showTipAt(chart, Math.min(view.to, Math.max(view.from, (step.start + step.end) / 2)));
    },
  );
}

/** The legend, the readout, the table's head and the switches above the chart, in step with what is drawn. */
function syncControls() {
  renderLegend();
  renderReadout();
  renderPlayersHead();
  document.querySelectorAll('[data-mode]').forEach((button) => {
    button.setAttribute('aria-pressed', String(button.dataset.mode === style));
  });
  // The layers of the stacked view leave no room for a band.
  $('spread-box').hidden = stacked();
  $('spread-switch').setAttribute('aria-pressed', String(shaded()));
}

/** The room a mark with its number takes above the point it marks, in pixels. */
const markRoom = () => PEAK_LABEL_PX + (summed() ? HEART_LIFT_PX : 0);

/** Whether each line lies in a band from the lowest to the highest count of its steps. The stacked view has none. */
const shaded = () => spread[style] ?? false;

/** The most seen at once on all servers together in a step. Known for all of them only, so not with one switched off. */
const mostAt = (step, shown) => (shown.length === stats.servers.length && !step.unsure ? step.together : null);

/** The fewest, known in the same way. */
const fewestAt = (step, shown) => (shown.length === stats.servers.length && !step.minUnsure ? step.togetherMin : null);

/** The y scale for what is on show: its top, the tick values, how much one pixel is worth, and a small nudge
 * that keeps lines with the same value a couple of pixels apart. */
function scaleOf(chart, shown, view) {
  // The scale fits what is on show, so zooming in on a quiet period still fills the chart.
  const sumOf = (step) => shown.reduce((sum, i) => sum + (step.mean[i] ?? 0), 0);
  // A band reaches up to the highest count, so the scale has to hold that.
  const reachOf = (step, i) => (shaded() ? step.max[i] : step.mean[i]) ?? 0;
  const mostOf = (step) => (shaded() ? (mostAt(step, shown) ?? 0) : 0);
  const topOf = { lines: (step) => Math.max(0, ...shown.map((i) => reachOf(step, i))), stacked: sumOf, together: (step) => Math.max(sumOf(step), mostOf(step)) }[style];
  const plotHeight = Math.max(60, chart.getHeight() - PLAYERS_GRID.top - PLAYERS_GRID.bottom);
  const highest = Math.max(4, ...steps.filter((step) => step.end > view.from && step.start < view.to).map(topOf));
  // A view with lines keeps room above the highest one for the mark at its max.
  const peak = stacked() ? highest : highest / (1 - markRoom() / plotHeight);
  const tick = niceStep(peak / SCALE_STEPS, true);
  const yMax = Math.ceil(peak / tick) * tick;
  const ticks = Array.from({ length: Math.round(yMax / tick) + 1 }, (_, i) => i * tick);
  // A few pixels of room above and below, so a line on the edge is not cut.
  const pixel = yMax / (plotHeight - 10);
  // Lines that sit on the same value are nudged a couple of pixels apart so each stays visible.
  const nudge = (k) => (lined() ? (k - (shown.length - 1) / 2) * 2 * pixel : 0);
  return { yMax, ticks, pixel, nudge };
}

/** Each shown server's line, one point per joined step, and the total of all of them. */
function tracksOf(shown, from, to, nudge) {
  // One point per joined step, in the middle of it.
  const tracks = shown.map(() => []);
  const totals = [[from, null]];
  const xOf = middleOf(from);
  steps.forEach((step) => {
    const x = xOf(step);
    let sum = 0;
    let known = false;
    shown.forEach((i, k) => {
      const value = step.mean[i];
      if (value === null) {
        tracks[k].push([x, null]);
        return;
      }
      known = true;
      sum += value;
      // In the stacked view each server sits on top of the ones before it.
      tracks[k].push([x, stacked() ? sum : value + nudge(k)]);
    });
    totals.push([x, known ? sum : null]);
  });
  totals.push([to, null]);
  return { tracks, totals };
}

/** Outages and spells of a period, in order. */
function downIn(server, from, to) {
  const spells = assumedIn(server, from, to).map((spell) => ({ ...spell, kind: 'assumed' }));
  const outages = server.allTime.outages.filter((o) => o.to > from && o.from < to).map((o) => ({ ...o, from: Math.max(o.from, from), to: Math.min(o.to, to) }));
  return [...outages, ...spells].toSorted((a, b) => a.from - b.from);
}

/** Outages: dotted stretches in the lines view, bands in the other two. Reshapes `tracks` around them. */
function outageLines(servers, shown, tracks, { from, to, nudge }) {
  // A dotted stretch runs from the outage's exact start to its exact end: along zero when the server said it was
  // down or is assumed to be, as a straight bridge when its feed gave no answer.
  const all = shown.map((i) => downIn(servers[i], from, to));
  const banded = lined() ? shown.map(() => []) : all;
  const dotted = shown.map((i, k) => {
    if (!lined()) return [];
    const outages = all[k];
    if (!outages.length) return [];
    const known = tracks[k].filter(([, y]) => y !== null);
    const inside = (x) => outages.some((o) => x >= o.from && x <= o.to);
    const points = [];
    const solid = tracks[k].filter(([x]) => !inside(x));
    const ends = [];
    outages.forEach((o, n) => {
      const prev = outages[n - 1];
      const next = outages[n + 1];
      const before = known.findLast(([x]) => x < o.from && !inside(x));
      const after = known.find(([x]) => x > o.to && !inside(x));
      // Stretches with no reading between them meet, at zero when either is down.
      const readBefore = before && (!prev || before[0] > prev.to) ? before[1] : null;
      const readAfter = after && (!next || after[0] < next.from) ? after[1] : null;
      const ground = nudge(k);
      const atZero = o.kind !== 'unknown';
      const start = readBefore ?? (prev ? ends[n - 1] : (readAfter ?? ground));
      const meetsDown = next && next.kind !== 'unknown';
      const end = readAfter ?? (atZero || meetsDown ? ground : start);
      ends.push(end);
      if (readBefore !== null) solid.push([o.from, start]);
      solid.push([(o.from + o.to) / 2, null]);
      if (readAfter !== null) solid.push([o.to, end]);
      const path = atZero ? [[o.from, start], [o.from, ground], [o.to, ground], [o.to, end]] : [[o.from, start], [o.to, end]];
      points.push(...path, [o.to + 1, null]);
    });
    tracks[k] = solid.toSorted((a, b) => a[0] - b[0]);
    return points;
  });
  return { banded, dotted };
}

/** The dots that mark where each line is now, when the view reaches the present. */
function liveDots(servers, shown, { tracks, totals }) {
  if (stacked() || zoom.end <= 99.9) return [];
  // The totals end on an empty point at the chart's edge, so the last step is the one before it.
  const ends = lined() ? shown.map((i, k) => [tracks[k].at(-1), colorOf(servers[i].id)]) : [[totals.at(-2), INK.accent]];
  return ends.filter(([last]) => last && last[1] !== null).map(([value, color]) => ({ value, itemStyle: { color } }));
}

/** Where a step's point sits: in its middle, or in the middle of what the chart shows of it. */
const middleOf = (from) => (step) => (Math.max(step.start, from) + step.end) / 2;

/** The steps whose point lies in the part on show. */
const stepsIn = (view, xOf) => steps.filter((step) => xOf(step) >= view.from && xOf(step) <= view.to);

/**
 * Each shown server's highest moment in the part on show, where it had anyone on. A peak above the scale sits at
 * its top edge, marked as above. Servers that peak at the same moment with the same count share one number.
 */
function peaksOf(shown, view, { from, yMax, pixel, nudge }) {
  const xOf = middleOf(from);
  const inView = stepsIn(view, xOf);
  const ceiling = yMax - PEAK_LABEL_PX * pixel;
  const marks = shown.map((i, k) => {
    // A visit inside a spell has no line to point at.
    const counts = (step) => !assumedThrough(stats.servers[i], step.start, step.end);
    const best = inView.reduce((top, step) => (counts(step) && (step.max[i] ?? 0) > (top?.max[i] ?? 0) ? step : top), null);
    if ((best?.max[i] ?? 0) <= 0) return null;
    const value = best.max[i];
    return { x: xOf(best), y: Math.min(value, ceiling) + nudge(k), value, above: value > yMax };
  });
  return marks.map((mark, k) => mark && { ...mark, labelled: !marks.slice(0, k).some((other) => other?.x === mark.x && other.value === mark.value) });
}

/** A dot with the number at a server's peak, since the line shows averages and would hide it. */
function peakMark(peak, color) {
  return {
    silent: true,
    animation: false,
    // Above the dots that mark where each line is now.
    zlevel: 1,
    z: 13,
    symbol: 'circle',
    symbolSize: 7,
    itemStyle: { color, borderColor: INK.surface, borderWidth: 1.5 },
    label: { show: Boolean(peak?.labelled), position: 'top', distance: 4, color: INK.text, fontFamily: MONO, fontSize: 11, formatter: () => (peak.above ? `↑${peak.value}` : String(peak.value)) },
    data: peak ? [{ coord: [peak.x, peak.y], value: peak.value }] : [],
  };
}

// The heart of the "Together" button, so the mark and its button stay one shape.
const HEART = document.querySelector('[data-mode="together"] path').getAttribute('d');
const HEART_SIZE = [11, 10];

/**
 * The moment all servers together had the most on at once in the part on show. It is known for all of them only,
 * so not with one switched off, and not where the part on show reaches back to before it was kept.
 */
function togetherPeakOf(shown, view, { from, yMax, pixel }) {
  const xOf = middleOf(from);
  const inView = stepsIn(view, xOf);
  if (shown.length < stats.servers.length || inView.some((step) => step.unsure)) return null;
  const best = inView.reduce((top, step) => ((step.together ?? 0) > (top?.together ?? 0) ? step : top), null);
  if (!best) return null;
  return { x: xOf(best), y: Math.min(best.together, yMax - markRoom() * pixel), value: best.together, above: best.together > yMax, labelled: true };
}

/**
 * Like the mark at a server's max, as a heart in the color of the line of all servers together, filled as on its
 * button. It floats above its point, clear of the line and of a dot on it.
 */
const heartMark = (most) => ({
  ...peakMark(most, INK.accent),
  symbol: `path://${HEART}`,
  symbolSize: HEART_SIZE,
  symbolOffset: [0, -HEART_LIFT_PX],
  symbolKeepAspect: true,
  itemStyle: { color: INK.accent, borderColor: INK.accent, borderWidth: 1.5, borderJoin: 'round' },
});

// How the lines bend between their points. A band keeps to its line only with the same bend.
const CURVE = { smooth: 0.4, smoothMonotone: 'x' };
const TOGETHER_ID = 'together';
// A band is a light fill between two thin edges.
const BAND = { fill: 0.13, edge: 0.45 };

/**
 * The band around each drawn line, point for point, as the chart stacks by place in the list: where it starts and
 * how far up it reaches. It runs from the lowest to the highest count of the step a point falls in, which also goes
 * for a point a line got at an outage's edge, and from the line itself where one of the two is not known.
 */
function bandsOf(shown, tracks, totals, nudge) {
  const stepAt = (x) => steps.find((step) => x >= step.start && x < step.end);
  // A band holds its line, also where its counts come from other readings than the average.
  const ends = (value, [min, max]) => {
    if (min === null && max === null) return null;
    const low = Math.min(min ?? value, value);
    return [low, Math.max(max ?? value, value) - low];
  };
  const around = (line, spreadOf, lift) => {
    const bands = line.map(([x, y]) => (y === null || !stepAt(x) ? null : ends(y - lift, spreadOf(stepAt(x)))));
    return { under: line.map(([x], n) => [x, bands[n] ? bands[n][0] + lift : null]), rise: line.map(([x], n) => [x, bands[n] ? bands[n][1] : null]) };
  };
  return {
    own: shown.map((i, k) => around(tracks[k], (step) => [step.min[i], step.max[i]], nudge(k))),
    all: around(totals, (step) => [fewestAt(step, shown), mostAt(step, shown)], 0),
  };
}

/** A band around a line: its lower edge, with the way up to its upper edge stacked on it as a fill. */
function bandOver(id, { under, rise }, color) {
  const edge = { type: 'line', stack: `${id}-band`, ...CURVE, symbol: 'none', silent: true, animation: false, z: 2, lineStyle: { width: 1, color, opacity: BAND.edge }, tooltip: { show: false } };
  return [
    { ...edge, id: `${id}-under`, data: under },
    // Stacked whatever the sign, as a line at zero is nudged a little below it.
    { ...edge, id: `${id}-band`, stackStrategy: 'all', data: rise, areaStyle: { color, opacity: BAND.fill } },
  ];
}

/** The bands of the lines on show: each server's, or the one of all servers together. */
function bandSeries(servers, shown, { tracks, totals, nudge }) {
  const { own, all } = bandsOf(shown, tracks, totals, nudge);
  return lined() ? shown.flatMap((i, k) => bandOver(servers[i].id, own[k], colorOf(servers[i].id))) : bandOver(TOGETHER_ID, all, INK.accent);
}

/** What a line of the chart has whichever it is: a server's or the one of all servers together. */
const lineLook = (color) => ({ type: 'line', ...CURVE, showSymbol: false, symbol: 'circle', symbolSize: 9, itemStyle: { color, borderColor: INK.surface, borderWidth: 2 } });

function seriesOf(servers, shown, { tracks, totals, banded, dotted, live, peaks, most, from, to }) {
  const layered = stacked();
  const alone = summed();
  return [
    // Never drawn. It gives the strip under the chart its shape.
    { id: 'total', type: 'line', data: totals, symbol: 'none', silent: true, animation: false, lineStyle: { opacity: 0 }, tooltip: { show: false } },
    // All servers together, in the view that shows nothing else.
    {
      ...lineLook(INK.accent),
      id: TOGETHER_ID,
      data: alone ? totals : [],
      z: 3,
      lineStyle: { width: 2, color: INK.accent },
      emphasis: { lineStyle: { width: 2 } },
      markPoint: heartMark(most),
    },
    ...shown.map((i, k) => {
      const server = servers[i];
      const color = colorOf(server.id);
      return {
        ...lineLook(color),
        id: server.id,
        name: server.name,
        // Without its line a server still shows its outages.
        data: alone ? [] : tracks[k],
        // Paint order comes from the place in the list, not from the order the chart first saw the series in.
        z: layered ? 10 - k : 3 + k,
        // Stacked layers: a bright line along each layer's top and a dim fill that fades towards the bottom,
        // so the shape reads from its edges instead of from blocks of solid color.
        lineStyle: { width: layered ? 1.5 : 2, color },
        areaStyle: layered
          ? { opacity: 1, color: { type: 'linear', x: 0, y: 0, x2: 0, y2: 1, colorStops: [{ offset: 0, color: mix(color, INK.surface, 0.42) }, { offset: 1, color: mix(color, INK.surface, 0.14) }] } }
          : { opacity: 0 },
        emphasis: { lineStyle: { width: layered ? 1.5 : 2 } },
        markPoint: peakMark(peaks[k], color),
        // Pointing at an outage, banded or dotted, adds a line like "MxO Revived down" to the hover box.
        markArea: {
          silent: true,
          animation: false,
          itemStyle: { color, opacity: 0.08 },
          label: { show: false },
          data: banded[k].map((o) => [{ xAxis: Math.max(o.from, from) }, { xAxis: Math.min(o.to, to) }]),
        },
      };
    }),
    ...shown.map((i, k) => ({
      id: `${servers[i].id}-down`,
      type: 'line',
      data: dotted[k],
      smooth: false,
      showSymbol: false,
      silent: true,
      animation: false,
      z: 3 + shown.length,
      lineStyle: { width: 2, type: [2, 4], cap: 'round', color: colorOf(servers[i].id) },
      tooltip: { show: false },
    })),
    {
      id: 'live',
      type: 'effectScatter',
      data: live,
      symbolSize: 7,
      silent: true,
      animation: false,
      z: 12,
      zlevel: 1,
      showEffectOn: stillPage ? 'emphasis' : 'render',
      rippleEffect: { scale: 2.6, brushType: 'stroke', period: 3.2 },
      tooltip: { show: false },
    },
  ];
}

/** The table under "Show as table": one row per joined step, newest first. */
function renderPlayersTable() {
  $('players-empty').hidden = steps.length >= 2;
  const most = Math.max(1, ...steps.flatMap((step) => step.mean.map((value) => value ?? 0)));
  $('players-head').replaceChildren(headCell('Time'), ...serversInView().map(serverHead));
  $('players-rows').replaceChildren(
    ...steps
      .toReversed()
      .map((step) => serverRow(stepLabel(step), step.mean, most)),
  );
}

export function renderPlayers() {
  const node = $('players-chart');
  const isNew = !charts.has(node);
  const chart = chartIn(node);
  if (isNew) wirePlayers(chart, node);
  clearTimeout(settle);

  const servers = stats.servers;
  const { range: name, bucketMs } = stats.history;
  const { from, to } = chartSpan();
  // A newly loaded range starts zoomed all the way out.
  const fresh = shownRange !== name;
  shownRange = name;
  if (fresh) zoom = { start: 0, end: 100 };
  const { joined, width } = joinSteps();
  steps = joined;
  stepMs = width;
  const view = shownWindow();
  const shown = inViewOrder().map(([, i]) => i).filter((i) => !hiddenServers.has(servers[i].id));
  syncControls();

  const { yMax, ticks, pixel, nudge } = scaleOf(chart, shown, view);
  const { tracks, totals } = tracksOf(shown, from, to, nudge);
  const { banded, dotted } = outageLines(servers, shown, tracks, { from, to, nudge });
  const live = liveDots(servers, shown, { tracks, totals });
  const peaks = lined() ? peaksOf(shown, view, { from, yMax, pixel, nudge }) : shown.map(() => null);
  const most = summed() ? togetherPeakOf(shown, view, { from, yMax, pixel }) : null;
  const lines = seriesOf(servers, shown, { tracks, totals, banded, dotted, live, peaks, most, from, to });
  const series = shaded() ? [...lines, ...bandSeries(servers, shown, { tracks, totals, nudge })] : lines;

  const zoomBase = { filterMode: 'none', minValueSpan: 2 * bucketMs, ...(fresh ? { start: 0, end: 100 } : {}) };
  chart.setOption(
    {
      // Only the first draw comes in slowly. A server switched back on appears at once, like every other redraw.
      animationDuration: isNew && !stillPage ? 700 : 0,
      // A redraw often has a different number of points, and animating between them pairs the wrong ones,
      // so lines double up and stretch while zooming.
      animationDurationUpdate: 0,
      grid: PLAYERS_GRID,
      tooltip: { ...TIP, trigger: 'axis', formatter: (params) => playersTip(params[0]?.axisValue ?? to), axisPointer: { type: 'line', snap: false, lineStyle: { color: INK.muted, width: 1, type: 'solid' }, label: { show: false } } },
      xAxis: {
        type: 'time',
        min: from,
        max: to,
        axisLine: AXIS_LINE,
        axisTick: { ...AXIS_LINE, length: 4 },
        splitLine: { show: false },
        axisLabel: { ...AXIS_TEXT, hideOverlap: true, formatter: timeLabel },
      },
      yAxis: {
        type: 'value',
        min: -5 * pixel,
        max: yMax + 5 * pixel,
        axisLine: { show: false },
        axisTick: { show: false, customValues: ticks },
        axisLabel: { ...AXIS_TEXT, customValues: ticks },
        splitLine: SPLIT_LINE,
      },
      dataZoom: [
        { type: 'inside', ...zoomBase, zoomOnMouseWheel: 'ctrl', moveOnMouseWheel: 'shift', moveOnMouseMove: false, preventDefaultMouseMove: false },
        { ...sliderLook(), ...zoomBase },
      ],
      series,
    },
    { replaceMerge: ['series'] },
  );

  renderPlayersTable();
}

// The lines start without bands, which widen the scale and flatten them. The one line of all servers together
// starts with its band. Each view keeps the visitor's own choice.
const SPREAD_PREF = { lines: 'spread', together: 'spread-together' };
let spread = { lines: pref(SPREAD_PREF.lines) === 'on', together: pref(SPREAD_PREF.together) !== 'off' };
$('spread-switch').addEventListener('click', () => {
  spread = { ...spread, [style]: !spread[style] };
  setPref(SPREAD_PREF[style], spread[style] ? 'on' : 'off');
  renderPlayers();
});

document.querySelectorAll('[data-mode]').forEach((button) => {
  button.addEventListener('click', () => {
    style = button.dataset.mode;
    renderPlayers();
  });
});

$('zoom-reset').addEventListener('click', resetZoom);
