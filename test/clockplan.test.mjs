// Offline tests for the clock calendar's date logic. Fixed clocks, Asia/Manila (UTC+8).
import test from 'node:test';
import assert from 'node:assert/strict';
import { addMonths, applyPreset, dueNow, minutesToNextAction, nextAction, retryReady, setDay, setTimes, windowDates, zonedNow } from '../src/clockplan.js';

const plan = () => ({ timezone: 'Asia/Manila', times: { in: '06:45', out: '16:05' }, graceMinutes: 45, warmupMinutes: 10, days: {} });
// Manila wall-clock time -> Date
const at = (date, hhmm) => new Date(`${date}T${hhmm}:00+08:00`);

test('window is today through the same date two months ahead, in Manila time', () => {
  // 23:30 UTC on Nov 30 is already Dec 1 in Manila.
  const dates = windowDates(plan(), new Date('2026-11-30T23:30:00Z'));
  assert.equal(dates[0], '2026-12-01');
  assert.equal(dates.at(-1), '2027-02-01');
  assert.equal(dates.length, 63);
  assert.ok(dates.every((d, i) => i === 0 || Date.parse(d) - Date.parse(dates[i - 1]) === 86400000));
  assert.deepEqual(zonedNow('Asia/Manila', at('2026-12-01', '06:45')), { date: '2026-12-01', minutes: 405 });
});

test('setDay accepts days in the window and refuses others', () => {
  const p = plan();
  const now = at('2026-12-01', '09:00');
  setDay(p, '2026-12-02', { in: true, out: true }, now);
  assert.deepEqual([p.days['2026-12-02'].in, p.days['2026-12-02'].out], [true, true]);
  assert.throws(() => setDay(p, '2026-11-30', { in: true }, now), /outside/);
  setDay(p, '2026-12-15', { out: true }, now);
  setDay(p, '2027-02-01', { in: true }, now); // two months ahead: the last day
  assert.throws(() => setDay(p, '2027-02-02', { in: true }, now), /outside/);
});

test('two months ahead holds to the end of a shorter month', () => {
  assert.equal(addMonths('2026-12-31', 2), '2027-02-28');
  assert.equal(addMonths('2027-12-31', 2), '2028-02-29'); // leap year
  assert.equal(addMonths('2026-12-08', 2), '2027-02-08');
  assert.equal(addMonths('2026-11-30', 2), '2027-01-30');
  assert.equal(windowDates(plan(), at('2026-12-31', '09:00')).at(-1), '2027-02-28');
});

test('cannot schedule an action whose time (plus grace) has passed today', () => {
  const p = plan();
  assert.throws(() => setDay(p, '2026-12-01', { in: true }, at('2026-12-01', '07:31')), /Too late/);
  setDay(p, '2026-12-01', { in: true }, at('2026-12-01', '07:30')); // within 45-min grace
  setDay(p, '2026-12-01', { out: true }, at('2026-12-01', '09:00'));
});

test('warm-up 10 minutes before, action from the set time through the grace period', () => {
  const p = plan();
  setDay(p, '2026-12-01', { in: true, out: true }, at('2026-12-01', '05:00'));
  assert.equal(dueNow(p, at('2026-12-01', '06:34')), null);
  assert.equal(dueNow(p, at('2026-12-01', '06:35')).kind, 'warmup');
  assert.equal(dueNow(p, at('2026-12-01', '15:55')).kind, 'warmup');
  p.days['2026-12-01'].warmed = { in: 'x' };
  assert.equal(dueNow(p, at('2026-12-01', '06:44')), null);
  assert.deepEqual(dueNow(p, at('2026-12-01', '06:45')), { kind: 'action', which: 'in', action: 'clock-in', date: '2026-12-01', attempt: 1 });
  assert.equal(dueNow(p, at('2026-12-01', '07:30')).kind, 'action');
  assert.equal(dueNow(p, at('2026-12-01', '07:31')), null); // past grace: skipped, not run late
  assert.equal(dueNow(p, at('2026-12-01', '16:05')).action, 'clock-out');
});

test('an action that has a result never runs again that day', () => {
  const p = plan();
  setDay(p, '2026-12-01', { in: true }, at('2026-12-01', '05:00'));
  p.days['2026-12-01'].results = { in: { status: 'failed' } };
  assert.equal(dueNow(p, at('2026-12-01', '06:50')), null);
  assert.throws(() => setDay(p, '2026-12-01', { in: false }, at('2026-12-01', '06:50')), /already ran/);
});

test('days that are not enabled never run', () => {
  const p = plan();
  setDay(p, '2026-12-01', { in: false, out: true }, at('2026-12-01', '05:00'));
  assert.equal(dueNow(p, at('2026-12-01', '06:45')), null);
  assert.equal(dueNow(p, at('2026-12-02', '06:45')), null);
});

test('next action skips what already ran or is past', () => {
  const p = plan();
  setDay(p, '2026-12-01', { in: true, out: true }, at('2026-12-01', '05:00'));
  setDay(p, '2026-12-03', { in: true }, at('2026-12-01', '05:00'));
  assert.deepEqual(nextAction(p, at('2026-12-01', '05:00')), { date: '2026-12-01', which: 'in', action: 'clock-in', time: '06:45' });
  p.days['2026-12-01'].results = { in: { status: 'delivered' } };
  assert.equal(nextAction(p, at('2026-12-01', '08:00')).which, 'out');
  assert.equal(nextAction(p, at('2026-12-01', '17:00')).date, '2026-12-03');
});

test('times must be valid and clock-in before clock-out', () => {
  const p = plan();
  setTimes(p, { in: '06:30', out: '16:00' });
  assert.deepEqual(p.times, { in: '06:30', out: '16:00' });
  assert.throws(() => setTimes(p, { in: '6:30' }), /not a time/);
  assert.throws(() => setTimes(p, { in: '17:00' }), /earlier/);
});

test('holidays: automatic fetch only Monday 12:00-12:59 Manila, once per week', async () => {
  const { weeklyFetchDue } = await import('../src/holidays.js');
  const z = (date, hhmm) => zonedNow('Asia/Manila', at(date, hhmm));
  // 2026-12-07 is a Monday.
  assert.equal(weeklyFetchDue(z('2026-12-07', '11:59'), null), false);
  assert.equal(weeklyFetchDue(z('2026-12-07', '12:00'), null), true);
  assert.equal(weeklyFetchDue(z('2026-12-07', '12:59'), '2026-11-30T04:00:00Z'), true); // last week
  assert.equal(weeklyFetchDue(z('2026-12-07', '12:30'), '2026-12-07T04:01:00Z'), false); // already tried today (12:01 Manila)
  assert.equal(weeklyFetchDue(z('2026-12-07', '13:00'), null), false); // missed hour: not made up later
  assert.equal(weeklyFetchDue(z('2026-12-08', '12:00'), null), false); // Tuesday
  assert.equal(weeklyFetchDue(z('2026-12-06', '12:00'), null), false); // Sunday
});

test('weekly review reminders: Fri 8 PM, Sat 8 AM, Sun 8 AM until next week is reviewed', async () => {
  const { reminderDue, nextWeekStart, markReviewed } = await import('../src/clockplan.js');
  const z = (date, hhmm) => zonedNow('Asia/Manila', at(date, hhmm));
  // Fri 4 Dec 2026 -> next week starts Mon 7 Dec.
  assert.equal(nextWeekStart('2026-12-04'), '2026-12-07');
  assert.equal(nextWeekStart('2026-12-07'), '2026-12-14'); // on a Monday, the following week
  const p = plan();
  assert.equal(reminderDue(z('2026-12-04', '19:59'), p), null);
  assert.deepEqual(reminderDue(z('2026-12-04', '20:00'), p), { key: '2026-12-07:fri', slot: 'fri', weekStart: '2026-12-07', weekEnd: '2026-12-13' });
  assert.equal(reminderDue(z('2026-12-04', '21:59'), p).slot, 'fri'); // up to 2 h late
  assert.equal(reminderDue(z('2026-12-04', '22:00'), p), null); // never later
  assert.equal(reminderDue(z('2026-12-04', '20:30'), p, { '2026-12-07:fri': 'x' }), null); // once per slot
  assert.equal(reminderDue(z('2026-12-05', '08:00'), p).slot, 'sat');
  assert.equal(reminderDue(z('2026-12-06', '08:05'), p).slot, 'sun');
  assert.equal(reminderDue(z('2026-12-06', '20:00'), p), null); // no Sunday-evening slot
  assert.equal(reminderDue(z('2026-12-03', '20:00'), p), null); // Thursday
  // Changing a day in next week (or confirming the week) stops the reminders.
  setDay(p, '2026-12-08', { in: true }, at('2026-12-04', '21:00'));
  assert.equal(reminderDue(z('2026-12-05', '08:00'), p), null);
  const q = plan();
  markReviewed(q, '2026-12-07');
  assert.equal(reminderDue(z('2026-12-04', '20:00'), q), null);
  // Changing a day in THIS week does not count for next week.
  const r = plan();
  setDay(r, '2026-12-04', { out: true }, at('2026-12-04', '10:00'));
  assert.equal(reminderDue(z('2026-12-04', '20:00'), r).slot, 'fri');
});

test('a failure before anything was pressed is retried inside the grace period, at most 3 attempts', () => {
  const p = plan();
  setDay(p, '2026-12-01', { in: true }, at('2026-12-01', '05:00'));
  const failed = (extra) => ({ status: 'failed', clicked: false, retryable: true, attempt: 1, retryAt: at('2026-12-01', '06:49').toISOString(), ...extra });
  p.days['2026-12-01'].results = { in: failed() };
  assert.equal(dueNow(p, at('2026-12-01', '06:48')), null); // not before its retry time
  assert.deepEqual(dueNow(p, at('2026-12-01', '06:49')), { kind: 'action', which: 'in', action: 'clock-in', date: '2026-12-01', attempt: 2 });
  assert.equal(nextAction(p, at('2026-12-01', '06:48')).which, 'in'); // still shown as coming up
  // Never after a press, or a possible press (unknown = null).
  p.days['2026-12-01'].results = { in: failed({ clicked: true }) };
  assert.equal(dueNow(p, at('2026-12-01', '06:50')), null);
  p.days['2026-12-01'].results = { in: failed({ clicked: null }) };
  assert.equal(dueNow(p, at('2026-12-01', '06:50')), null);
  // Never after a rejected password (retryable false), never beyond 3 attempts, never past grace.
  p.days['2026-12-01'].results = { in: failed({ retryable: false }) };
  assert.equal(dueNow(p, at('2026-12-01', '06:50')), null);
  p.days['2026-12-01'].results = { in: failed({ attempt: 3 }) };
  assert.equal(dueNow(p, at('2026-12-01', '06:50')), null);
  p.days['2026-12-01'].results = { in: failed() };
  assert.equal(dueNow(p, at('2026-12-01', '07:31')), null);
  // A success is final.
  assert.equal(retryReady({ status: 'delivered', clicked: true }, at('2026-12-01', '06:50')), false);
});

test('minutes to the next action, for keeping the screenshot schedule clear of it', () => {
  const p = plan();
  setDay(p, '2026-12-01', { in: true, out: true }, at('2026-12-01', '05:00'));
  assert.equal(minutesToNextAction(p, at('2026-12-01', '06:30')), 15);
  assert.equal(minutesToNextAction(p, at('2026-12-01', '06:50')), 0); // inside its window
  p.days['2026-12-01'].results = { in: { status: 'delivered' } };
  assert.equal(minutesToNextAction(p, at('2026-12-01', '09:00')), 425);
  assert.equal(minutesToNextAction(p, at('2026-12-01', '17:00')), null);
});

test('schedules follow Manila time on a server in any other time zone', async () => {
  const { applySchedule, nextRun } = await import('../src/scheduler.js');
  const original = process.env.TZ;
  try {
    for (const tz of ['UTC', 'America/New_York', 'Australia/Sydney', 'Europe/London']) {
      process.env.TZ = tz; // as if the host ran in this zone
      // Calendar: 22:45 UTC on Nov 30 is 06:45 on Dec 1 in Manila, whatever the host zone says.
      const p = plan();
      setDay(p, '2026-12-01', { in: true }, new Date('2026-11-30T12:00:00Z'));
      p.days['2026-12-01'].warmed = { in: 'x' };
      assert.equal(dueNow(p, new Date('2026-11-30T22:45:00Z'))?.which, 'in', tz);
      assert.equal(dueNow(p, new Date('2026-12-01T06:45:00Z')), null, tz); // 06:45 UTC is 14:45 Manila
      // Screenshot cron: an old settings file asking for another zone is ignored.
      applySchedule({ enabled: true, cron: '45 6 * * *', timezone: 'UTC' });
      const next = new Date(nextRun());
      assert.deepEqual(zonedNow('Asia/Manila', next).minutes, 6 * 60 + 45, tz);
    }
  } finally {
    applySchedule({ enabled: false });
    process.env.TZ = original;
  }
});

// ---- Auto-schedule and pruning ----
import { autoSchedule, holidaysOn, prunePlan } from '../src/clockplan.js';

const hols = (list = []) => ({ fetchedAt: '2026-12-01T00:00:00Z', years: ['2026'], holidays: list });

test('auto-schedule fills weekdays without a PH or AU holiday, and nothing else', () => {
  const p = { ...plan(), autoWeekdays: true };
  // Thu 3 Dec 2026, 05:00 Manila: window is Dec 3 .. Dec 17
  const now = at('2026-12-03', '05:00');
  const list = hols([{ date: '2026-12-08', country: 'PH', name: 'Immaculate Conception' }, { date: '2026-12-10', country: 'AU', name: 'Test AU' }, { date: '2026-12-11', country: 'US', name: 'Not counted' }]);
  const changes = autoSchedule(p, list, now);
  const on = (d) => [p.days[d]?.in, p.days[d]?.out];
  assert.deepEqual(on('2026-12-03'), [true, true]); // today, both still ahead
  assert.deepEqual(on('2026-12-04'), [true, true]); // Fri
  assert.deepEqual(on('2026-12-05'), [undefined, undefined]); // Sat
  assert.deepEqual(on('2026-12-06'), [undefined, undefined]); // Sun
  assert.deepEqual(on('2026-12-08'), [undefined, undefined]); // PH holiday
  assert.deepEqual(on('2026-12-10'), [undefined, undefined]); // AU holiday
  assert.deepEqual(on('2026-12-11'), [true, true]); // other countries don't count
  assert.equal(p.days['2026-12-04'].auto, true);
  assert.ok(changes.length > 0);
  assert.equal(autoSchedule(p, list, now).length, 0, 'second pass changes nothing');
  assert.equal(p.reviewedWeeks, undefined, 'auto-schedule does not confirm weeks');
});

test('auto-schedule is off by default and needs a holiday list', () => {
  const now = at('2026-12-28', '05:00');
  assert.deepEqual(autoSchedule(plan(), hols(), now), []);
  const q = { ...plan(), autoWeekdays: true };
  assert.deepEqual(autoSchedule(q, { fetchedAt: null, years: [], holidays: [] }, now), [], 'no list at all: nothing');
});

test('auto-schedule fills a year not yet published, skipping last year\'s holiday dates', () => {
  const now = at('2026-12-28', '05:00'); // window: 28 Dec 2026 .. 28 Feb 2027; only 2026 is published
  const list2026 = hols([
    { date: '2026-01-01', country: 'PH', name: "New Year's Day" },
    { date: '2026-01-26', country: 'AU', name: 'Australia Day' },
    { date: '2026-02-17', country: 'PH', name: 'Chinese New Year' }, // moves every year
  ]);
  const p = { ...plan(), autoWeekdays: true };
  autoSchedule(p, list2026, now);
  const on = (d) => [p.days[d]?.in, p.days[d]?.out];
  assert.deepEqual(on('2026-12-29'), [true, true]);
  assert.deepEqual(on('2027-01-01'), [undefined, undefined]); // New Year's Day, from 2026's date
  assert.deepEqual(on('2027-01-04'), [true, true]); // an ordinary Monday
  assert.deepEqual(on('2027-01-26'), [undefined, undefined]); // Australia Day
  assert.deepEqual(on('2027-02-17'), [undefined, undefined]); // guessed from 2026, wrongly
  assert.deepEqual(on('2027-02-26'), [true, true]); // Friday near the end of the window
  assert.deepEqual(on('2027-02-27'), [undefined, undefined]); // Saturday
  // 2027's list arrives: the wrong guess is switched on, a newly known holiday switched off.
  const list2027 = { fetchedAt: '2027-01-04T04:00:00Z', years: ['2027'], holidays: [
    { date: '2027-01-01', country: 'PH', name: "New Year's Day" },
    { date: '2027-01-26', country: 'AU', name: 'Australia Day' },
    { date: '2027-02-08', country: 'PH', name: 'Chinese New Year' },
  ] };
  autoSchedule(p, list2027, now);
  assert.deepEqual(on('2027-02-17'), [true, true]);
  assert.deepEqual(on('2027-02-08'), [false, false]);
  assert.deepEqual(on('2027-01-01'), [undefined, undefined]);
});

test('holidays for a year not yet published come from the latest published year', () => {
  const list = hols([{ date: '2026-01-01', country: 'PH', name: "New Year's Day" }, { date: '2026-01-01', country: 'US', name: 'Other' }]);
  assert.deepEqual(holidaysOn('2027-01-01', list), { known: true, from: '2026', list: [{ date: '2027-01-01', country: 'PH', name: "New Year's Day", expectedFrom: '2026' }] });
  assert.deepEqual(holidaysOn('2026-01-01', list).list.map((h) => h.date), ['2026-01-01']); // published: as listed
  assert.deepEqual(holidaysOn('2027-01-02', list), { known: true, from: '2026', list: [] });
  assert.deepEqual(holidaysOn('2027-01-01', { fetchedAt: null, years: [], holidays: [] }), { known: false, list: [] });
  // The calendar shows every country in the list, whatever shape the file's country entries have.
  const file = { ...list, countries: [{ code: 'PH', name: 'Philippines' }, { code: 'US', name: 'Other' }] };
  assert.deepEqual(holidaysOn('2026-01-01', file, null).list.map((h) => h.country), ['PH', 'US']);
});

test('auto-schedule never touches days set by hand, and never adds an action whose warm-up has begun', () => {
  const p = { ...plan(), autoWeekdays: true };
  const now = at('2026-12-03', '06:40'); // clock-in warm-up (06:35) has begun
  setDay(p, '2026-12-04', { in: false, out: true }, now); // by hand
  autoSchedule(p, hols(), now);
  assert.deepEqual([p.days['2026-12-04'].in, p.days['2026-12-04'].out, p.days['2026-12-04'].manual], [false, true, true]);
  assert.deepEqual([p.days['2026-12-03'].in, p.days['2026-12-03'].out], [false, true]);
});

test('auto-schedule switches off a day it filled that later became a holiday, but not a hand-set one', () => {
  const p = { ...plan(), autoWeekdays: true };
  const now = at('2026-12-03', '05:00');
  autoSchedule(p, hols(), now);
  setDay(p, '2026-12-09', { in: true, out: true }, now); // explicit by hand
  autoSchedule(p, hols([{ date: '2026-12-07', country: 'AU', name: 'New' }, { date: '2026-12-09', country: 'PH', name: 'New' }]), now);
  assert.deepEqual([p.days['2026-12-07'].in, p.days['2026-12-07'].out], [false, false]);
  assert.deepEqual([p.days['2026-12-09'].in, p.days['2026-12-09'].out], [true, true]);
});

test('auto-schedule works the holidays of the countries ticked, and only days whose every holiday is ticked', () => {
  const now = at('2026-12-03', '05:00');
  const list = hols([
    { date: '2026-12-08', country: 'PH', name: 'Immaculate Conception' }, // Tue
    { date: '2026-12-10', country: 'AU', name: 'Test AU' }, // Thu
    { date: '2026-12-25', country: 'PH', name: 'Christmas Day' }, // Fri, both countries
    { date: '2026-12-25', country: 'AU', name: 'Christmas Day' },
    { date: '2026-12-26', country: 'AU', name: 'Boxing Day' }, // Sat: weekends stay off
  ]);
  const p = { ...plan(), autoWeekdays: true, autoHolidays: ['PH'] };
  autoSchedule(p, list, now);
  const on = (d) => [p.days[d]?.in, p.days[d]?.out];
  assert.deepEqual(on('2026-12-08'), [true, true]); // PH holiday, PH ticked
  assert.equal(p.days['2026-12-08'].auto, true);
  assert.deepEqual(on('2026-12-10'), [undefined, undefined]); // AU holiday, AU not ticked
  assert.deepEqual(on('2026-12-25'), [undefined, undefined]); // also an AU holiday
  p.autoHolidays = ['PH', 'AU'];
  autoSchedule(p, list, now);
  assert.deepEqual(on('2026-12-10'), [true, true]);
  assert.deepEqual(on('2026-12-25'), [true, true]);
  assert.deepEqual(on('2026-12-26'), [undefined, undefined]);
  // Unticking switches those days off again; a day set by hand is left as it is.
  setDay(p, '2026-12-10', { out: false }, now);
  p.autoHolidays = [];
  autoSchedule(p, list, now);
  assert.deepEqual(on('2026-12-08'), [false, false]);
  assert.deepEqual(on('2026-12-25'), [false, false]);
  assert.deepEqual(on('2026-12-10'), [true, false]);
});

test('a holiday day already clocked in keeps its clock-out when its holidays are unticked', () => {
  const p = { ...plan(), autoWeekdays: true, autoHolidays: ['PH'] };
  const list = hols([{ date: '2026-12-08', country: 'PH', name: 'Immaculate Conception' }]);
  autoSchedule(p, list, at('2026-12-08', '05:00'));
  p.days['2026-12-08'].results = { in: { status: 'delivered', mode: 'live', clicked: true } };
  p.autoHolidays = [];
  autoSchedule(p, list, at('2026-12-08', '10:00'));
  assert.deepEqual([p.days['2026-12-08'].in, p.days['2026-12-08'].out], [true, true]);
});

test('autoVerdict names the holidays it works', async () => {
  const { autoVerdict } = await import('../src/clockplan.js');
  const list = hols([{ date: '2026-12-08', country: 'PH', name: 'Immaculate Conception' }, { date: '2026-12-08', country: 'US', name: 'Not counted' }]);
  assert.deepEqual(autoVerdict('2026-12-08', list), { working: false, reason: 'PH holiday: Immaculate Conception', from: undefined });
  const yes = autoVerdict('2026-12-08', list, ['PH']);
  assert.equal(yes.working, true);
  assert.deepEqual(yes.holidays.map((h) => h.country), ['PH']);
  assert.deepEqual(autoVerdict('2026-12-09', list, ['PH']).holidays, []); // an ordinary day
  assert.equal(autoVerdict('2026-12-12', list, ['PH', 'AU']).working, false); // Saturday
});

test('a preset hands days back to auto-schedule', () => {
  const p = { ...plan(), autoWeekdays: true };
  const now = at('2026-12-03', '05:00');
  setDay(p, '2026-12-04', { in: false }, now);
  assert.equal(p.days['2026-12-04'].manual, true);
  setDay(p, '2026-12-04', { in: false, out: false }, now, { by: 'preset' });
  assert.equal(p.days['2026-12-04'].manual, undefined);
  autoSchedule(p, hols(), now);
  assert.deepEqual([p.days['2026-12-04'].in, p.days['2026-12-04'].out], [true, true]);
});

test('Weekdays skips PH holidays, using last year\'s dates for a year not yet published', () => {
  const p = plan();
  const now = at('2026-12-08', '20:00'); // window: 8 Dec 2026 .. 8 Feb 2027
  setDay(p, '2027-01-05', { in: true }, now); // by hand: Weekdays replaces it
  const list = hols([{ date: '2026-12-25', country: 'PH', name: 'Christmas Day' }, { date: '2026-01-01', country: 'PH', name: "New Year's Day" }, { date: '2026-01-26', country: 'AU', name: 'Australia Day' }]);
  const { unknown } = applyPreset(p, 'weekdays', list, now);
  const on = (d) => [p.days[d].in, p.days[d].out];
  assert.deepEqual(unknown, []);
  assert.deepEqual(on('2026-12-09'), [true, true]); // Wednesday
  assert.deepEqual(on('2026-12-12'), [false, false]); // Saturday
  assert.deepEqual(on('2026-12-25'), [false, false]); // PH holiday
  assert.deepEqual(on('2027-01-01'), [false, false]); // New Year's Day, from 2026's date
  assert.deepEqual(on('2027-01-26'), [true, true]); // AU holidays don't count for Weekdays
  assert.deepEqual([...on('2027-01-05'), p.days['2027-01-05'].manual], [true, true, undefined]);
  // Clear turns everything off.
  applyPreset(p, 'clear', list, now);
  assert.equal(p.days['2027-01-05'].in, false);
  // With no holiday list at all, Weekdays changes nothing.
  const q = plan();
  assert.equal(applyPreset(q, 'weekdays', { fetchedAt: null, years: [], holidays: [] }, now).unknown.length, 63);
  assert.deepEqual(q.days, {});
});

test('prunePlan keeps 14 days of history', () => {
  const p = { ...plan(), days: { '2026-11-18': {}, '2026-11-19': {}, '2026-12-01': {} }, reviewedWeeks: { '2026-11-09': 'x', '2026-11-16': 'x' } };
  const removed = prunePlan(p, at('2026-12-03', '00:10')); // cutoff 2026-11-19
  assert.equal(removed, 1);
  assert.deepEqual(Object.keys(p.days), ['2026-11-19', '2026-12-01']);
  assert.deepEqual(Object.keys(p.reviewedWeeks), ['2026-11-16']);
});
