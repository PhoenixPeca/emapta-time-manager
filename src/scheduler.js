import cron from 'node-cron';
import fs from 'node:fs';
import path from 'node:path';
import { config, DATA_DIR, loadSettings, saveSettings, TIMEZONE, writeJsonAtomic } from './config.js';
import { abortRun, currentRun, getRun, isRunning, pruneRuns, startRun } from './runner.js';
import { ACTIONS, liveAllowed } from './shift.js';
import {
  addDays,
  autoSchedule,
  dueNow,
  loadPlan,
  MAX_ACTION_ATTEMPTS,
  minutesToNextAction,
  prunePlan,
  reminderDue,
  RETAIN_DAYS,
  RETRY_DELAY_MINUTES,
  savePlan,
  toMinutes,
  zonedNow,
} from './clockplan.js';
import { sendPushover } from './pushover.js';
import { pruneBrowserFiles } from './health.js';
import { lastWeeklyAttempt, loadHolidays, markWeeklyAttempt, weeklyFetchDue } from './holidays.js';

// Every schedule here runs on Philippine time (TIMEZONE, Asia/Manila), never the host's zone.

let task = null;
// The recurring screenshot stays out of the way of the clock calendar: it is skipped when a
// clock action (or its warm-up) is due within this many minutes.
const SCREENSHOT_CLEARANCE_MIN = 20;

const fmt12 = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
};

export function applySchedule(schedule) {
  task?.destroy();
  task = null;
  if (!schedule.enabled) return;
  if (!cron.validate(schedule.cron)) throw new Error(`"${schedule.cron}" is not a valid cron expression`);
  task = cron.schedule(
    schedule.cron,
    async () => {
      if (isRunning()) return;
      const soon = minutesToNextAction(loadPlan());
      if (soon != null && soon <= SCREENSHOT_CLEARANCE_MIN) {
        console.log(`Scheduled screenshot skipped: a clock action is due in ${soon} min`);
        return;
      }
      // The run itself retries up to 3 times (resetting the session before the last attempt).
      try {
        await startRun('schedule').promise;
      } catch {
        /* busy or failed; the run records its own failure */
      }
    },
    // Fixed zone: the cron fields are Manila wall-clock time whatever the server's zone is.
    { timezone: TIMEZONE, name: 'emapta-time-manager' },
  );
}

export function nextRun() {
  try {
    return task?.getNextRun()?.toISOString() || null;
  } catch {
    return null;
  }
}

export function updateSchedule(patch) {
  const settings = loadSettings();
  // The time zone is not a setting: it is always Asia/Manila.
  const { timezone: _ignored, ...rest } = patch || {};
  const schedule = { ...settings.schedule, ...rest, timezone: TIMEZONE };
  if (typeof schedule.enabled !== 'boolean') schedule.enabled = Boolean(schedule.enabled);
  if (typeof schedule.cron !== 'string' || !cron.validate(schedule.cron.trim())) {
    throw new Error(`"${schedule.cron}" is not a valid cron expression`);
  }
  schedule.cron = schedule.cron.trim();
  applySchedule(schedule);
  saveSettings({ ...settings, schedule });
  return schedule;
}

// ---- Clock calendar ------------------------------------------------------------------------
// Every 20 s: if today's calendar has a clock action (or its warm-up) due, run it.
// Each action runs once per day. A run that failed before anything was pressed is tried again
// (3 minutes later, inside the grace period, at most 3 attempts in all); a run that pressed, or
// may have pressed, is never repeated. Its result is recorded before the run starts.
// Scheduled actions press the real button only when live clocking is unlocked
// (ALLOW_CLOCK_ACTIONS=yes); otherwise they run as rehearsals.
let ticking = false;
let calendarTimer = null;
let lastTickAt = null;

/** Start a run without waiting for it; a refusal (busy) or failure is already recorded by the run. */
function background(start) {
  try {
    start().promise.catch(() => null);
  } catch {
    /* busy: another run holds the browser */
  }
}

/** Whether a retry starting at `when` still falls inside the action's grace period today. */
function retryFits(plan, date, which, when) {
  const z = zonedNow(plan.timezone, when);
  return z.date === date && z.minutes <= toMinutes(plan.times[which]) + plan.graceMinutes;
}

export async function calendarTick(now = new Date()) {
  if (ticking) return null;
  ticking = true;
  try {
    const plan = loadPlan();
    const due = dueNow(plan, now);

    if (isRunning()) {
      // A clock action is due but something else holds the browser. Stop it if it is this
      // process's warm-up, screenshot or holiday fetch; the action starts on the next tick.
      // A clock action in progress is never stopped.
      const cur = currentRun();
      if (due?.kind === 'action' && cur && !ACTIONS[cur.action]) {
        abortRun(`Stopped so the ${fmt12(plan.times[due.which])} ${due.action} can run on time`);
      }
      return null;
    }

    if (!due) {
      // Clock actions come first; otherwise, the weekly holiday fetch (Monday 12:00-12:59 Manila).
      if (weeklyFetchDue(zonedNow(TIMEZONE, now), lastWeeklyAttempt())) {
        markWeeklyAttempt(now);
        // Not awaited: the tick loop must stay free to stop this run if a clock action comes due.
        background(() => startRun('weekly-holidays', { action: 'holidays' }));
        return { kind: 'holidays' };
      }
      return null;
    }
    const day = plan.days[due.date];
    const time = fmt12(plan.times[due.which]);
    if (due.kind === 'warmup') {
      day.warmed = { ...day.warmed, [due.which]: new Date().toISOString() };
      savePlan(plan);
      // One attempt only, and not awaited: if it is still going at the set time, the next tick
      // stops it so the action starts on time.
      background(() => startRun('calendar-warmup', { notify: false, maxAttempts: 1, label: `Warm-up for the ${time} ${due.action} (checks the session, sends nothing)` }));
      return due;
    }

    const live = liveAllowed();
    const attempt = due.attempt || 1;
    const previous = day.results?.[due.which];
    const history = previous ? [...(previous.history || []), { runId: previous.runId ?? null, error: previous.error || null, endedAt: previous.endedAt || null }] : [];
    day.results = {
      ...day.results,
      [due.which]: { status: 'running', mode: live ? 'live' : 'rehearsal', attempt, startedAt: new Date().toISOString(), history },
    };
    savePlan(plan);

    let run = null;
    try {
      const started = startRun('calendar', {
        action: due.action,
        live,
        calendar: { date: due.date, which: due.which, attempt },
        label: attempt > 1 ? `Attempt ${attempt} of ${MAX_ACTION_ATTEMPTS} for the ${time} ${due.action}` : null,
        retryNote: () => {
          const at = new Date(Date.now() + RETRY_DELAY_MINUTES * 60000);
          if (attempt >= MAX_ACTION_ATTEMPTS || !retryFits(plan, due.date, due.which, at)) return null;
          return `Nothing was pressed. Trying again in ${RETRY_DELAY_MINUTES} minutes (attempt ${attempt + 1} of ${MAX_ACTION_ATTEMPTS}).`;
        },
      });
      // Record which run this is straight away, so a restart mid-run can tell what happened.
      const mid = loadPlan();
      if (mid.days[due.date]?.results?.[due.which]) {
        mid.days[due.date].results[due.which].runId = started.run.id;
        savePlan(mid);
      }
      run = await started.promise;
    } catch (e) {
      // Not started (another process's run holds the lock): nothing was pressed, try again.
      run = { status: 'failed', error: e.message, clicked: false, retryable: e.code === 'BUSY' };
    }
    const failed = run?.status !== 'delivered';
    const retryable = failed && run?.retryable === true && !run?.clicked;
    const retryAt = new Date(Date.now() + RETRY_DELAY_MINUTES * 60000);
    const after = loadPlan();
    const target = after.days[due.date] || (after.days[due.date] = { in: false, out: false, results: {} });
    target.results = target.results || {};
    target.results[due.which] = {
      status: run?.status || 'failed',
      outcome: run?.outcome || null,
      mode: live ? 'live' : 'rehearsal',
      clicked: Boolean(run?.clicked),
      retryable,
      attempt,
      retryAt: retryable && attempt < MAX_ACTION_ATTEMPTS && retryFits(after, due.date, due.which, retryAt) ? retryAt.toISOString() : null,
      runId: run?.id ?? null,
      error: run?.error || null,
      endedAt: new Date().toISOString(),
      history,
    };
    savePlan(after);
    return due;
  } finally {
    ticking = false;
  }
}

/**
 * After a restart: a calendar action still marked "running" was cut off by the stop. If its run
 * never reached the My Shift step (or was a rehearsal), nothing was pressed and it is retried
 * while its grace period lasts. If it may have reached the button, it is never repeated and the
 * operator is alerted to check MyEmapta.
 */
export function reconcileInterrupted(now = new Date()) {
  const plan = loadPlan();
  const alerts = [];
  for (const [date, day] of Object.entries(plan.days)) {
    for (const which of ['in', 'out']) {
      const r = day.results?.[which];
      if (r?.status !== 'running') continue;
      const run = r.runId != null ? getRun(r.runId) : null;
      const shiftStep = run?.steps?.find((s) => s.key === 'shift');
      const maybePressed = r.mode === 'live' && (!run || run.clicked || !shiftStep || shiftStep.status !== 'pending');
      const attempt = r.attempt || 1;
      const canRetry = !maybePressed && attempt < MAX_ACTION_ATTEMPTS && retryFits(plan, date, which, now);
      day.results[which] = {
        ...r,
        status: 'failed',
        clicked: maybePressed ? null : false,
        retryable: !maybePressed,
        retryAt: canRetry ? now.toISOString() : null,
        error: `Interrupted: the app stopped during this run${maybePressed ? '; the button may have been pressed' : ''}`,
        endedAt: now.toISOString(),
      };
      const action = which === 'in' ? 'Clock-in' : 'Clock-out';
      alerts.push({
        title: `MyEmapta · ${action} interrupted`,
        message: maybePressed
          ? `The ${action.toLowerCase()} for ${date} was cut off by a restart after it reached the My Shift card. It will not be repeated. Check MyEmapta now.`
          : canRetry
            ? `The ${action.toLowerCase()} for ${date} was cut off by a restart before anything was pressed. Trying again now.`
            : `The ${action.toLowerCase()} for ${date} was cut off by a restart before anything was pressed, and its time has passed. Nothing was pressed.`,
        priority: canRetry ? 0 : config.pushover.alertPriority,
      });
    }
  }
  if (alerts.length) savePlan(plan);
  return alerts;
}

async function sendAlerts(alerts, send = sendPushover) {
  for (const a of alerts) {
    console.warn(a.message);
    if (config.pushover.token && config.pushover.user) await send(a).catch((e) => console.error(`Could not send alert: ${e.message}`));
  }
}

// ---- Weekly review reminders ----------------------------------------------------------------
// Friday 20:00, Saturday 08:00, Sunday 08:00 (Manila), until next week is reviewed in the calendar.
const SENT_FILE = path.join(DATA_DIR, 'reminders-sent.json');
const loadSent = () => {
  try {
    return JSON.parse(fs.readFileSync(SENT_FILE, 'utf8'));
  } catch {
    return {};
  }
};

const fmtDay = (date) => new Date(`${date}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

export async function reminderTick(now = new Date(), send = sendPushover) {
  const due = reminderDue(zonedNow(TIMEZONE, now), loadPlan(), loadSent());
  if (!due) return null;
  // Record first, so a slow or failed send never repeats within the slot.
  const sent = loadSent();
  for (const k of Object.keys(sent)) if (k.slice(0, 10) < addDays(due.weekStart, -28)) delete sent[k];
  sent[due.key] = new Date().toISOString();
  writeJsonAtomic(SENT_FILE, sent);
  const follow = { fri: '', sat: ' (2nd reminder)', sun: ' (final reminder)' }[due.slot];
  await send({
    title: `Update next week's schedule${follow}`,
    message: `Clock-in and clock-out for ${fmtDay(due.weekStart)} – ${fmtDay(due.weekEnd)} aren't confirmed. Set the days in the calendar, or press Confirm week.`,
    priority: config.pushover.reminderPriority,
    url: config.panelUrl,
    urlTitle: 'Open calendar',
  });
  return due;
}

// ---- Server clock check ---------------------------------------------------------------------
// Schedules are only as right as the machine's clock. Compare it with MyEmapta's own server time
// (the HTTP Date header; Pushover's when the browser goes through a proxy) at start and every 6 hours; alert once a day if it is off by > 2 min.
const SKEW_LIMIT_SEC = 120;
let clockCheck = { checkedAt: null, skewSec: null, error: null };
let skewAlertedAt = 0;

export async function checkClock(send = sendPushover) {
  try {
    const t0 = Date.now();
    // With BROWSER_PROXY set, MyEmapta is only ever reached through the proxy (Node can't use
    // it), so the time comes from Pushover's server instead, which the app reaches directly anyway.
    const reference = config.network.proxy ? 'https://api.pushover.net' : new URL(config.emapta.url).origin;
    const res = await fetch(reference, { method: 'HEAD', signal: AbortSignal.timeout(10000) });
    const t1 = Date.now();
    const server = Date.parse(res.headers.get('date') || '');
    if (Number.isNaN(server)) throw new Error('no Date header');
    // The Date header has 1 s resolution; compare with the midpoint of the request.
    const skewSec = Math.round(((t0 + t1) / 2 - server) / 1000);
    clockCheck = { checkedAt: new Date().toISOString(), skewSec, error: null };
    if (Math.abs(skewSec) > SKEW_LIMIT_SEC && Date.now() - skewAlertedAt > 24 * 3600 * 1000) {
      skewAlertedAt = Date.now();
      const msg = `This machine's clock is ${Math.abs(skewSec)} s ${skewSec > 0 ? 'ahead of' : 'behind'} ${config.network.proxy ? "Pushover's server clock" : "MyEmapta's"}. Scheduled clock-ins and clock-outs will be off by that much. Turn on automatic time sync (NTP) on the host.`;
      console.warn(msg);
      if (config.pushover.token && config.pushover.user) await send({ title: 'MyEmapta · Server clock is off', message: msg, priority: config.pushover.alertPriority }).catch(() => {});
    }
  } catch (e) {
    clockCheck = { ...clockCheck, checkedAt: new Date().toISOString(), error: e.message };
  }
  return clockCheck;
}

/** For /healthz and the panel: is the scheduler loop alive, and is the clock right. */
export function schedulerHealth(now = Date.now()) {
  const tickAgeSec = lastTickAt ? Math.round((now - lastTickAt) / 1000) : null;
  return {
    timezone: TIMEZONE,
    manilaNow: new Date(now).toLocaleString('en-PH', { timeZone: TIMEZONE, dateStyle: 'medium', timeStyle: 'medium' }),
    lastTickAt: lastTickAt ? new Date(lastTickAt).toISOString() : null,
    // Ticks every 20 s; more than 2 minutes without one means the loop is stuck.
    ticking: tickAgeSec != null && tickAgeSec < 120,
    clock: clockCheck,
  };
}

// ---- Daily upkeep ----------------------------------------------------------------------------
// Once per Manila day (at startup, then at the first tick after midnight): delete runs, logs,
// screenshots and calendar days older than RETAIN_DAYS. Auto-schedule is applied whenever the
// day, the holiday list or the setting changes. Both are quick, synchronous file work.
let cleanedOn = null;
let autoKey = null;

export function cleanup(now = new Date()) {
  const cutoffDate = addDays(zonedNow(TIMEZONE, now).date, -RETAIN_DAYS);
  // Runs: anything that ended before the start of the cutoff day (Manila).
  const runs = pruneRuns(Date.parse(`${cutoffDate}T00:00:00+08:00`));
  const plan = loadPlan();
  const days = prunePlan(plan, now);
  if (days) savePlan(plan);
  const sent = loadSent();
  const before = Object.keys(sent).length;
  for (const k of Object.keys(sent)) if (addDays(k.slice(0, 10), 6) < cutoffDate) delete sent[k];
  if (Object.keys(sent).length !== before) writeJsonAtomic(SENT_FILE, sent);
  if (runs.length || days) console.log(`Daily cleanup: removed ${runs.length} run(s) and ${days} calendar day(s) older than ${RETAIN_DAYS} days`);
  const freedMB = pruneBrowserFiles({ isRunning });
  return { runs, days, freedMB };
}

/** Apply auto-schedule now and save. Returns what changed. */
export function applyAutoSchedule(now = new Date()) {
  const plan = loadPlan();
  const changes = autoSchedule(plan, loadHolidays(), now);
  if (changes.length) {
    savePlan(plan);
    const on = [...new Set(changes.filter((c) => c.on).map((c) => c.date))];
    const off = [...new Set(changes.filter((c) => !c.on).map((c) => c.date))];
    console.log(`Auto-schedule:${on.length ? ` switched on ${on.join(', ')}` : ''}${off.length ? ` switched off ${off.join(', ')} (now a holiday)` : ''}`);
  }
  return changes;
}

export function upkeep(now = new Date()) {
  const { date } = zonedNow(TIMEZONE, now);
  if (cleanedOn !== date) {
    cleanedOn = date;
    try {
      cleanup(now);
    } catch (e) {
      console.error(`Daily cleanup: ${e.message}`);
    }
  }
  const key = `${date}|${loadHolidays().fetchedAt}|${loadPlan().autoWeekdays}`;
  if (key !== autoKey) {
    autoKey = key;
    try {
      applyAutoSchedule(now);
    } catch (e) {
      console.error(`Auto-schedule: ${e.message}`);
    }
  }
}

let clockTimer = null;
export function initScheduler() {
  applySchedule(loadSettings().schedule);
  // Before the first tick, so a cut-off action is settled (and retried) rather than skipped.
  try {
    sendAlerts(reconcileInterrupted());
  } catch (e) {
    console.error(`Could not check for interrupted clock actions: ${e.message}`);
  }
  const tick = () => {
    lastTickAt = Date.now();
    upkeep();
    reminderTick().catch((e) => console.error(`Reminder: ${e.message}`));
    calendarTick().catch((e) => console.error(`Calendar: ${e.message}`));
  };
  clearInterval(calendarTimer);
  calendarTimer = setInterval(tick, 20000);
  calendarTimer.unref?.();
  tick();
  clearInterval(clockTimer);
  checkClock();
  clockTimer = setInterval(checkClock, 6 * 3600 * 1000);
  clockTimer.unref?.();
}

export function stopScheduler() {
  task?.destroy();
  task = null;
  clearInterval(calendarTimer);
  clearInterval(clockTimer);
}
