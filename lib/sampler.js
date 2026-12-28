// Takes samples of the servers and saves them: the state with today's totals, and a line per minute.
import { SERVERS, readAll, readCommunities } from './sources.js';
import { lock, mget, unlock, write } from './store.js';
import { DAY_MS, DAY_S, HOUR_MS, dayOf, daysBetween } from './time.js';
import { LOCK_KEY, STATE_KEY, damagedKey, hoursKey, rawKey } from './keys.js';
import { keepDailyTotals } from './visits.js';
import { archiveDays } from './archive.js';

export const SAMPLE_MS = 60_000;
// The feeds are read at most this often, whoever asks. Under a minute, since the scheduler drifts a few seconds.
const MIN_GAP_MS = 30_000;
export const SILENCE_MS = 3 * SAMPLE_MS; // longer than this without samples means "not recording", not an outage
export const CONFIRM_CHECKS = 15; // bad answers in a row before a server counts as down: about 15 minutes
export const CARRY_MS = 15 * 60_000; // how long the last real reading may stand in for a missing or doubtful one
// Everyone gone at once may mean a broken login. Fewer players leave by themselves, and a restart is over sooner.
const EMPTIED_FROM = 6;
const EMPTY_MS = 10 * 60_000;
const EMPTY_CHECKS = 10;
// Nothing is assumed about the time between readings further apart.
const CONNECT_MS = 5 * 60_000;
export const connects = (earlier, later) => later - earlier <= CONNECT_MS;
// After a longer break the old drop says nothing about now.
const RESUME_MS = DAY_MS;
const ASSUMED_KEPT_MS = 92 * DAY_MS; // 90 uptime squares, in any time zone
export const RAW_KEEP_DAYS = 9;
const COMMUNITY_MS = HOUR_MS; // how often the Discord sizes are refreshed
const COMMUNITY_RETRY_MS = 5 * 60_000; // how often, while a server has no size yet
const OUTAGES_KEPT = 20; // per server
const DAMAGED_KEEP_S = 30 * DAY_S; // a damaged saved value is set aside this long, for a look by hand

const LOCK_SECONDS = 25; // shorter than MIN_GAP_MS, so it never blocks the next sample
// The archive gets what is left of this after the reading is saved. The whole run stays inside the function's 20 s.
const ARCHIVE_WITHIN_MS = 15_000;

/**
 * Saved under STATE_KEY. `hours` holds the hourly totals of `today` (UTC) as
 * { code: { hour: [playerSum, answered, online, max, min] } }, per server and world. An hour that began before the
 * lowest count was kept has no `min`, or null where its lines could not tell it later. Under TOGETHER_CODE and
 * TOGETHER_MIN_CODE it holds the most and the fewest seen at once on all servers together as { hour: count }.
 * Finished days move to their own key.
 */
export function newState() {
  return { v: 3, since: null, checks: 0, lastT: null, today: null, hours: {}, latest: {}, all: {}, total: null };
}

/** No server or world can have these codes. Never change them once data exists. */
export const TOGETHER_CODE = '+';
export const TOGETHER_MIN_CODE = '-';

// Where an hour's totals keep the lowest count. Totals saved before it was kept end one short.
const MIN_AT = 4;

/** Whether an hour's totals have a place for the lowest count. */
export const keepsMin = (slot) => slot.length > MIN_AT;

/** The lowest count in an hour's totals, or null where it was not kept. */
export const minOf = (slot) => slot[MIN_AT] ?? null;

/** Adds one reading to its hour's totals in one server's or world's `hours`, opening them with the hour's first. */
export function countReading(hours, hour, online, players) {
  // Totals opened here get every reading of their hour, so their lowest count is the hour's.
  const slot = (hours[hour] ??= [0, 0, 0, 0, players]);
  slot[0] += players;
  slot[1] += 1;
  slot[2] += online ? 1 : 0;
  slot[3] = Math.max(slot[3], players);
  if (keepsMin(slot)) slot[MIN_AT] = Math.min(slot[MIN_AT], players);
}

/**
 * A saved line names the servers whose count in it is a stand-in, in a part of its own such as "Srv". Older readers
 * of the lines leave out a part that starts with an upper-case letter. Never change it once data exists.
 */
const STAND_IN_MARK = 'S';
const STAND_INS = new RegExp(`^${STAND_IN_MARK}([a-z]+)$`);

/** The codes of the servers that a line's parts name as stand-ins. */
export const standInsOf = (parts) => parts.map((part) => STAND_INS.exec(part)?.[1]).find(Boolean) ?? '';

/** A reading that was really taken. A stand-in repeats an old count. */
const taken = (value) => Boolean(value) && !value.standIn;

/** All servers together in one sample, from the readings really taken. Null when there is none. */
export const totalOf = (values) => (values.some(taken) ? values.reduce((sum, value) => sum + (taken(value) ? value.players : 0), 0) : null);

/**
 * All servers together in one sample where every server in it was really read. A missing reading would count as
 * nobody and a stand-in is a guess, so such a sample cannot say how few were on. Null for those.
 */
export const wholeTotalOf = (values) => (values.every((value) => value === undefined || taken(value)) ? totalOf(values) : null);

/** A run is a streak of bad answers. Older saved runs have a single `kind` and no `offline` count. */
export const offlineCount = (run) => run.offline ?? (run.kind === 'offline' ? run.checks : 0);
export const kindOf = (run) => (offlineCount(run) * 2 >= run.checks ? 'offline' : 'unknown');

export const GAPS_KEPT = 40;

/** Remembers a short gap: a few checks in a row without a clear answer. The newest comes first. */
function noteGap(all, gap) {
  const gaps = (all.gaps ??= []);
  const last = gaps[0];
  // "Asked too often" answers that follow each other closely are one gap.
  if (gap.kind === 'limited' && last?.kind === 'limited' && gap.from - last.to <= 2 * SAMPLE_MS) {
    last.to = gap.to;
    last.checks += gap.checks;
    return;
  }
  gaps.unshift(gap);
  gaps.length = Math.min(gaps.length, GAPS_KEPT);
}

function closeRun(all, to) {
  const run = all.run;
  all.run = null;
  // A short streak of bad answers is a gap, not an outage. It is still worth showing: the count stood
  // still during it, so a peak in that moment was missed.
  if (run.checks < CONFIRM_CHECKS) {
    noteGap(all, { kind: kindOf(run), from: run.from, to, checks: run.checks, detail: run.detail ?? null });
    return;
  }
  all.outages.unshift({ kind: kindOf(run), from: run.from, to, checks: run.checks, detail: run.detail ?? null });
  all.outages.length = Math.min(all.outages.length, OUTAGES_KEPT);
}

/**
 * Takes one stand-in reading back out of an hour's totals in one server's `hours`. False when they are not at hand.
 * A feed that gave no answer was not a reading at all, and an hour left without a reading is dropped, as its highest
 * and lowest count were a stand-in's too. A server that was down stays counted, with nobody on.
 */
function takeOut(hours, { at, online, players, unknown }) {
  const slot = hours?.[at];
  if (!slot) return false;
  slot[0] -= players;
  slot[2] -= online;
  if (unknown) {
    slot[1] -= 1;
    if (!slot[1]) delete hours[at];
    return true;
  }
  if (keepsMin(slot)) slot[MIN_AT] = 0;
  // With nobody counted in the whole hour, a highest count above that was a stand-in's.
  if (!slot[0]) slot[3] = 0;
  return true;
}

/**
 * Replaces one server's stand-ins between `from` and `to` with what the outage was: "-" for no answer, "0:0" for
 * down. Any online reading inside a confirmed outage is a stand-in, since every real answer in it was bad.
 */
export function cleanStandIns(text, code, from, to, kind) {
  const entry = new RegExp(`(^|;)${code}1:\\d+(?=;|$)`);
  let changed = 0;
  const lines = (text ?? '').split('\n').map((line) => {
    const t = Number(line.split(';')[0]) * 1000;
    if (!t || t < from || t >= to || !entry.test(line)) return line;
    changed += 1;
    return line.replace(entry, (_, head) => `${head}${code}${kind === 'offline' ? '0:0' : '-'}`);
  });
  return { text: lines.join('\n'), changed };
}

/**
 * Folds one round of answers into the state. Returns the line to save, any day that just ended, the outages
 * confirmed in this round (their stand-in lines need cleaning) and stand-ins on days already saved.
 */
export function applySample(state, now, results) {
  const today = dayOf(now);
  const finished = state.today && state.today !== today ? { day: state.today, hours: state.hours } : null;
  if (state.today !== today) {
    state.today = today;
    state.hours = {};
  }
  const round = {
    state,
    now,
    today,
    finished,
    hour: new Date(now).getUTCHours(),
    silence: state.lastT !== null && now - state.lastT > SILENCE_MS,
    // Whether this is the first reading of its hour.
    opensHour: state.lastT === null || Math.floor(state.lastT / HOUR_MS) !== Math.floor(now / HOUR_MS),
    parts: [Math.round(now / 1000)],
    total: null,
    taken: 0,
    standIns: [],
    confirmed: [],
    late: [],
  };
  SERVERS.forEach((server, i) => applyAnswer(round, server, results[i]));

  if (round.total !== null && (state.total?.recordPeak ?? -1) < round.total) state.total = { recordPeak: round.total, recordAt: now };
  keepTogether(round);
  keepTogetherMin(round);
  if (round.standIns.length) round.parts.push(`${STAND_IN_MARK}${round.standIns.join('')}`);
  state.since ??= now;
  state.checks += 1;
  state.lastT = now;
  return { rawLine: `${round.parts.join(';')}\n`, finished, confirmed: round.confirmed, late: round.late };
}

/**
 * The hour's most seen at once on all servers together, from the readings really taken, like the record. Only the
 * hour's first reading starts its entry, so an entry always covers the whole hour. An hour without a real reading
 * has one too, which tells it from an hour saved before this was kept.
 */
function keepTogether({ state, hour, total, opensHour }) {
  const most = (state.hours[TOGETHER_CODE] ??= {});
  if (opensHour || most[hour] !== undefined) most[hour] = Math.max(most[hour] ?? 0, total ?? 0);
}

/**
 * The hour's fewest seen at once on all servers together, from the rounds where every server was really read. Its
 * entry starts like the one of the most, and is null until such a round comes.
 */
function keepTogetherMin({ state, hour, total, taken, opensHour }) {
  const fewest = (state.hours[TOGETHER_MIN_CODE] ??= {});
  if (opensHour) fewest[hour] = null;
  if (fewest[hour] !== undefined && taken === SERVERS.length) fewest[hour] = Math.min(fewest[hour] ?? total, total);
}

/** What a bad answer says about the server: "unknown" without an answer, "offline" when it says so, null when fine. */
function badKind(answer) {
  if (!answer.ok) return 'unknown';
  return answer.online ? null : 'offline';
}

/** One server's answer in this round. */
function applyAnswer(round, server, answer) {
  const { state, now } = round;
  const all = (state.all[server.id] ??= { recordPeak: null, recordAt: null, lastPlayersAt: null, run: null, outages: [] });
  // "Asked too often" says nothing about the server: keep everything as it is. It is noted as a gap.
  if (answer.limited) {
    noteGap(all, { kind: 'limited', from: now, to: now + SAMPLE_MS, checks: 1, detail: 'asked too often' });
    carry(round, server);
    return;
  }
  const kind = badKind(answer);
  // An announced stop is no reason to assume anything.
  if (kind === 'offline') all.stopSaid = true;
  if (all.run && (round.silence || !kind)) closeRun(all, round.silence ? all.run.last + SAMPLE_MS : now);
  const doubted = kind && !countBadAnswer(round, server, all, answer, kind);
  if (doubted) {
    // The stand-in is the server's alone.
    keepWorlds(round, answer);
    return;
  }
  if (!answer.ok) {
    // Confirmed: keep the last known numbers and say the feed is not answering.
    state.latest[server.id] = { ...state.latest[server.id], ok: false, unsure: false, error: answer.error, failedAt: now, emptySince: null };
    round.parts.push(`${server.code}-`);
    return;
  }
  keepAnswer(round, server, all, answer);
}

/** Adds one reading, a server's or a world's, to this hour's totals and to the saved line. */
function keep(round, code, online, players) {
  const hours = (round.state.hours[code] ??= {});
  countReading(hours, round.hour, online, players);
  round.parts.push(`${code}${online ? 1 : 0}:${players}`);
}

/** Each world as the feed said it, with no stand-in or take-back, so its totals need not add up to its server's. */
const keepWorlds = (round, answer) => (answer.worlds ?? []).forEach((world) => keep(round, world.code, world.online, world.players));

/** One counted reading of a server. */
function record(round, server, online, players, standIn = false) {
  keep(round, server.code, online, players);
  // A stand-in repeats an old count, so it cannot set the all-servers record. The line names it as one.
  if (standIn) {
    round.standIns.push(server.code);
    return;
  }
  round.total = (round.total ?? 0) + players;
  round.taken += 1;
}

/** With no usable answer, the last real reading stands in while it is still recent. True when it did. */
function carry(round, server) {
  const last = round.state.latest[server.id];
  const recent = Boolean(last?.ok && last.players !== undefined && round.now - last.at <= CARRY_MS);
  if (recent) record(round, server, last.online, last.players, true);
  else round.parts.push(`${server.code}-`);
  return recent;
}

/** Adds a bad answer to the server's streak. False while the streak is still too short to call an outage. */
function countBadAnswer(round, server, all, answer, kind) {
  const { state, now, today, hour } = round;
  // A stale page says when it stopped, so the streak starts there.
  const run = (all.run ??= { from: Math.min(now, answer.since ?? now), last: now, checks: 0, offline: 0, detail: null, carried: [] });
  run.last = now;
  run.checks += 1;
  run.offline = offlineCount({ ...run, checks: run.checks - 1 }) + (kind === 'offline' ? 1 : 0);
  run.detail ??= String(answer.ok ? (answer.details?.[0]?.value ?? 'not live') : answer.error).slice(0, 60);
  if (run.checks < CONFIRM_CHECKS) {
    // Not confirmed yet: keep showing the last known numbers, and count them for this sample too.
    const last = state.latest[server.id];
    state.latest[server.id] = { ...last, unsure: true, unsureSince: run.from, unsureDetail: run.detail };
    if (carry(round, server)) run.carried = [...(run.carried ?? []), [today, hour, last.online ? 1 : 0, last.players]];
    return false;
  }
  if (run.checks === CONFIRM_CHECKS) {
    takeBackStandIns(round, server, run);
    takeBackSpells(all, run.from);
  }
  return true;
}

/** One server's hourly totals of the day a stand-in was counted in, when they are still at hand. */
function hoursOf(round, code, day) {
  if (day === round.today) return round.state.hours[code];
  if (day === round.finished?.day) return round.finished.hours[code];
  return null;
}

/**
 * The outage is confirmed, so the readings counted while it was in doubt are taken back out: from today's totals
 * here, from a day that ended meanwhile by the caller, which has that day's totals.
 */
function takeBackStandIns(round, server, run) {
  const unknown = kindOf(run) === 'unknown';
  (run.carried ?? []).forEach(([day, at, online, players]) => {
    const fix = { code: server.code, day, at, online, players, unknown };
    if (!takeOut(hoursOf(round, server.code, day), fix) && day !== round.today) round.late.push(fix);
  });
  round.confirmed.push({ code: server.code, from: run.from, to: round.now, kind: kindOf(run) });
  run.carried = [];
}

/** Online with every world up. A world that says it is down is an announced stop, like the whole server saying so. */
const allUp = (answer) => answer.online && !answer.partlyDown;

/** Everyone gone from one reading to the next, unannounced. */
function droppedAt(last, answer, now, announced) {
  const fell = last?.online && last.players >= EMPTIED_FROM && answer.players === 0 && connects(last.at, now);
  return fell && !announced ? { at: now, from: now, seen: now, zeros: 1, lasted: false } : null;
}

/** While it has not lasted, the count runs from the first reading of nobody after a visit. */
function stillEmpty(was, now) {
  const from = was.lasted || was.zeros ? was.from : now;
  const zeros = was.zeros + 1;
  const lasted = was.lasted || (zeros >= EMPTY_CHECKS && now - from >= EMPTY_MS);
  return { at: was.at, from, seen: now, zeros, lasted, ...(lasted && { lastedAt: was.lastedAt ?? (was.lasted ? was.from : now) }) };
}

/** A short visit changes nothing, as it can be the team testing. */
function visited(was, now) {
  const backAt = was.backAt ?? now;
  const backs = (was.backs ?? 0) + 1;
  if (backs >= EMPTY_CHECKS && now - backAt >= EMPTY_MS) return null;
  return { ...was, seen: now, zeros: 0, backAt, backs };
}

/** A stretch that began after a break is the proof that the drop had lasted before. */
const hadLasted = (spell) => spell.lasted || spell.from !== spell.at;

/**
 * `at` is the drop, `from` the start of the connected readings, `seen` the last of them. Once it has lasted, only
 * players coming back, the server going down or one of its worlds going down end it. A break hides it until it has
 * lasted again.
 */
function emptiedOf(was, last, answer, now, announced) {
  if (!allUp(answer)) return null;
  if (!was) return droppedAt(last, answer, now, announced);
  const joins = connects(was.seen, now);
  if (!hadLasted(was)) return joins && !announced && answer.players === 0 ? stillEmpty(was, now) : null;
  if (answer.players >= EMPTIED_FROM || now - was.seen > RESUME_MS) return null;
  const stretch = joins ? was : { at: was.at, from: now, seen: now, zeros: 0, lasted: false };
  return answer.players === 0 ? stillEmpty(stretch, now) : visited(stretch, now);
}

/** One spell, or none if it is empty. `resumed` when it goes on after a break, since nobody left at its start. */
export const spellOf = ({ at, from }, to) => (to > from ? [{ from, to, ...(from !== at && { resumed: true }) }] : []);

/** Keeps a spell once it is over or the readings break. */
function keepSpell(all, was, now, online) {
  if (!was?.lasted) return;
  const joins = connects(was.seen, now);
  if (all.emptied && joins) return;
  // Players coming back end it at this reading. A server that went down ended it at the last one.
  const to = was.backAt ?? (!all.emptied && joins && online ? now : was.seen);
  all.assumed = [...spellOf(was, to), ...(all.assumed ?? [])].filter((kept) => kept.to > now - ASSUMED_KEPT_MS);
}

/**
 * A status page that had stopped is still read as fresh for a few minutes, and the outage then starts where it
 * stopped. What those readings added to the spells is taken back.
 */
function takeBackSpells(all, until) {
  all.assumed = all.assumed?.filter((spell) => spell.from < until).map((spell) => ({ ...spell, to: Math.min(spell.to, until) }));
  const open = all.emptied;
  if (!open || open.seen <= until) return;
  if (open.at >= until) {
    all.emptied = null;
    return;
  }
  const lasted = Boolean(open.lasted) && (open.lastedAt ?? open.from) <= until;
  const visit = open.backAt <= until && { backAt: open.backAt, backs: open.backs };
  all.emptied = { at: open.at, from: Math.min(open.from, until), seen: until, zeros: 1, lasted, ...visit };
}

/** What is kept and shown of a good answer. */
export const shownOf = (answer, at) => ({ ok: true, online: answer.online, players: answer.players, checkedAt: answer.checkedAt, details: answer.details, at });

/** A good answer: the latest numbers, the server's record and this hour's totals. */
function keepAnswer(round, server, all, answer) {
  const { state, now } = round;
  const was = all.emptied;
  all.emptied = emptiedOf(was, state.latest[server.id], answer, now, Boolean(all.stopSaid));
  keepSpell(all, was, now, allUp(answer));
  if (answer.online) delete all.stopSaid;
  const emptySince = all.emptied?.lasted && answer.players === 0 ? all.emptied.at : null;
  state.latest[server.id] = { ...shownOf(answer, now), emptySince };
  if (all.recordPeak === null || answer.players > all.recordPeak) {
    all.recordPeak = answer.players;
    all.recordAt = now;
  }
  if (answer.players > 0) all.lastPlayersAt = now;
  record(round, server, answer.online, answer.players);
  keepWorlds(round, answer);
}

/** A saved value, parsed. A damaged one is reported and read as missing (undefined), so one bad write cannot stop the site. */
export function parseSaved(text, key) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (err) {
    console.error(`the saved ${key} is damaged: ${err.message}`);
    return;
  }
}

/** The saved state. A damaged one is copied aside and the sampler starts afresh, rather than failing every minute. */
async function loadState() {
  const [saved] = await mget([STATE_KEY]);
  const state = parseSaved(saved, STATE_KEY);
  if (state !== undefined) return state;
  await write([{ set: [damagedKey(STATE_KEY, Date.now()), saved, DAMAGED_KEEP_S] }]);
  return null;
}

let sampling = false;

/** Reads the feeds and saves one sample, unless one was taken moments ago or is being taken right now. */
export async function collect({ force = false } = {}) {
  // Two requests can arrive together. The lock comes first, so only one of them reads the state and samples.
  if (sampling || !(await lock(LOCK_KEY, LOCK_SECONDS))) return { skipped: true, state: (await loadState()) ?? newState() };
  sampling = true;
  try {
    const state = (await loadState()) ?? newState();
    if (!force && state.lastT && Date.now() - state.lastT < MIN_GAP_MS) {
      await unlock(LOCK_KEY);
      return { skipped: true, state };
    }
    return await takeSample(state);
  } finally {
    sampling = false;
  }
}

async function takeSample(state) {
  const started = Date.now();
  // A server whose Discord size has never been read, as with one just added, does not wait for the hourly
  // round: it is tried again every few minutes until it has one.
  const unread = SERVERS.some((server) => server.discord && !state.community?.byId?.[server.id]);
  const communityDue = !state.community || Date.now() - state.community.triedAt > (unread ? COMMUNITY_RETRY_MS : COMMUNITY_MS);
  const [results, communities] = await Promise.all([readAll(), communityDue ? readCommunities() : null]);
  const now = Date.now();
  if (communities) {
    state.community = { triedAt: now, byId: state.community?.byId ?? {} };
    SERVERS.forEach((server, i) => {
      if (communities[i]) state.community.byId[server.id] = { ...communities[i], at: now };
    });
  }
  // The cleaning may not stop the reading itself from being saved.
  const firstOfDay = state.today !== dayOf(now);
  const { rawLine, finished, confirmed, late } = applySample(state, now, results);
  const cleaning = await cleaningOps(confirmed, late, now).catch((err) => {
    console.warn(`could not clean the stand-ins of a new outage: ${err.message}`);
    return [];
  });
  const ops = [...cleaning, { append: [rawKey(dayOf(now)), rawLine, firstOfDay ? RAW_KEEP_DAYS * DAY_S : null] }, { set: [STATE_KEY, JSON.stringify(state)] }];
  // A finished day's hourly totals are small and are kept for good, and so are its visit totals.
  if (finished) {
    ops.push({ set: [hoursKey(finished.day), JSON.stringify(finished.hours)] });
    const totals = await keepDailyTotals(now).catch((err) => {
      console.warn(`could not keep the visit totals: ${err.message}`);
      return [];
    });
    ops.push(...totals);
  }
  await write(ops);
  // The archive comes after the reading is saved, so a slow or failing bucket can never cost a reading, and a
  // finished day's totals are written before the day is copied.
  const archived = await archiveDays(state, now, { until: started + ARCHIVE_WITHIN_MS });
  if (archived !== (state.archived ?? null)) {
    state.archived = archived;
    await write([{ set: [STATE_KEY, JSON.stringify(state)] }]).catch((err) => console.warn(`could not note the archive's progress: ${err.message}`));
  }
  return { skipped: false, state };
}

/** Seconds a day's saved lines have left, so rewriting them does not keep them longer than the others. */
const rawTtl = (day, now) => Math.max(60, Math.round((Date.parse(day) + (RAW_KEEP_DAYS + 1) * DAY_MS - now) / 1000));

/** The writes that clean the lines of newly confirmed outages, and stand-ins left in a day already saved. */
async function cleaningOps(confirmed, late, now) {
  if (!confirmed.length && !late.length) return [];
  const rawDays = [...new Set(confirmed.flatMap((c) => daysBetween(c.from, c.to)))];
  const hourDays = [...new Set(late.map((fix) => fix.day))];
  const saved = await mget([...rawDays.map(rawKey), ...hourDays.map(hoursKey)]);
  const ops = [];
  rawDays.forEach((day, d) => {
    const { text, changed } = confirmed.reduce(
      (done, c) => {
        const result = cleanStandIns(done.text, c.code, c.from, c.to, c.kind);
        return { text: result.text, changed: done.changed + result.changed };
      },
      { text: saved[d], changed: 0 },
    );
    if (changed) ops.push({ set: [rawKey(day), text, rawTtl(day, now)] });
  });
  hourDays.forEach((day, d) => {
    const hours = parseSaved(saved[rawDays.length + d], hoursKey(day));
    if (!hours) return;
    late.filter((fix) => fix.day === day).forEach((fix) => takeOut(hours[fix.code], fix));
    ops.push({ set: [hoursKey(day), JSON.stringify(hours)] });
  });
  return ops;
}
