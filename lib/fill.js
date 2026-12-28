// One-off: hours saved before the lowest counts were kept get them from their minute lines, in the database and in
// the archive's copy. To be removed once every saved hour has them.
import { FOLDERS, fileName } from './archive.js';
import { REQUEST_MS, bucketConfig, getObject, putObject } from './helpers/bucket.js';
import { inOrder } from './helpers/in-order.js';
import { hoursKey, rawKey } from './keys.js';
import { SAMPLE_MS, TOGETHER_CODE, TOGETHER_MIN_CODE, countReading, keepsMin, minOf, parseSaved, wholeTotalOf } from './sampler.js';
import { SERVERS } from './sources.js';
import { parseRaw } from './stats.js';
import { mget, write } from './store.js';
import { DAY_MS, HOUR_MS, daysBetween } from './time.js';

const TOGETHER = new Set([TOGETHER_CODE, TOGETHER_MIN_CODE]);

/** A day's totals of each server and world as [code, { hour: totals }], without what is kept of all together. */
const countedIn = (hours) => Object.entries(hours).filter(([code]) => !TOGETHER.has(code));

/** The hours in which any server has readings. */
const readHours = (hours) => [...new Set(SERVERS.flatMap((server) => Object.keys(hours[server.code] ?? {})))];

/** Whether some hour's totals lack the lowest count, or an hour with readings the fewest of all servers together. */
export function lacksMins(hours) {
  const short = countedIn(hours).some(([, byHour]) => Object.values(byHour).some((slot) => !keepsMin(slot)));
  return short || readHours(hours).some((hour) => hours[TOGETHER_MIN_CODE]?.[hour] === undefined);
}

// One reading in a line, a server's such as "r1:5" or a world's such as "Ep0:0": code, online flag, players.
const READING = /^(\D+)([01]):(\d+)$/;

const LAST_HOUR = DAY_MS / HOUR_MS - 1;

/** A time as lines are stamped with it: rounded to the second. */
const stampOf = (t) => Math.round(t / 1000);

/**
 * The hour of `day` a line stamped at `t` is counted in. A reading in the day's last half second is stamped as the
 * next midnight.
 */
const hourIn = (t, day) => Math.min(LAST_HOUR, Math.floor((t - Date.parse(day)) / HOUR_MS));

/**
 * The hours a line leaves in doubt. Stamped exactly on an hour inside the day, its reading may have been the last
 * of the hour before, so the lines of neither hour are certain.
 */
function doubtedBy(t, day) {
  const hour = hourIn(t, day);
  return t % HOUR_MS === 0 && hour > 0 && t < Date.parse(day) + DAY_MS ? [hour - 1, hour] : [];
}

/** A day's lines as [time stamped, parts]. */
function linesOf(text) {
  const lines = (text ?? '').split('\n').map((line) => line.split(';'));
  return lines.filter(([stamp]) => Number(stamp)).map(([stamp, ...parts]) => [Number(stamp) * 1000, parts]);
}

/** What a day's lines add up to, counted as the sampler counts: { code: { hour: totals } }. */
function countedFrom(lines, day) {
  const counted = {};
  lines.forEach(([t, parts]) => {
    parts.forEach((part) => {
      const [, code, online, players] = READING.exec(part) ?? [];
      if (!code) return;
      const hours = (counted[code] ??= {});
      countReading(hours, hourIn(t, day), online === '1', Number(players));
    });
  });
  return counted;
}

/**
 * When each server's count was a stand-in, as [from, until) in line stamps, in SERVERS order: its remembered gaps
 * and outages and a streak still going. Lines saved before they named their stand-ins need this. A gap of "asked
 * too often" is kept as ending a sample after its last reading. A gap no longer remembered cannot be told.
 */
function standInSpans(state) {
  return SERVERS.map((server) => {
    const { gaps = [], outages = [], run = null } = state.all?.[server.id] ?? {};
    const spans = [...gaps, ...outages].map((gap) => [stampOf(gap.from), gap.kind === 'limited' ? stampOf(gap.to - SAMPLE_MS) + 1 : stampOf(gap.to)]);
    return run ? [...spans, [stampOf(run.from), Infinity]] : spans;
  });
}

/** The fewest on all servers together in each hour of a day's lines, from the lines where every server was read. */
function fewestIn(text, day, spans) {
  const fewest = {};
  parseRaw([text], 0).forEach(({ t, values }) => {
    const standsIn = (i) => spans[i].some(([from, until]) => stampOf(t) >= from && stampOf(t) < until);
    const whole = wholeTotalOf(values.map((value, i) => (value?.online && standsIn(i) ? { ...value, standIn: true } : value)));
    const hour = hourIn(t, day);
    if (whole !== null) fewest[hour] = Math.min(fewest[hour] ?? whole, whole);
  });
  return fewest;
}

// Lines and totals were cleaned of stand-ins separately, and in a few hours they are one reading apart.
const APART = 1;

/** Whether an hour's lines hold the readings its totals count. Only then do they tell its lowest count. */
const complete = (slot, counted) => Boolean(counted) && Math.abs(counted[1] - slot[1]) <= APART;

/** An hour's totals with the lowest count in its lines, or null where the lines are not complete. */
const withMin = (slot, counted) => [...slot, complete(slot, counted) ? minOf(counted) : null];

/**
 * A day's hourly totals with the lowest counts taken from its lines: of each server and world, and the fewest of
 * all servers together. An hour whose lines are not complete or are in doubt gets null, which is read as not known
 * and not asked for again, and so does every hour of a day whose lines are gone. What is already kept stays. The
 * state tells which counts were stand-ins.
 */
export function withMins(hours, text, day, state) {
  const lines = linesOf(text);
  const counted = countedFrom(lines, day);
  const doubted = new Set(lines.flatMap(([t]) => doubtedBy(t, day)));
  // What an hour's lines add up to for one server or world, or null when they are in doubt.
  const addedUp = (code, hour) => (doubted.has(Number(hour)) ? null : counted[code]?.[hour]);
  const fewest = fewestIn(text, day, standInSpans(state));
  const filled = countedIn(hours).map(([code, byHour]) => {
    const slots = Object.entries(byHour).map(([hour, slot]) => [hour, keepsMin(slot) ? slot : withMin(slot, addedUp(code, hour))]);
    return [code, Object.fromEntries(slots)];
  });
  // The fewest of all together is told only by an hour in which every server's lines are complete.
  const told = ({ code }, hour) => (hours[code]?.[hour] ? complete(hours[code][hour], addedUp(code, hour)) : !counted[code]?.[hour]);
  const together = readHours(hours).map((hour) => [hour, SERVERS.every((server) => told(server, hour)) ? (fewest[hour] ?? null) : null]);
  return { ...hours, ...Object.fromEntries(filled), [TOGETHER_MIN_CODE]: { ...Object.fromEntries(together), ...hours[TOGETHER_MIN_CODE] } };
}

/**
 * One finished day. Its lines come from the database while they last, then from the archive. False, with nothing
 * written, when the requests it needs to the archive no longer fit before `until`, or when the day is archived
 * and this run has no archive settings.
 */
async function fillDay(day, hours, state, { bucket, until }) {
  const copied = Boolean(state.archived && day <= state.archived);
  // A run that cannot reach the archive would take its lines for gone and leave its copy without the counts.
  if (copied && !bucket) return false;
  const [kept] = await mget([rawKey(day)]);
  const requests = (bucket && !kept ? 1 : 0) + (copied ? 1 : 0);
  if (Date.now() + requests * REQUEST_MS > until) return false;
  const text = kept || (bucket ? await getObject(bucket, fileName('raw', day)) : null);
  const body = JSON.stringify(withMins(hours, text, day, state));
  // The archive's copy comes first. If it fails, the day still lacks the counts here and is tried again.
  if (copied) await putObject(bucket, fileName('hours', day), body, FOLDERS.hours.type);
  await write([{ set: [hoursKey(day), body] }]);
  return true;
}

/**
 * Fills the finished days that lack the counts, newest first. Today's hours all began with them kept. Call it with
 * the state a sample just saved. It never throws: a failure is logged and tried again on the next run, and so are
 * the days that no longer fit before `until`.
 */
export async function fillMins(state, { until = Infinity, cfg } = {}) {
  let step = 'the days due';
  try {
    if (!state.since || !state.today) return;
    const bucket = cfg === undefined ? bucketConfig() : cfg;
    const days = daysBetween(state.since, Date.parse(state.today) - DAY_MS).toReversed();
    const saved = (await mget(days.map(hoursKey))).map((text, k) => parseSaved(text, hoursKey(days[k])));
    const due = days.map((day, k) => [day, saved[k]]).filter(([, hours]) => hours && lacksMins(hours));
    // An older day needs no fewer requests than a newer one, so the first that has to wait ends the run.
    let fits = true;
    const filled = await inOrder(due, async ([day, hours]) => {
      step = day;
      fits &&= await fillDay(day, hours, state, { bucket, until });
      return fits;
    });
    const left = filled.filter((done) => !done).length;
    if (left) console.warn(`saved days still waiting for their lowest counts: ${left}`);
  } catch (err) {
    console.warn(`could not fill in the lowest counts for ${step}: ${err.message}`);
  }
}
