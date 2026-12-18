// One-off: hours saved before the most of all servers together was kept get it from their minute lines, in the
// database and in the archive's copy. To be removed once every saved hour has it.
import { FOLDERS, fileName } from './archive.js';
import { REQUEST_MS, bucketConfig, getObject, putObject } from './helpers/bucket.js';
import { inOrder } from './helpers/in-order.js';
import { STATE_KEY, hoursKey, rawKey } from './keys.js';
import { SAMPLE_MS, TOGETHER_CODE, parseSaved, totalOf } from './sampler.js';
import { SERVERS } from './sources.js';
import { parseRaw } from './stats.js';
import { mget, write } from './store.js';
import { DAY_MS, HOUR_MS, daysBetween } from './time.js';

// A line is stamped with its reading's time rounded to the second, so the reading was up to this far from it.
const ROUNDING_MS = 500;
const HOURS_A_DAY = DAY_MS / HOUR_MS;

/** A time as lines are stamped with it. */
const stampOf = (t) => Math.round(t / 1000);

/** The hours in which any server has readings. */
const readHours = (hours) => [...new Set(SERVERS.flatMap((server) => Object.keys(hours[server.code] ?? {})))];

/** Whether some hour has a server's readings but nothing on the most of all servers together. */
export const lacksTogether = (hours) => readHours(hours).some((hour) => hours[TOGETHER_CODE]?.[hour] === undefined);

const known = (hours) => Object.keys(hours[TOGETHER_CODE] ?? {}).length;

/**
 * When each server's count was a stand-in, as [from, until) in line stamps, in SERVERS order: its remembered gaps
 * and outages and a streak still going. Lines saved before they named their stand-ins need this. A gap of "asked
 * too often" is kept as ending a sample after its last reading.
 */
function standInSpans(state) {
  return SERVERS.map((server) => {
    const { gaps = [], outages = [], run = null } = state.all?.[server.id] ?? {};
    const spans = [...gaps, ...outages].map((gap) => [stampOf(gap.from), gap.kind === 'limited' ? stampOf(gap.to - SAMPLE_MS) + 1 : stampOf(gap.to)]);
    return run ? [...spans, [stampOf(run.from), Infinity]] : spans;
  });
}

/** All servers together in one line, from the readings really taken. */
function togetherIn({ t, values }, spans, record) {
  const at = stampOf(t);
  const standsIn = (i) => spans[i].some(([from, until]) => at >= from && at < until);
  const real = values.map((value, i) => (value?.online && standsIn(i) ? { ...value, standIn: true } : value));
  // No reading was ever above the all-time peak. A line that adds up to more holds a stand-in from a gap that is
  // no longer remembered, so it counts as that peak at most.
  return Math.min(totalOf(real) ?? 0, record);
}

/** The hours of `day` a line stamped `t` may belong to. Stamped exactly on the hour, it counts for both. */
function hoursOf(t, day) {
  const hours = [t - ROUNDING_MS, t + ROUNDING_MS - 1].map((at) => Math.floor((at - Date.parse(day)) / HOUR_MS));
  return [...new Set(hours)].filter((hour) => hour >= 0 && hour < HOURS_A_DAY);
}

/**
 * A day's hourly totals with the most of all servers together taken from its lines, for each hour that has none.
 * The state tells which counts were stand-ins and what the all-time peak is.
 */
export function withTogether(hours, text, day, state) {
  const spans = standInSpans(state);
  const record = state.total?.recordPeak ?? Infinity;
  const most = {};
  parseRaw([text], 0).forEach((sample) => {
    const all = togetherIn(sample, spans, record);
    hoursOf(sample.t, day).forEach((hour) => {
      most[hour] = Math.max(most[hour] ?? 0, all);
    });
  });
  return { ...hours, [TOGETHER_CODE]: { ...most, ...hours[TOGETHER_CODE] } };
}

/** An hour whose lines are gone gets null: read as not known, and not asked for again. */
export function withUnknown(hours) {
  const unknown = Object.fromEntries(readHours(hours).map((hour) => [hour, null]));
  return { ...hours, [TOGETHER_CODE]: { ...unknown, ...hours[TOGETHER_CODE] } };
}

/** Today's earlier hours, which are in the state. Its lines are still in the database. */
async function fillToday(state) {
  if (!state.today || !lacksTogether(state.hours)) return;
  const [text] = await mget([rawKey(state.today)]);
  const hours = withTogether(state.hours, text, state.today, state);
  if (known(hours) > known(state.hours)) await write([{ set: [STATE_KEY, JSON.stringify({ ...state, hours })] }]);
}

/**
 * One finished day. Its lines come from the database while they last, then from the archive. False, with nothing
 * written, when the requests it needs to the archive no longer fit before `until`.
 */
async function fillDay(day, hours, state, { bucket, until }) {
  const [kept] = await mget([rawKey(day)]);
  const copied = Boolean(bucket && state.archived && day <= state.archived);
  const requests = (bucket && !kept ? 1 : 0) + (copied ? 1 : 0);
  if (Date.now() + requests * REQUEST_MS > until) return false;
  const text = kept || (bucket ? await getObject(bucket, fileName('raw', day)) : null);
  const body = JSON.stringify(withUnknown(withTogether(hours, text, day, state)));
  // The archive's copy comes first. If it fails, the day still lacks the number here and is tried again.
  if (copied) await putObject(bucket, fileName('hours', day), body, FOLDERS.hours.type);
  await write([{ set: [hoursKey(day), body] }]);
  return true;
}

/**
 * Fills today's earlier hours and the finished days that lack the number, newest first. Call it with the state
 * a sample just saved. It never throws: a failure is logged and tried again on the next run, and so are the days
 * that no longer fit before `until`.
 */
export async function fillTogether(state, { until = Infinity, cfg } = {}) {
  let step = 'today';
  try {
    await fillToday(state);
    step = 'the days due';
    if (!state.since || !state.today) return;
    const bucket = cfg === undefined ? bucketConfig() : cfg;
    const days = daysBetween(state.since, Date.parse(state.today) - DAY_MS).toReversed();
    const saved = (await mget(days.map(hoursKey))).map((text, k) => parseSaved(text, hoursKey(days[k])));
    const due = days.map((day, k) => [day, saved[k]]).filter(([, hours]) => hours && lacksTogether(hours));
    // An older day needs no fewer requests than a newer one, so the first that does not fit ends the run.
    let fits = true;
    const filled = await inOrder(due, async ([day, hours]) => {
      step = day;
      fits &&= await fillDay(day, hours, state, { bucket, until });
      return fits;
    });
    const left = filled.filter((done) => !done).length;
    if (left) console.warn(`saved days still waiting for the most of all servers together: ${left}`);
  } catch (err) {
    console.warn(`could not fill in the most of all servers together for ${step}: ${err.message}`);
  }
}
