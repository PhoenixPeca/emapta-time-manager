// Offline tests for the clock calendar's date logic. Fixed clocks, Asia/Manila (UTC+8).
import test from 'node:test';
import assert from 'node:assert/strict';
import { dueNow, minutesToNextAction, nextAction, retryReady, setDay, setTimes, windowDates, zonedNow } from '../src/clockplan.js';

const plan = () => ({ timezone: 'Asia/Manila', times: { in: '06:45', out: '16:05' }, graceMinutes: 45, warmupMinutes: 10, days: {} });
// Manila wall-clock time -> Date
const at = (date, hhmm) => new Date(`${date}T${hhmm}:00+08:00`);

test('window is today plus 14 days, in Manila time', () => {
  // 23:30 UTC on Nov 30 is already Dec 1 in Manila.
  const dates = windowDates(plan(), new Date('2026-11-30T23:30:00Z'));
  assert.equal(dates.length, 15);
  assert.equal(dates[0], '2026-12-01');
  assert.equal(dates.at(-1), '2026-12-15');
  assert.deepEqual(zonedNow('Asia/Manila', at('2026-12-01', '06:45')), { date: '2026-12-01', minutes: 405 });
});

test('setDay accepts days in the window and refuses others', () => {
  const p = plan();
  const now = at('2026-12-01', '09:00');
  setDay(p, '2026-12-02', { in: true, out: true }, now);
  assert.deepEqual([p.days['2026-12-02'].in, p.days['2026-12-02'].out], [true, true]);
  assert.throws(() => setDay(p, '2026-11-30', { in: true }, now), /outside/);
  assert.throws(() => setDay(p, '2026-12-16', { in: true }, now), /outside/);
  setDay(p, '2026-12-15', { out: true }, now);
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
