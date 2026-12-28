// Turns the saved samples into the page's numbers: history, summaries, records, outages and the weekly pattern.
import { SERVERS, readAll } from './sources.js';
import { mgetRecent, storeKind } from './store.js';
import { CARRY_MS, CONFIRM_CHECKS, GAPS_KEPT, SAMPLE_MS, SILENCE_MS, TOGETHER_CODE, TOGETHER_MIN_CODE, collect, connects, kindOf, minOf, newState, parseSaved, shownOf, spellOf, standInsOf, totalOf, wholeTotalOf } from './sampler.js';
import { STATE_KEY, hoursKey, rawKey } from './keys.js';
import { DAY_MS, HOUR_MS, dayOf, daysBetween, hoursBetween } from './time.js';

const STALE_MS = 90_000; // a page view takes a sample itself when the last one is older
const ALL_TIME_DAYS = 90;
const LONG_SPAN_MS = 180 * DAY_MS;
const DUE_GRACE_MS = 5_000; // how long after a reading is due the saved state is read again

export const RANGES = {
  '1h': { spanMs: HOUR_MS, bucketMs: 120_000 },
  '24h': { spanMs: DAY_MS, bucketMs: 300_000 },
  '7d': { spanMs: 7 * DAY_MS, bucketMs: 1_800_000 },
  '30d': { spanMs: 30 * DAY_MS, bucketMs: HOUR_MS },
  all: { spanMs: 365 * DAY_MS, bucketMs: HOUR_MS }, // spanMs only matters without storage. With it, "All" starts at the first reading
};

/** The most operatives seen at once on all servers together, and when. */
function totalPeak(samples) {
  return samples.reduce((best, { t, values }) => {
    const total = totalOf(values);
    return total !== null && (best.recordPeak === null || total > best.recordPeak) ? { recordPeak: total, recordAt: t } : best;
  }, { recordPeak: null, recordAt: null });
}

/**
 * Saved lines look like "1794306217;r1:2;v1:4;e-": seconds, then code + online flag + players, or "-" for no answer.
 * A world's part, such as "Ep1:2", is left out. A part such as "Sr" names the servers whose count is a stand-in.
 */
export function parseRaw(texts, from) {
  const index = new Map(SERVERS.map((server, i) => [server.code, i]));
  const samples = texts
    .flatMap((text) => (text ?? '').split('\n'))
    .map((line) => parseLine(line, index))
    .filter((sample) => sample && sample.t >= from);
  return samples.toSorted((a, b) => a.t - b.t);
}

/** One saved line as { t, values }, or null when it is not a reading. */
function parseLine(line, index) {
  const parts = line.split(';');
  const t = Number(parts[0]) * 1000;
  if (!t) return null;
  const values = Array.from({ length: SERVERS.length }); // undefined = no sample, null = no answer
  const standIns = standInsOf(parts);
  parts.slice(1).forEach((part) => {
    const i = index.get(part[0]);
    if (i !== undefined) values[i] = part[1] === '-' ? null : { online: part[1] === '1', players: Number(part.slice(3)) || 0, standIn: standIns.includes(part[0]) };
  });
  return { t, values };
}

const round2 = (n) => Math.round(n * 100) / 100;

/** The lower of the lowest count so far, if there is one, and the next. */
const lower = (soFar, next) => Math.min(soFar ?? next, next);

/** The same where a count may be missing (null) because it was not kept. Then the lowest is not known at all. */
const lowerKept = (soFar, next) => (soFar === null || next === null ? null : lower(soFar, next));
const emptySummary = () => ({ peak: null, peakAt: null, sum: 0, answered: 0, onlineChecks: 0 });

function finishSummary(s) {
  return {
    peak: s.peak,
    peakAt: s.peakAt,
    average: s.answered ? s.sum / s.answered : null,
    availability: s.answered ? s.onlineChecks / s.answered : null,
    answered: s.answered,
    onlineChecks: s.onlineChecks,
  };
}

/**
 * A doubtful streak saves the last count in its place, so a short blip leaves no dent. Once the outage is
 * confirmed those stand-ins are wrong and are read as no answer or down. `outages` is in SERVERS order.
 */
function withoutStandIns(samples, outages) {
  samples.forEach((sample) => {
    sample.values.forEach((value, i) => {
      if (value === undefined) return; // no sample of this server at all
      // Only a reading of the server as online can be a stand-in: every real answer in an outage was a bad one.
      const outage = value?.online && outages[i].find((o) => sample.t >= o.from && sample.t < o.to);
      if (outage) sample.values[i] = outage.kind === 'offline' ? { online: false, players: 0 } : null;
    });
  });
  return samples;
}

function fromRaw(samples, bucketMs, outages) {
  const summaries = SERVERS.map(emptySummary);
  if (!samples.length) return { summaries, points: [], means: [], mins: [], together: [], togetherMin: [] };
  const first = Math.floor(samples[0].t / bucketMs);
  const last = Math.floor(samples.at(-1).t / bucketMs);
  const points = Array.from({ length: last - first + 1 }, (_, k) => [(first + k) * bucketMs, ...SERVERS.map(() => null)]);
  const totals = points.map(() => SERVERS.map(() => [0, 0])); // player sum and readings, per step and server
  const mins = points.map(() => SERVERS.map(() => null));
  const together = points.map(() => null);
  const togetherMin = points.map(() => null);
  samples.forEach(({ t, values }) => {
    const step = Math.floor(t / bucketMs) - first;
    const row = points[step];
    const all = totalOf(values);
    if (all !== null) together[step] = Math.max(together[step] ?? 0, all);
    const whole = wholeTotalOf(values);
    if (whole !== null) togetherMin[step] = lower(togetherMin[step], whole);
    values.forEach((value, i) => {
      if (!value) return;
      const total = totals[step][i];
      total[0] += value.players;
      total[1] += 1;
      const s = summaries[i];
      s.answered += 1;
      s.onlineChecks += value.online ? 1 : 0;
      s.sum += value.players;
      if (s.peak === null || value.players > s.peak) {
        s.peak = value.players;
        s.peakAt = t;
      }
      if (row[i + 1] === null || value.players > row[i + 1]) row[i + 1] = value.players;
      mins[step][i] = lower(mins[step][i], value.players);
    });
  });
  // A short hole shows the last known value. Longer ones stay open, because nothing is known there, and so
  // does a hole that lies in a confirmed outage: there the line is meant to break.
  const means = totals.map((row) => row.map(([sum, n]) => (n ? round2(sum / n) : null)));
  SERVERS.forEach((server, i) => {
    let last = null;
    points.forEach((row, k) => {
      if (row[i + 1] !== null) last = { t: row[0], value: row[i + 1], mean: means[k][i], min: mins[k][i] };
      else if (last && row[0] - last.t <= CARRY_MS && !outages[i].some((o) => row[0] < o.to && row[0] + bucketMs > o.from)) {
        row[i + 1] = last.value;
        means[k][i] = last.mean;
        mins[k][i] = last.min;
      }
    });
  });
  return { summaries, points, means, mins, together, togetherMin };
}

/** A step of the hourly totals with nothing in it yet. A server's `min` is undefined until one of its hours is read. */
const emptyStep = (t) => ({
  t,
  max: SERVERS.map(() => null),
  min: Array.from({ length: SERVERS.length }),
  sum: SERVERS.map(() => 0),
  answered: SERVERS.map(() => 0),
  together: null,
  unsure: false,
  togetherMin: null,
  minUnsure: false,
});

/**
 * Points from the hourly totals. `stepMs` is a whole number of hours: an hour, or a day for long spans, where
 * a step's highest count is the highest of its hours and its mean is taken over all its readings. Hours saved before
 * the most of all servers together was kept have none, so it is known from `togetherSince` on, and the fewest in
 * the same way from `togetherMinSince` on. A server's lowest count is null in a step with an hour that has none.
 */
function fromHours(hourly, from, to, stepMs = HOUR_MS) {
  const summaries = SERVERS.map(emptySummary);
  const points = [];
  const means = [];
  const mins = [];
  const together = [];
  const togetherMin = [];
  let togetherSince = from;
  let togetherMinSince = from;
  let step = null;
  const flush = () => {
    if (!step) return;
    points.push([step.t, ...step.max]);
    means.push(step.sum.map((sum, i) => (step.answered[i] ? round2(sum / step.answered[i]) : null)));
    mins.push(step.min.map((min) => min ?? null));
    together.push(step.unsure ? null : step.together);
    togetherMin.push(step.minUnsure ? null : step.togetherMin);
    if (step.unsure) togetherSince = step.t + stepMs;
    if (step.minUnsure) togetherMinSince = step.t + stepMs;
  };
  hoursBetween(from, to).forEach((t) => {
    const start = Math.floor(t / stepMs) * stepMs;
    if (step?.t !== start) {
      flush();
      step = emptyStep(start);
    }
    const hours = hourly.get(dayOf(t));
    const hour = new Date(t).getUTCHours();
    const all = hours?.[TOGETHER_CODE]?.[hour] ?? null;
    if (all !== null) step.together = Math.max(step.together ?? 0, all);
    // Null in an hour without a reading of every server, undefined in one saved before this was kept.
    const fewest = hours?.[TOGETHER_MIN_CODE]?.[hour];
    if (fewest != null) step.togetherMin = lower(step.togetherMin, fewest);
    SERVERS.forEach((server, i) => {
      const slot = hours?.[server.code]?.[hour];
      if (!slot) return;
      if (all === null) step.unsure = true;
      if (fewest === undefined) step.minUnsure = true;
      step.min[i] = lowerKept(step.min[i], minOf(slot));
      if (step.max[i] === null || slot[3] > step.max[i]) step.max[i] = slot[3];
      step.sum[i] += slot[0];
      step.answered[i] += slot[1];
      const s = summaries[i];
      s.sum += slot[0];
      s.answered += slot[1];
      s.onlineChecks += slot[2];
      if (s.peak === null || slot[3] > s.peak) {
        s.peak = slot[3];
        s.peakAt = t;
      }
    });
  });
  flush();
  // Hours before the first reading and after the last are left out.
  const hasData = (row) => row.slice(1).some((v) => v !== null);
  const start = Math.max(0, points.findIndex(hasData));
  const end = points.findLastIndex(hasData) + 1;
  const kept = (list) => list.slice(start, end);
  return { summaries, points: kept(points), means: kept(means), mins: kept(mins), together: kept(together), togetherMin: kept(togetherMin), togetherSince, togetherMinSince };
}

/** Short gaps for the page, newest first. One that is still going, and not yet an outage, comes on top. */
function gapsOf(all, now) {
  const list = (all?.gaps ?? []).map((gap) => ({ ...gap, ongoing: false }));
  const run = all?.run;
  if (run && run.checks < CONFIRM_CHECKS && now - run.last < SILENCE_MS) {
    list.unshift({ kind: kindOf(run), from: run.from, to: now, checks: run.checks, detail: run.detail ?? null, ongoing: true });
  }
  return list.slice(0, GAPS_KEPT);
}

function outagesOf(all, now) {
  // Entries saved before the three-in-a-row rule have no `checks`. Those are judged by how long they lasted.
  const list = (all?.outages ?? [])
    .filter((o) => (o.checks ? o.checks >= CONFIRM_CHECKS : o.to - o.from >= (CONFIRM_CHECKS - 0.5) * SAMPLE_MS))
    .map((o) => ({ ...o, ongoing: false }));
  const run = all?.run;
  if (run && run.checks >= CONFIRM_CHECKS) {
    const ongoing = now - run.last < SILENCE_MS;
    list.unshift({ kind: kindOf(run), from: run.from, to: ongoing ? now : run.last + SAMPLE_MS, detail: run.detail ?? null, ongoing });
  }
  return list;
}

/** An old reading cannot say that a server is assumed offline now. */
function latestOf(latest, now) {
  if (!latest?.emptySince || connects(latest.at, now)) return latest ?? null;
  return { ...latest, emptySince: null };
}

/** The open spell reaches now only while the readings do. */
function assumedOf(all, now) {
  const spells = (all?.assumed ?? []).map((spell) => ({ ...spell, ongoing: false }));
  const open = all?.emptied;
  if (!open?.lasted) return spells;
  const joins = connects(open.seen, now);
  const to = open.backAt ?? (joins ? now : open.seen);
  return [...spellOf(open, to).map((spell) => ({ ...spell, ongoing: !open.backAt && joins })), ...spells];
}

const describe = (server) => ({ id: server.id, name: server.name, site: server.site, tone: server.tone, about: server.about ?? null });

/** The server's Discord: static facts plus the last counts read, when there are any. */
function communityOf(server, state) {
  if (!server.discord) return null;
  const { invite, opened, shared } = server.discord;
  return { url: `https://discord.gg/${invite}`, opened, shared, ...(state?.community?.byId?.[server.id] ?? {}) };
}

/** Every saved hour of one server as [day, hour, slot], across all the loaded days. */
const slotsOf = (hourly, code) => [...hourly].flatMap(([day, hours]) => Object.entries(hours[code] ?? {}).map(([hour, slot]) => [day, Number(hour), slot]));

/**
 * One entry per day with data: [dayStart, answeredChecks, onlineChecks, mostAtOnce, playerSum]. Days are
 * cut in the viewer's time zone (whole hours ahead of UTC), and `dayStart` is that date at midnight UTC.
 */
export function daysOf(hourly, code, tzHours) {
  const days = new Map();
  slotsOf(hourly, code).forEach(([day, hour, slot]) => {
    const start = Math.floor((Date.parse(day) + (hour + tzHours) * HOUR_MS) / DAY_MS) * DAY_MS;
    const total = days.get(start) ?? [start, 0, 0, 0, 0];
    total[1] += slot[1];
    total[2] += slot[2];
    total[3] = Math.max(total[3], slot[3]);
    total[4] += slot[0];
    days.set(start, total);
  });
  return [...days.values()].filter((day) => day[1]).toSorted((a, b) => a[0] - b[0]);
}

/** Totals for each hour of the week in UTC: 168 entries of [playerSum, readings], Sunday 00:00 first. */
function weekOf(hourly, code) {
  const week = Array.from({ length: 168 }, () => [0, 0]);
  slotsOf(hourly, code).forEach(([day, hour, slot]) => {
    const at = week[new Date(day).getUTCDay() * 24 + hour];
    at[0] += slot[0];
    at[1] += slot[1];
  });
  return week;
}

/** The most seen at once in the last 24 hours, from the hourly totals. */
function peak24Of(hourly, code, now) {
  return hoursBetween(now - DAY_MS, now).reduce((peak, t) => {
    const slot = hourly.get(dayOf(t))?.[code]?.[new Date(t).getUTCHours()];
    return slot && (peak === null || slot[3] > peak) ? slot[3] : peak;
  }, null);
}

/** With no storage connected the page still shows live numbers, just no history. */
async function liveOnly(range) {
  const results = await readAll();
  const now = Date.now();
  const from = now - RANGES[range].spanMs;
  return {
    now,
    sampleSeconds: SAMPLE_MS / 1000,
    storage: false,
    since: null,
    checks: 0,
    total: { peak24: null, recordPeak: null, recordAt: null },
    servers: SERVERS.map((server, i) => ({
      ...describe(server),
      community: communityOf(server, null),
      now: results[i].ok ? shownOf(results[i], now) : { ok: false, error: results[i].error, failedAt: now },
      summary: finishSummary(emptySummary()),
      allTime: { recordPeak: null, recordAt: null, lastPlayersAt: null, hoursUtc: [], weekUtc: [], peak24: null, days: [], assumed: [], outages: [], gaps: [] },
    })),
    history: { range, from, to: now, bucketMs: RANGES[range].bucketMs, points: [], means: [], mins: [], together: [], togetherSince: from, togetherMin: [], togetherMinSince: from },
  };
}

/** `tzHours` is the viewer's time zone as whole hours ahead of UTC. It decides where one day ends and the next begins. */
export async function buildStats(rangeKey, tzHours = 0) {
  const range = Object.hasOwn(RANGES, rangeKey) ? rangeKey : '24h';
  if (!storeKind()) return liveOnly(range);

  const { state, due } = await currentState();
  const now = Date.now();
  const span = spanOf(range, state, now);
  const rawDays = daysBetween(span.rawFrom, now);
  const hourDays = daysBetween(now - span.loadDays * DAY_MS, now).filter((day) => day !== state.today);
  const values = await mgetRecent([...rawDays.map(rawKey), ...hourDays.map(hoursKey)], { since: due });
  const hourly = hourlyOf(state, hourDays, values.slice(rawDays.length));

  const outages = SERVERS.map((server) => outagesOf(state.all[server.id], now));
  const samples = withoutStandIns(parseRaw(values.slice(0, rawDays.length), span.rawFrom), outages);
  // For each step of time `points` holds each server's highest count, `means` its average and `mins` its lowest,
  // `together` the most seen at once on all servers together and `togetherMin` the fewest, all in the same order.
  const { summaries, togetherSince = span.from, togetherMinSince = span.from, ...series } = span.byHour
    ? fromHours(hourly, span.from, now, span.stepMs)
    : fromRaw(samples.filter((sample) => sample.t >= span.from), RANGES[range].bucketMs, outages);
  const lastDay = totalPeak(samples.filter((sample) => sample.t >= now - DAY_MS));

  return {
    now,
    sampleSeconds: SAMPLE_MS / 1000,
    storage: true,
    since: state.since,
    checks: state.checks,
    total: { peak24: lastDay.recordPeak, ...(state.total ?? lastDay) },
    servers: SERVERS.map((server, i) => ({
      ...describe(server),
      community: communityOf(server, state),
      now: latestOf(state.latest[server.id], now),
      summary: finishSummary(summaries[i]),
      allTime: allTimeOf(server, state.all[server.id], hourly, now, tzHours),
    })),
    history: { range, from: span.from, to: now, bucketMs: span.stepMs, ...series, togetherSince, togetherMinSince },
  };
}

/**
 * The saved state, and when the next reading is due. The copy in memory may miss a reading once one is due, so
 * it is read again then, at most once a minute. A missing or stale state gets a fresh sample.
 */
async function currentState() {
  let [saved] = await mgetRecent([STATE_KEY]);
  let state = parseSaved(saved, STATE_KEY) ?? null;
  const due = state?.lastT ? state.lastT + SAMPLE_MS + DUE_GRACE_MS : 0;
  if (due && Date.now() > due) {
    [saved] = await mgetRecent([STATE_KEY], { since: due });
    if (saved) state = parseSaved(saved, STATE_KEY) ?? state;
  }
  if (state && Date.now() - state.lastT <= STALE_MS) return { state, due };
  try {
    return { state: (await collect()).state, due };
  } catch (err) {
    console.warn(`could not take a sample: ${err.message}`);
    return { state: state ?? newState(), due };
  }
}

/** Which stretch of time a range covers, and what has to be loaded for it. */
function spanOf(range, state, now) {
  const all = range === 'all';
  const byHour = range === '30d' || all;
  // "All" starts where the data starts. Past half a year it is drawn a day per step, which keeps the answer small.
  const from = all ? Math.floor((state.since ?? now) / HOUR_MS) * HOUR_MS : now - RANGES[range].spanMs;
  const stepMs = all && now - from > LONG_SPAN_MS ? DAY_MS : RANGES[range].bucketMs;
  // The last 24 hours of readings are always loaded, for the peak of all servers together.
  const rawFrom = byHour ? now - DAY_MS : Math.min(from, now - DAY_MS);
  const loadDays = all ? Math.max(ALL_TIME_DAYS, Math.ceil((now - from) / DAY_MS) + 1) : ALL_TIME_DAYS;
  return { byHour, from, stepMs, rawFrom, loadDays };
}

/** The hourly totals by day: the saved finished days, and today from the state. */
function hourlyOf(state, hourDays, texts) {
  const hourly = new Map();
  hourDays.forEach((day, i) => {
    const hours = parseSaved(texts[i], hoursKey(day));
    if (hours) hourly.set(day, hours);
  });
  if (state.today) hourly.set(state.today, state.hours);
  return hourly;
}

/** Players summed by hour of the day (UTC) over every loaded day, with the number of readings behind each sum. */
function hoursUtcOf(hourly, code) {
  const hoursUtc = Array.from({ length: 24 }, () => [0, 0]);
  slotsOf(hourly, code).forEach(([, hour, slot]) => {
    hoursUtc[hour][0] += slot[0];
    hoursUtc[hour][1] += slot[1];
  });
  return hoursUtc;
}

function allTimeOf(server, all, hourly, now, tzHours) {
  return {
    recordPeak: all?.recordPeak ?? null,
    recordAt: all?.recordAt ?? null,
    lastPlayersAt: all?.lastPlayersAt ?? null,
    hoursUtc: hoursUtcOf(hourly, server.code),
    weekUtc: weekOf(hourly, server.code),
    peak24: peak24Of(hourly, server.code, now),
    days: daysOf(hourly, server.code, tzHours),
    outages: outagesOf(all, now),
    assumed: assumedOf(all, now),
    gaps: gapsOf(all, now),
  };
}

