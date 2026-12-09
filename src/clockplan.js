// The clock calendar: which days get an automatic clock-in and/or clock-out.
// Pure date logic here (testable with any "now"); the scheduler executes what is due.
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, TIMEZONE, writeJsonAtomic } from './config.js';

const FILE = path.join(DATA_DIR, 'clock-plan.json');
// The schedulable window: today through the same date this many months ahead.
export const WINDOW_MONTHS = 2;
// Days, runs and screenshots older than this are deleted by the daily cleanup.
export const RETAIN_DAYS = 14;
// A clock action that failed before anything was pressed is tried again (still inside the grace
// period), up to this many attempts in total, this many minutes apart.
export const MAX_ACTION_ATTEMPTS = 3;
export const RETRY_DELAY_MINUTES = 3;
// The holiday lists auto-schedule reads (MyEmapta also lists other countries).
export const AUTO_COUNTRIES = ['PH', 'AU'];

const DEFAULTS = {
  timezone: TIMEZONE,
  times: { in: '06:45', out: '16:05' },
  // How long after the set time a missed action may still run (e.g. the machine was asleep).
  graceMinutes: 45,
  // A quiet screenshot run this many minutes before each action, so the session is warm. Ten
  // minutes leaves room for a full sign-in with an emailed code; a warm-up still going at the set
  // time is stopped so it can never delay the action.
  warmupMinutes: 10,
  days: {},
  // Countries whose weekday holidays auto-schedule works too (see autoVerdict). None by default.
  autoHolidays: [],
};

export function loadPlan() {
  try {
    const saved = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    // Time zone and warm-up timing are fixed by the code, not by an older saved plan.
    return { ...DEFAULTS, ...saved, timezone: TIMEZONE, warmupMinutes: DEFAULTS.warmupMinutes, times: { ...DEFAULTS.times, ...saved.times }, days: saved.days || {}, reviewedWeeks: saved.reviewedWeeks || {}, autoWeekdays: saved.autoWeekdays === true, autoHolidays: holidayChoice(saved.autoHolidays) };
  } catch {
    return structuredClone(DEFAULTS);
  }
}

/** Holiday countries for auto-schedule, from a saved or posted list: known codes only, in order. */
export const holidayChoice = (list) => (Array.isArray(list) ? AUTO_COUNTRIES.filter((c) => list.includes(c)) : []);

export function savePlan(plan) {
  writeJsonAtomic(FILE, plan);
}

/**
 * Whether a recorded result may be run again now: it failed, nothing was (or may have been)
 * pressed, the failure was not one that repeats harm (a rejected password), attempts remain, and
 * its retry time has come. A result whose press state is unknown (null) is never retried.
 */
export function retryReady(result, now = new Date()) {
  return Boolean(
    result &&
      result.status === 'failed' &&
      result.clicked === false &&
      result.retryable === true &&
      (result.attempt || 1) < MAX_ACTION_ATTEMPTS &&
      result.retryAt &&
      now.getTime() >= Date.parse(result.retryAt),
  );
}

/** A failed result that will be retried later today (for display). */
export const retryPending = (result) =>
  Boolean(result && result.status === 'failed' && result.clicked === false && result.retryable === true && (result.attempt || 1) < MAX_ACTION_ATTEMPTS && result.retryAt);

/** Date and minute-of-day in a time zone. */
export function zonedNow(timezone, now = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

export const toMinutes = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

export function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** The same date `n` months later, held to that month's last day (31 Dec + 2 months = 28 Feb). */
export function addMonths(date, n) {
  const [y, m, d] = date.split('-').map(Number);
  const lastDay = new Date(Date.UTC(y, m - 1 + n + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + n, Math.min(d, lastDay))).toISOString().slice(0, 10);
}

/** The schedulable window: today through the same date WINDOW_MONTHS ahead, in the plan's time zone. */
export function windowDates(plan, now = new Date()) {
  const today = zonedNow(plan.timezone, now).date;
  const last = addMonths(today, WINDOW_MONTHS);
  const dates = [];
  for (let d = today; d <= last; d = addDays(d, 1)) dates.push(d);
  return dates;
}

const ACTION_KEY = { in: 'clock-in', out: 'clock-out' };

/**
 * Enable or disable one action on one day. Only days in the window, and never an action
 * that already ran or whose time (plus grace) has passed today.
 *
 * `by` says who decided: 'hand' (a day switched in the calendar) makes the day yours, and
 * auto-schedule never touches it again; 'preset' (Weekdays / Clear) hands the day back to
 * auto-schedule.
 */
export function setDay(plan, date, changes, now = new Date(), { by = 'hand' } = {}) {
  const dates = windowDates(plan, now);
  if (!dates.includes(date)) throw Object.assign(new Error(`${date} is outside the calendar (${dates[0]} to ${dates.at(-1)})`), { code: 'BAD' });
  const { date: today, minutes } = zonedNow(plan.timezone, now);
  const day = plan.days[date] || { in: false, out: false, results: {} };
  for (const which of ['in', 'out']) {
    if (typeof changes[which] !== 'boolean' || changes[which] === day[which]) continue;
    if (day.results?.[which]) throw Object.assign(new Error(`The ${ACTION_KEY[which]} for ${date} already ran`), { code: 'BAD' });
    if (changes[which] && date === today && minutes > toMinutes(plan.times[which]) + plan.graceMinutes) {
      throw Object.assign(new Error(`Too late to schedule today's ${ACTION_KEY[which]}`), { code: 'BAD' });
    }
    day[which] = changes[which];
  }
  if (by === 'hand') day.manual = true;
  else delete day.manual;
  delete day.auto;
  plan.days[date] = day;
  markReviewed(plan, date, now);
  return day;
}

// ---- Auto-schedule ---------------------------------------------------------------------------
// When on, every weekday with no Philippine or Australian holiday gets both actions switched on,
// across the whole window, and again each day as a new day enters it. Holidays of a country ticked
// in `plan.autoHolidays` count as working days too. Weekends and other holidays are left alone for
// people to decide, as is any day changed by hand. It never switches on an action today whose
// warm-up has already begun.

/**
 * The holidays on a date. From that year's list once MyEmapta has published it. Until then (the
 * window reaches January while only this year's list is out), from the latest published year on
 * the same day and month: fixed-date holidays such as New Year's Day and Australia Day repeat, and
 * any guess is put right when the real list arrives. With no list loaded at all, nothing is known.
 * @param {string[]|null} countries  country codes ('PH', 'AU') to include; null for every country
 * @returns {{ known: boolean, from?: string, list: object[] }} `from`: the year used for a guess
 */
export function holidaysOn(date, holidays, countries = AUTO_COUNTRIES) {
  const years = holidays?.fetchedAt ? holidays.years || [] : [];
  const all = (holidays?.holidays || []).filter((h) => !countries || countries.includes(h.country));
  if (years.includes(date.slice(0, 4))) return { known: true, list: all.filter((h) => h.date === date) };
  const from = [...years].sort().at(-1);
  if (!from) return { known: false, list: [] };
  const same = `${from}${date.slice(4)}`;
  return { known: true, from, list: all.filter((h) => h.date === same).map((h) => ({ ...h, date, expectedFrom: from })) };
}

/**
 * Whether a day is a working day for auto-schedule, or why not (for display).
 * @param {string[]} workHolidays  countries whose holidays are worked ('PH', 'AU'). A weekday is
 *   worked only when every holiday on it is from one of them: Christmas Day, a holiday in both
 *   countries, needs both.
 * @returns {{ working: boolean, reason?: string, unknown?: boolean, from?: string, holidays?: object[] }}
 *   `holidays`: on a working day, the holidays being worked (empty on an ordinary day)
 */
export function autoVerdict(date, holidays, workHolidays = []) {
  const wd = weekday(date);
  if (wd === 0 || wd === 6) return { working: false, reason: 'weekend' };
  const on = holidaysOn(date, holidays);
  if (!on.known) return { working: false, reason: 'unknown', unknown: true };
  const hol = on.list.find((h) => !workHolidays.includes(h.country));
  if (hol) return { working: false, reason: `${hol.country} holiday: ${hol.name}${on.from ? ` (its date in ${on.from})` : ''}`, from: on.from };
  return { working: true, from: on.from, holidays: on.list };
}

/**
 * Apply auto-schedule to the window. Changes `plan` in place.
 * @returns {{date:string, which:'in'|'out', on:boolean}[]} what changed
 */
export function autoSchedule(plan, holidays, now = new Date()) {
  if (!plan.autoWeekdays) return [];
  const { date: today, minutes } = zonedNow(plan.timezone, now);
  const changes = [];
  for (const date of windowDates(plan, now)) {
    const day = plan.days[date] || { in: false, out: false, results: {} };
    if (day.manual) continue;
    const verdict = autoVerdict(date, holidays, plan.autoHolidays || []);
    if (verdict.unknown) continue;
    // A day whose clock-in or clock-out already ran keeps its other action: switching off the
    // clock-out of a day already clocked in would leave the shift open.
    const underway = Boolean(day.results?.in || day.results?.out);
    let touched = false;
    for (const which of ['in', 'out']) {
      if (day.results?.[which]) continue;
      if (verdict.working && !day[which]) {
        // Today: only while the action and its warm-up are still ahead.
        if (date === today && minutes >= toMinutes(plan.times[which]) - plan.warmupMinutes) continue;
        day[which] = true;
        changes.push({ date, which, on: true });
        touched = true;
      } else if (!verdict.working && day[which] && day.auto && !underway) {
        // A day auto-schedule switched on that has since become a holiday, or whose holidays are
        // no longer ticked.
        day[which] = false;
        changes.push({ date, which, on: false });
        touched = true;
      }
    }
    if (touched) {
      day.auto = true;
      plan.days[date] = day;
    }
  }
  return changes;
}

/**
 * Weekdays or Clear over the whole window. Weekdays turns on Monday to Friday except Philippine
 * holidays (for a year not yet published, last year's dates: see holidaysOn) and turns the rest
 * off; Clear turns everything off. Both hand each day back to auto-schedule. With no holiday list
 * loaded at all, Weekdays changes nothing. Actions that already ran, or are too late today, stay
 * as they are.
 * @returns {{ skipped: string[], unknown: string[] }} "date which" left as they were, and dates left for want of any list
 */
export function applyPreset(plan, preset, holidays, now = new Date()) {
  const skipped = [];
  const unknown = [];
  for (const date of windowDates(plan, now)) {
    const ph = preset === 'weekdays' ? holidaysOn(date, holidays, ['PH']) : null;
    if (ph && !ph.known) {
      unknown.push(date);
      continue;
    }
    const wd = weekday(date);
    const on = preset === 'weekdays' && wd >= 1 && wd <= 5 && !ph.list.length;
    for (const which of ['in', 'out']) {
      try {
        setDay(plan, date, { [which]: on }, now, { by: 'preset' });
      } catch {
        skipped.push(`${date} ${which}`);
      }
    }
  }
  return { skipped, unknown };
}

export function setTimes(plan, times) {
  for (const which of ['in', 'out']) {
    if (times[which] == null) continue;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(times[which])) throw Object.assign(new Error(`"${times[which]}" is not a time like 06:45`), { code: 'BAD' });
    plan.times[which] = times[which];
  }
  if (toMinutes(plan.times.in) >= toMinutes(plan.times.out)) throw Object.assign(new Error('Clock-in must be earlier than clock-out'), { code: 'BAD' });
}

/** Drop days (and week confirmations) more than RETAIN_DAYS old. Returns how many days went. */
export function prunePlan(plan, now = new Date()) {
  const cutoff = addDays(zonedNow(plan.timezone, now).date, -RETAIN_DAYS);
  let removed = 0;
  for (const date of Object.keys(plan.days)) {
    if (date < cutoff) {
      delete plan.days[date];
      removed += 1;
    }
  }
  // A week is kept while any of its days is.
  for (const start of Object.keys(plan.reviewedWeeks || {})) if (addDays(start, 6) < cutoff) delete plan.reviewedWeeks[start];
  return removed;
}

/**
 * What the scheduler should do right now.
 * @returns {{ kind: 'action'|'warmup', which: 'in'|'out', action: string, date: string } | null}
 */
export function dueNow(plan, now = new Date()) {
  const { date, minutes } = zonedNow(plan.timezone, now);
  const day = plan.days[date];
  if (!day) return null;
  for (const which of ['in', 'out']) {
    if (!day[which]) continue;
    const result = day.results?.[which];
    const at = toMinutes(plan.times[which]);
    const inWindow = minutes >= at && minutes <= at + plan.graceMinutes;
    if (result) {
      if (inWindow && retryReady(result, now)) return { kind: 'action', which, action: ACTION_KEY[which], date, attempt: (result.attempt || 1) + 1 };
      continue;
    }
    if (inWindow) return { kind: 'action', which, action: ACTION_KEY[which], date, attempt: 1 };
    if (minutes >= at - plan.warmupMinutes && minutes < at && !day.warmed?.[which]) return { kind: 'warmup', which, action: ACTION_KEY[which], date };
  }
  return null;
}

/** Minutes from now until the next enabled action on today's plan (null when none is left). */
export function minutesToNextAction(plan, now = new Date()) {
  const { date, minutes } = zonedNow(plan.timezone, now);
  const day = plan.days[date];
  if (!day) return null;
  let best = null;
  for (const which of ['in', 'out']) {
    const result = day.results?.[which];
    if (!day[which] || (result && !retryPending(result))) continue;
    const at = toMinutes(plan.times[which]);
    if (minutes > at + plan.graceMinutes) continue;
    const wait = Math.max(0, at - minutes);
    if (best == null || wait < best) best = wait;
  }
  return best;
}

/** The next enabled action that has not run yet, for display. */
export function nextAction(plan, now = new Date()) {
  const { date: today, minutes } = zonedNow(plan.timezone, now);
  for (const date of windowDates(plan, now)) {
    const day = plan.days[date];
    if (!day) continue;
    for (const which of ['in', 'out']) {
      const result = day.results?.[which];
      if (!day[which] || (result && !retryPending(result))) continue;
      if (date === today && minutes > toMinutes(plan.times[which]) + plan.graceMinutes) continue;
      return { date, which, action: ACTION_KEY[which], time: plan.times[which] };
    }
  }
  return null;
}

// ---- Weekly review ---------------------------------------------------------------------------
// Next week counts as reviewed once any of its days is changed in the calendar, or the week is
// confirmed explicitly (for a week left as it is). Reminders stop once it is reviewed.

const weekday = (date) => new Date(`${date}T00:00:00Z`).getUTCDay();

/** Monday of the week containing `date`. */
export const weekStart = (date) => addDays(date, -((weekday(date) + 6) % 7));

/** Monday of the coming week (the Monday after today; on a Monday, the following one). */
export const nextWeekStart = (today) => addDays(weekStart(today), 7);

export function markReviewed(plan, date, at = new Date()) {
  const start = weekStart(date);
  plan.reviewedWeeks = { ...plan.reviewedWeeks, [start]: at.toISOString() };
}

export const isReviewed = (plan, start) => Boolean(plan.reviewedWeeks?.[start]);

// Reminder slots (Manila): Friday 20:00, Saturday 08:00, Sunday 08:00. A slot may still fire
// up to 2 hours late (machine asleep at the time), never later.
export const REMINDER_SLOTS = [
  { key: 'fri', day: 5, at: 20 * 60 },
  { key: 'sat', day: 6, at: 8 * 60 },
  { key: 'sun', day: 0, at: 8 * 60 },
];
const LATE_LIMIT = 120;

/**
 * Which review reminder is due now, if any.
 * @param {{date:string, minutes:number}} zoned  current Manila date and minute of day
 * @param {object} plan
 * @param {Record<string,string>} sent  reminder keys already sent ("<weekStart>:<slot>")
 */
export function reminderDue(zoned, plan, sent = {}) {
  const slot = REMINDER_SLOTS.find((s) => s.day === weekday(zoned.date) && zoned.minutes >= s.at && zoned.minutes < s.at + LATE_LIMIT);
  if (!slot) return null;
  const start = nextWeekStart(zoned.date);
  if (isReviewed(plan, start)) return null;
  const key = `${start}:${slot.key}`;
  if (sent[key]) return null;
  return { key, slot: slot.key, weekStart: start, weekEnd: addDays(start, 6) };
}
